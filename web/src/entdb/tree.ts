// TreeEntDB is IEntDB over an Ents. A walk reads the pages it needs.

import { bytesEqual } from "../shared/binary";
import { readU32 } from "../shared/blockpile/btree/bytes.ts";
import { type Ent } from "../shared/blockpile/dbs/ent.ts";
import {
  pageBytes,
  pageHead,
  type PageIO,
  pageMagic,
} from "../shared/blockpile/btree/pager.ts";
import type { PageSeal } from "../shared/blockpile/btree/pageseal.ts";
import { Ents, metaGenOff } from "../shared/blockpile/dbs/ents.ts";
import { type IEntRecord } from "../shared/codecs/ent.ts";
import { checksumEntRevs } from "../shared/checksum";
import { Status } from "../shared/consts";
import {
  DateSpec,
  EntitiesQuery,
  EntityID,
  Hash,
  ICrypto,
  IEntDB,
  IEntity,
  IEntRev,
  IEntRow,
  IOp,
  TagSpec,
} from "../shared/types";
import { err, ok, type StatusNOK, type ValStat } from "../shared/valstat.ts";
import { realmLabel } from "../stores/realm";
import { PageIDB, type PageStore } from "./pages";
import {
  applyOp,
  dateSpecMayMatch,
  isLiveEnt,
  tagMatches,
  tagSpecMayMatch,
  typesChanged,
} from "./entdb";

// TreeEntDB reads ents from an Ents. open loads that tree from a page store.
export class TreeEntDB implements IEntDB {
  // pages are the ids committed by the last successful write.
  #pages: number[] = [];
  // dead means a failed commit could not be reopened. Later calls stay failed.
  #dead = false;
  // later drops cached pages on the next turn so the following list can reuse them.
  #later: ReturnType<typeof setTimeout> | undefined = undefined;

  // constructor wraps an open tree. io loads pages. store saves them.
  constructor(
    private trees: Ents,
    private seal: PageSeal,
    private io?: StoreIO,
    private store?: PageStore,
  ) {}

  // open reads page 0. Later reads load the pages a lookup names.
  static async open(
    store: PageStore,
    seal: PageSeal,
  ): Promise<ValStat<TreeEntDB>> {
    const io = new StoreIO(store, seal);
    const [trees, st] = await openStore(io, seal);
    if (st !== Status.Success) return err(st);
    if (trees === undefined) return err(Status.DatabaseError);
    return ok(new TreeEntDB(trees, seal, io, store));
  }

  // blocked is DatabaseError after a failed reopen.
  #blocked(): StatusNOK | undefined {
    if (this.#dead) return Status.DatabaseError;
    return undefined;
  }

  // close releases the tree and the page store.
  close() {
    if (this.#later !== undefined) clearTimeout(this.#later);
    this.#later = undefined;
    this.trees.close();
    if (this.store !== undefined) this.store.close();
  }

  // getRow returns the live ent or the tombstone for eid.
  async getRow<T>(
    eid: EntityID,
  ): Promise<ValStat<IEntRow<T> | undefined>> {
    const blocked = this.#blocked();
    if (blocked !== undefined) return err(blocked);
    return this.#span(async () => {
      const got = await this.#row<T>(eid);
      this.#release();
      return got;
    });
  }

  // getEnt returns the live ent. A tombstone and a missing eid are both absent.
  async getEnt<T>(
    eid: EntityID,
  ): Promise<ValStat<IEntity<T> | undefined>> {
    const [row, st] = await this.getRow<T>(eid);
    if (st !== Status.Success) return err(st);
    if (row === undefined || !isLiveEnt(row)) return ok(undefined);
    return ok(row);
  }

  // getEntities lists live ents of one type, oldest update first.
  // pid and tag filter that scan. They do not have their own index.
  async getEntities<T>(
    query: EntitiesQuery,
  ): Promise<ValStat<IEntity<T>[]>> {
    const blocked = this.#blocked();
    if (blocked !== undefined) return err(blocked);
    return this.#span(() => this.#list(query));
  }

  // list is getEntities inside one read transaction.
  async #list<T>(query: EntitiesQuery): Promise<ValStat<IEntity<T>[]>> {
    const tList = performance.now();
    this.io?.resetReads();
    // One request reads the fixed pages. Overflow pages stay in their own store.
    let primeMillis: number | undefined;
    if (!("tag" in query) && !("updatedAt" in query)) {
      const io = this.io;
      if (io !== undefined) {
        const tPrime = performance.now();
        const pst = await this.#prime();
        primeMillis = Math.round(performance.now() - tPrime);
        if (pst !== Status.Success) {
          this.#release();
          return err(pst);
        }
      }
    }
    const [ents, st] = await this.#ofQuery(query);
    if (st !== Status.Success) {
      this.#release();
      return err(st);
    }
    const out: IEntity<T>[] = [];
    for (const ent of ents ?? []) {
      if (ent.type.length === 0) continue;
      const body = byteBody<T>(ent.body);
      if (body === undefined) {
        this.#release();
        return err(Status.InvalidMessage);
      }
      out.push(liveEnt(ent, body));
    }
    this.#release(true);
    const listMillis = Math.round(performance.now() - tList);
    const mode = primeMillis === undefined ? "walk" : `prime ${primeMillis}ms`;
    console.info(
      `pages: list ${query.type} ${out.length} ${listMillis}ms ${mode}`,
    );
    this.#logReads();
    return ok(out);
  }

  // countEntities counts live ents of one type. Tombstones are not indexed.
  async countEntities({ type }: { type: string }): Promise<ValStat<number>> {
    const blocked = this.#blocked();
    if (blocked !== undefined) return err(blocked);
    return this.#span(async () => {
      const got = await this.trees.countType(type);
      this.#release();
      return got;
    });
  }

  // checksum covers live ents and tombstones. Order does not matter.
  async checksum(crypto: ICrypto): Promise<ValStat<Hash>> {
    const blocked = this.#blocked();
    if (blocked !== undefined) return err(blocked);
    return this.#span(() => this.#sum(crypto));
  }

  // sum is checksum inside one read transaction.
  async #sum(crypto: ICrypto): Promise<ValStat<Hash>> {
    const io = this.io;
    // A hole is an overflow span. The walk opens each record, body included.
    if (io !== undefined && await io.filled()) {
      const pst = await this.#prime();
      if (pst !== Status.Success) {
        this.#release();
        return err(pst);
      }
    }
    const revs: IEntRev[] = [];
    const st = await this.trees.each((ent) => {
      revs.push({
        eid: ent.eid,
        updatedAt: ent.updatedAt,
        ctr: ent.ctr,
      });
      return true;
    });
    this.#release();
    if (st !== Status.Success) return err(st);
    return checksumEntRevs(revs, crypto);
  }

  // gen is the commit count the last flush wrote.
  gen(): number {
    return this.trees.gen();
  }

  // pull installs the named pages. An empty list is a no-op.
  // gen is the commit those ids belong to. A newer page 0 reopens at page 0.
  async pull(ids: readonly number[], gen?: number): Promise<Status> {
    const blocked = this.#blocked();
    if (blocked !== undefined) return blocked;
    const store = this.store;
    const io = this.io;
    if (ids.length === 0 || store === undefined || io === undefined) {
      return Status.Success;
    }
    const [pages, st] = await store.readSome(ids);
    if (st !== Status.Success) return st;
    const [have, hst] = headerGen(this.trees, pages);
    if (hst !== Status.Success) return hst;
    if (gen !== undefined && have !== gen) return this.#reopen();
    return this.#install(io, pages);
  }

  // taken returns the page ids of the last commit and clears that list.
  taken(): number[] {
    const ids = this.#pages;
    this.#pages = [];
    return ids;
  }

  // apply runs ops in order, then flushes. An arrow so it can be stored unbound.
  apply = async (ops: IOp[]) => {
    const blocked = this.#blocked();
    if (blocked !== undefined) {
      return {
        stats: ops.map(() => blocked),
        types: new Set<string>(),
        eids: [],
      };
    }
    return this.#applyMemory(ops);
  };

  // clear drops every ent and tombstone. A store then writes the empty image.
  async clear(): Promise<Status> {
    const blocked = this.#blocked();
    if (blocked !== undefined) return blocked;
    const store = this.store;
    if (store === undefined || this.io === undefined) {
      return this.#clearMemory();
    }
    const io = new StoreIO(store, this.seal);
    const [trees, st] = await Ents.create(io, this.seal);
    if (st !== Status.Success) return st;
    if (trees === undefined) return Status.DatabaseError;
    const fst = await trees.flush();
    if (fst !== Status.Success) {
      trees.close();
      return fst;
    }
    const ids = io.dirtyIds();
    const cst = await store.write(io.num(), io.takeDirty());
    if (cst !== Status.Success) {
      trees.close();
      return cst;
    }
    this.trees.close();
    this.trees = trees;
    this.io = io;
    this.#pages = ids;
    this.#release();
    return Status.Success;
  }

  // prime loads every page once so a list does not get them one by one.
  async #prime(): Promise<Status> {
    const io = this.io;
    if (io === undefined) return Status.Success;
    const [pages, st] = await io.prime();
    if (st !== Status.Success) return st;
    if (pages === undefined) return Status.Success;
    return this.trees.plant(pages);
  }

  // logReads prints page fetches since resetReads and clears the count.
  #logReads(): void {
    const reads = this.io?.takeReads();
    if (reads === undefined || reads.n < 1) return;
    console.info(`pages: read ${reads.n} ${reads.millis}ms`);
  }

  // cool drops cached pages once no walk is using them. A busy file waits a turn.
  #cool(): void {
    this.#later = undefined;
    if (this.#dead) return;
    const io = this.io;
    if (io !== undefined && io.walks() > 0) {
      this.#later = setTimeout(() => this.#cool(), 0);
      return;
    }
    this.trees.keep();
    io?.cool();
  }

  // release drops cached pages when this is the last walk. defer waits one turn.
  #release(defer = false): void {
    const io = this.io;
    if (io !== undefined && io.walks() > 1) return;
    if (!defer) {
      if (this.#later !== undefined) clearTimeout(this.#later);
      this.#later = undefined;
      this.trees.keep();
      io?.cool();
      return;
    }
    if (this.#later !== undefined) return;
    this.#later = setTimeout(() => this.#cool(), 0);
  }

  // span holds the loaded pages until fn returns, then drops that hold.
  #span<T>(fn: () => Promise<T>): Promise<T> {
    this.io?.begin();
    return fn().finally(() => {
      this.io?.end();
    });
  }

  // applyMemory mutates this tree. A failed commit reopens at page 0.
  async #applyMemory(ops: IOp[]) {
    this.io?.resetReads();
    const tTree = performance.now();
    const result = await this.#span(() => this.#mutate(ops));
    if (!result.changed) {
      this.#release();
      return { stats: result.stats, types: result.types, eids: result.eids };
    }
    // tree is the ent edit. read is the page fetches inside it.
    if (this.io !== undefined) {
      const treeMillis = Math.round(performance.now() - tTree);
      console.info(`pages: tree ${treeMillis}ms`);
      this.#logReads();
    }
    const fst = await this.#persist();
    if (fst !== Status.Success) {
      if (this.io !== undefined) {
        const rst = await this.#rollback();
        if (rst !== Status.Success) await this.#restore();
      } else {
        this.#release();
      }
      return {
        stats: result.stats.map((s) => s === Status.Success ? fst : s),
        types: new Set<string>(),
        eids: [],
      };
    }
    this.#release();
    return { stats: result.stats, types: result.types, eids: result.eids };
  }

  // clearMemory swaps in an empty tree. A page store uses clear.
  async #clearMemory(): Promise<Status> {
    const [trees, st] = await Ents.create(new BufIO(undefined), this.seal);
    if (st !== Status.Success) return st;
    if (trees === undefined) return Status.DatabaseError;
    const fst = await trees.flush();
    if (fst !== Status.Success) {
      trees.close();
      return fst;
    }
    this.trees.close();
    this.trees = trees;
    this.io = undefined;
    return Status.Success;
  }

  // mutate applies ops to the open tree. It does not flush.
  async #mutate(ops: IOp[]): Promise<Mutated> {
    const types = new Set<string>();
    const eids: EntityID[] = [];
    const stats: Status[] = [];
    let changed = false;
    for (const op of ops) {
      const [curr, cst] = await this.#row<Uint8Array>(op.eid);
      if (cst !== Status.Success) {
        stats.push(cst);
        continue;
      }
      const [next, st] = applyOp(curr, op);
      // NoChange still names the eid so a peer can reload the row the tree kept.
      if (st === Status.NoChange) {
        eids.push(op.eid);
        stats.push(st);
        continue;
      }
      if (st !== Status.Success || next === undefined) {
        stats.push(st === Status.Success ? Status.InternalError : st);
        continue;
      }
      const rec = recordOf(next);
      if (rec === undefined) {
        stats.push(Status.InvalidParam);
        continue;
      }
      const pst = await this.trees.put(rec);
      if (pst !== Status.Success) {
        stats.push(pst);
        continue;
      }
      for (const t of typesChanged(curr, next)) types.add(t);
      eids.push(op.eid);
      stats.push(Status.Success);
      changed = true;
    }
    return { stats, types, eids, changed };
  }

  // ofQuery selects ents of query.type. pid and tag filter that scan.
  async #ofQuery(query: EntitiesQuery): Promise<ValStat<Ent[]>> {
    // updatedAt is a bound on the type index.
    if ("updatedAt" in query) {
      const [win, bst] = bounds(query);
      if (bst !== Status.Success) return err(bst);
      if (win === undefined) return ok([]);
      return await this.trees.ofType(query.type, win.lo, win.hi);
    }

    // An exact tag is its own index. Other tag specs still scan the type.
    if ("tag" in query && typeof query.tag === "string") {
      const [may, tst] = tagSpecMayMatch(query.tag);
      if (tst !== Status.Success) return err(tst);
      if (!may) return ok([]);
      const [ents, st] = await this.trees.ofTag(query.tag);
      if (st !== Status.Success) return err(st);
      const out: Ent[] = [];
      for (const ent of ents ?? []) {
        if (ent.type === query.type) out.push(ent);
      }
      return ok(out);
    }

    // A tag spec that cannot match skips the scan.
    if ("tag" in query) {
      const [may, tst] = tagSpecMayMatch(query.tag);
      if (tst !== Status.Success) return err(tst);
      if (!may) return ok([]);
    }

    const [ents, st] = await this.trees.ofType(query.type);
    if (st !== Status.Success) return err(st);
    const rows = ents ?? [];
    if ("pid" in query) return ok(withPid(rows, query.pid));
    if ("tag" in query) return ok(withTag(rows, query.tag));
    return ok(rows);
  }

  // row reads eid once. An empty type is a tombstone, so getEnt can drop it.
  async #row<T>(eid: EntityID): Promise<ValStat<IEntRow<T> | undefined>> {
    const [ent, st] = await this.trees.get(eid);
    if (st !== Status.Success) return err(st);
    if (ent === undefined) return ok(undefined);
    if (ent.type.length === 0) {
      return ok({
        eid: ent.eid,
        updatedAt: ent.updatedAt,
        ctr: ent.ctr,
      });
    }
    const body = byteBody<T>(ent.body);
    if (body === undefined) return err(Status.InvalidMessage);
    return ok(liveEnt(ent, body));
  }

  // persist flushes the tree, then commits the dirty pages.
  async #persist(): Promise<Status> {
    const io = this.io;
    const store = this.store;
    const disk = io !== undefined && store !== undefined;
    if (disk) console.info("pages: flush");
    const tSeal = performance.now();
    const st = await this.trees.flush();
    if (st !== Status.Success) {
      if (disk) console.info(`pages: flush ${Status[st]}`);
      return st;
    }
    if (io === undefined || store === undefined) return Status.Success;

    // seal is the time spent sealing the dirty ent pages.
    const sealMillis = Math.round(performance.now() - tSeal);
    console.info(`pages: seal ${sealMillis}ms`);
    const ids = io.dirtyIds();
    console.info(`pages: dirty ${ids.length}`);
    const wst = await store.write(io.num(), io.copyDirty());
    if (wst !== Status.Success) {
      console.info(`pages: write ${Status[wst]}`);
      return wst;
    }
    io.dropDirty();
    this.#pages = ids;
    return Status.Success;
  }

  // install copies pages into the map and reopens the roots.
  async #install(
    io: StoreIO,
    pages: ReadonlyArray<readonly [number, Uint8Array]>,
  ): Promise<Status> {
    const ordered = pages.slice().sort((a, b) => a[0] - b[0]);
    for (const [id, page] of ordered) {
      const st = io.install(id, page);
      if (st !== Status.Success) return this.#restore(st);
    }
    const pst = await this.trees.place(pages);
    if (pst !== Status.Success) return this.#restore(pst);
    return Status.Success;
  }

  // restore reopens the committed file after a bad image.
  // why means the error the caller keeps. A failed reopen blocks later use.
  async #restore(why?: Status): Promise<Status> {
    const st = await this.#reopen();
    if (st !== Status.Success) this.#dead = true;
    return why ?? st;
  }

  // rollback puts back pages this commit replaced, then reopens the roots.
  async #rollback(): Promise<Status> {
    const io = this.io;
    if (io === undefined) return Status.Success;
    io.rollback();
    const [trees, st] = await Ents.open(io, this.seal);
    if (st !== Status.Success) return st;
    if (trees === undefined) return Status.DatabaseError;
    this.trees.close();
    this.trees = trees;
    return Status.Success;
  }

  // reopen drops the cached pages and reads page 0 again.
  async #reopen(): Promise<Status> {
    const store = this.store;
    if (store === undefined) return Status.DatabaseError;
    const io = new StoreIO(store, this.seal);
    const [trees, st] = await openStore(io, this.seal);
    if (st !== Status.Success) return st;
    if (trees === undefined) return Status.DatabaseError;
    this.trees.close();
    this.trees = trees;
    this.io = io;
    return Status.Success;
  }
}

type Mutated = {
  stats: Status[];
  types: Set<string>;
  eids: EntityID[];
  changed: boolean;
};

// withPid keeps ents whose parent is pid.
function withPid(ents: Ent[], pid: EntityID): Ent[] {
  const out: Ent[] = [];
  for (const ent of ents) {
    if (ent.pid !== undefined && bytesEqual(ent.pid, pid)) out.push(ent);
  }
  return out;
}

// withTag keeps ents that have one tag matching spec. An ent is listed once.
function withTag(ents: Ent[], spec: TagSpec): Ent[] {
  const out: Ent[] = [];
  for (const ent of ents) {
    if (ent.tags === undefined) continue;
    for (const tag of ent.tags) {
      if (!tagMatches(tag, spec)) continue;
      out.push(ent);
      break;
    }
  }
  return out;
}

// bounds is the inclusive update window. Undefined matches nothing.
function bounds(
  query: { type: string } | { type: string; updatedAt: DateSpec },
): ValStat<{ lo?: number; hi?: number } | undefined> {
  if (!("updatedAt" in query)) return ok({});
  const spec = query.updatedAt;
  const [may, st] = dateSpecMayMatch(spec);
  if (st !== Status.Success) return err(st);
  if (!may) return ok(undefined);
  if (spec instanceof Date) {
    const ms = spec.getTime();
    if (!Number.isFinite(ms)) return ok(undefined);
    return ok({ lo: ms, hi: ms });
  }
  let lo = spec.range.start.getTime();
  let hi = spec.range.end.getTime();
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return ok(undefined);
  if (spec.range.excludeStart === true) lo += 1;
  if (spec.range.excludeEnd === true) hi -= 1;
  if (lo > hi) return ok(undefined);
  return ok({ lo, hi });
}

// headerGen reads page 0's commit count. Absent means that page is missing.
function headerGen(
  trees: Ents,
  pages: ReadonlyArray<readonly [number, Uint8Array]>,
): ValStat<number | undefined> {
  for (const [id, page] of pages) {
    if (id !== 0) continue;
    const [plain, st] = trees.pagePlain(0, page);
    if (st !== Status.Success) return err(st);
    return ok(readU32(plain, pageHead + metaGenOff));
  }
  return ok(undefined);
}

// openStore reads page 0, or creates a tree when that page is missing.
async function openStore(
  io: StoreIO,
  seal: PageSeal,
): Promise<ValStat<Ents>> {
  const [page, st] = await io.read(0, pageBytes);
  if (st === Status.NotFound) return Ents.create(io, seal);
  if (st !== Status.Success) return err(st);
  if (page === undefined) return err(Status.InvalidMessage);
  return Ents.open(io, seal);
}

// recordOf packs a live ent or a tombstone. A non-byte body is undefined.
function recordOf(row: IEntRow): IEntRecord | undefined {
  if (!isLiveEnt(row)) {
    return {
      eid: row.eid,
      crd: row.updatedAt.getTime(),
      upd: row.updatedAt.getTime(),
      ctr: row.ctr,
      typ: "",
    };
  }
  // A missing body is an empty payload. The rev still advances.
  const body = row.body instanceof Uint8Array ? row.body : undefined;
  if (row.body !== undefined && body === undefined) return undefined;
  const bytes = body ?? new Uint8Array(0);
  const rec: IEntRecord = {
    eid: row.eid,
    crd: row.createdAt.getTime(),
    upd: row.updatedAt.getTime(),
    ctr: row.ctr,
    typ: row.type,
  };
  if (row.pid !== undefined) rec.pid = row.pid;
  if (row.tags !== undefined) rec.tags = row.tags;
  if (bytes.byteLength > 0) rec.body = bytes;
  const rlm = realmLabel(row.rlm);
  if (rlm !== undefined) rec.rlm = rlm;
  return rec;
}

// openTreeEntDB opens a new page database and loads its tree.
export async function openTreeEntDB(
  name: string,
  seal: PageSeal,
): Promise<ValStat<TreeEntDB>> {
  const [store, st] = await PageIDB.open(name);
  if (st !== Status.Success) return err(st);
  const opened = await TreeEntDB.open(store, seal);
  if (opened[1] !== Status.Success) store.close();
  return opened;
}

// liveEnt copies a stored ent into an IEntity. The body is the caller's T.
function liveEnt<T>(ent: Ent, body: T): IEntity<T> {
  const live: IEntity<T> = {
    eid: ent.eid,
    type: ent.type,
    createdAt: ent.createdAt,
    updatedAt: ent.updatedAt,
    ctr: ent.ctr,
    body,
  };
  if (ent.pid !== undefined) live.pid = ent.pid;
  if (ent.tags !== undefined) live.tags = ent.tags;
  const rlm = realmLabel(ent.rlm);
  if (rlm !== undefined) live.rlm = rlm;
  return live;
}

// byteBody is the stored body as T. TreeEntDB stores bytes.
function byteBody<T>(body: Uint8Array): T | undefined {
  if (isByteBody<T>(body)) return body;
  return undefined;
}

// isByteBody narrows stored bytes to the caller's body type.
function isByteBody<T>(body: Uint8Array): body is Uint8Array & T {
  return body instanceof Uint8Array;
}

// BufIO is an in-memory pager file for a tree that has no page store.
class BufIO implements PageIO {
  buf: Uint8Array;

  constructor(buf: Uint8Array | undefined) {
    this.buf = buf ?? new Uint8Array(0);
  }

  // read returns a view at off. An empty file is NotFound.
  async read(off: number, len: number): Promise<ValStat<Uint8Array>> {
    if (this.buf.byteLength === 0 && off === 0) return err(Status.NotFound);
    if (off < 0 || len < 0 || off + len > this.buf.byteLength) {
      return err(Status.StorageError);
    }
    return ok(this.buf.subarray(off, off + len));
  }

  // write copies bytes at off. off is a page boundary. An overflow page may be longer.
  write(off: number, bytes: Uint8Array): Status {
    if (off % pageBytes !== 0 || bytes.byteLength < 1) {
      return Status.StorageError;
    }
    const end = off + bytes.byteLength;
    if (end > this.buf.byteLength) {
      const next = new Uint8Array(end);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf.set(bytes, off);
    return Status.Success;
  }

  // sync keeps the buffer.
  sync(): Status {
    return Status.Success;
  }

  // close drops nothing. The buffer stays with the tree.
  close(): void {}
}

// StoreIO keeps one buffer per page. A missing page is read from the store.
class StoreIO implements PageIO {
  #pages = new Map<number, Uint8Array>();
  #dirty = new Set<number>();
  #undo = new Map<number, Uint8Array | undefined>();
  #count = 0;
  #known = false;
  #walk = 0;
  // stamp counts cached-page replacements. A prime overlapping one is dropped.
  #stamp = 0;
  // fixed means the fixed pages were read. A hole no longer forces another cursor.
  #fixed = false;
  // readN counts page fetches since resetReads. readMillis is their time.
  #readN = 0;
  #readMillis = 0;
  #image: Uint8Array | undefined;
  #priming:
    | Promise<ValStat<Array<readonly [number, Uint8Array]> | undefined>>
    | undefined;

  constructor(private store: PageStore, private seal: PageSeal) {}

  // fileCount reads the page count on a sealed page 0. A bad page is undefined.
  #fileCount(page: Uint8Array): number | undefined {
    const [plain, st] = this.seal.open(0, page);
    if (st !== Status.Success || plain === undefined) return undefined;
    if (plain.byteLength < pageHead) return undefined;
    if (readU32(plain, 0) !== pageMagic) return undefined;
    const n = readU32(plain, 4);
    if (n < 1) return undefined;
    return n;
  }

  // begin shares one read transaction across the pages a walk asks for.
  begin(): void {
    this.#walk++;
  }

  // end drops that transaction after the walk's gets have settled.
  end(): void {
    this.#walk--;
  }

  // walks is how many reads are using this file right now.
  walks(): number {
    return this.#walk;
  }

  // filled means every page id is stored. An overflow span leaves a hole.
  async filled(): Promise<boolean> {
    const [n, st] = await this.store.count();
    if (st !== Status.Success) return false;
    return n === this.#count;
  }

  // prime reads the fixed pages once. An overflow page is read with its record.
  prime(): Promise<ValStat<Array<readonly [number, Uint8Array]> | undefined>> {
    // A dirty file is mid-commit. Planting this read would replace it.
    if (this.#dirty.size > 0) return Promise.resolve(ok(undefined));
    if (this.#fixed || !this.#known || this.#pages.size >= this.#count) {
      return Promise.resolve(ok(undefined));
    }
    const inflight = this.#priming;
    if (inflight !== undefined) return inflight;
    const job = this.#imageOf();
    this.#priming = job;
    return job;
  }

  // cool drops the full image. Page 0 stays.
  cool(): void {
    if (this.#walk > 1 || this.#dirty.size > 0) return;
    this.#fixed = false;
    const head = this.#pages.get(0);
    this.#pages.clear();
    this.#image = undefined;
    if (head === undefined) return;
    const kept = head.buffer.byteLength === head.byteLength
      ? head
      : head.slice();
    this.#pages.set(0, kept);
  }

  // imageOf reads each fixed page once. An overflow page stays on disk.
  async #imageOf(): Promise<
    ValStat<Array<readonly [number, Uint8Array]> | undefined>
  > {
    const stamp = this.#stamp;
    const tScan = performance.now();
    const [rows, st] = await this.store.entries();
    const scanMillis = Math.round(performance.now() - tScan);
    this.#priming = undefined;
    if (st !== Status.Success) return err(st);
    console.info(`pages: scan ${rows.length} ${scanMillis}ms`);
    // The file changed while this read ran. Keep the pages already stored.
    if (this.#stamp !== stamp || this.#dirty.size > 0) return ok(undefined);
    if (rows.length === 0) return ok(undefined);
    const buf = this.#pack(rows);
    if (buf !== undefined) return this.#setImage(buf);
    return this.#loadComposite(rows);
  }

  // pack joins a dense file of fixed pages. A hole or a longer page is undefined.
  #pack(rows: Array<readonly [number, Uint8Array]>): Uint8Array | undefined {
    const head = rows[0];
    if (head === undefined || head[0] !== 0) return undefined;
    const n = this.#fileCount(head[1]);
    if (n !== rows.length) return undefined;
    const buf = new Uint8Array(n * pageBytes);
    for (let i = 0; i < n; i++) {
      const row = rows[i];
      if (
        row === undefined || row[0] !== i || row[1].byteLength !== pageBytes
      ) {
        return undefined;
      }
      buf.set(row[1], i * pageBytes);
    }
    return buf;
  }

  // setImage keeps one buffer and a view of each page.
  #setImage(
    buf: Uint8Array,
  ): ValStat<Array<readonly [number, Uint8Array]>> {
    const n = buf.byteLength / pageBytes;
    const head = buf.subarray(0, pageBytes);
    this.#pages.set(0, head);
    this.#count = n;
    this.#known = true;
    this.#fixed = true;
    this.#image = buf;
    const pages: Array<readonly [number, Uint8Array]> = [[0, head]];
    for (let id = 1; id < n; id++) {
      const view = buf.subarray(id * pageBytes, (id + 1) * pageBytes);
      this.#pages.set(id, view);
      pages.push([id, view]);
    }
    return ok(pages);
  }

  // loadComposite installs fixed pages that are not one packed image. A hole stays absent.
  #loadComposite(
    rows: Array<readonly [number, Uint8Array]>,
  ): ValStat<Array<readonly [number, Uint8Array]>> {
    let head: Uint8Array | undefined;
    for (const [id, page] of rows) {
      if (id === 0) head = page;
    }
    if (head === undefined) return err(Status.InvalidMessage);
    const n = this.#fileCount(head);
    if (n === undefined) return err(Status.InvalidMessage);
    const pages: Array<readonly [number, Uint8Array]> = [];
    for (const [id, page] of rows) {
      if (id < 0 || id >= n) return err(Status.InvalidMessage);
      this.#pages.set(id, page);
      pages.push([id, page]);
    }
    this.#count = n;
    this.#known = true;
    this.#fixed = true;
    this.#image = undefined;
    return ok(pages);
  }

  // num is how many pages the file holds, including page 0.
  num(): number {
    return this.#count;
  }

  // dirtyIds lists pages a commit will write.
  dirtyIds(): number[] {
    return [...this.#dirty];
  }

  // install copies one peer page in. Page 0 sets the file length.
  install(id: number, page: Uint8Array): Status {
    if (!Number.isInteger(id) || id < 0 || page.byteLength < 1) {
      return Status.InvalidMessage;
    }
    if (id === 0 && page.byteLength !== pageBytes) return Status.InvalidMessage;
    const copy = new Uint8Array(page.byteLength);
    copy.set(page);
    if (id === 0) {
      const n = this.#fileCount(copy);
      if (n === undefined) return Status.InvalidMessage;
      this.#count = n;
      this.#known = true;
      this.#remember(0, copy);
      this.#pages.set(0, copy);
      this.#dirty.delete(0);
      this.#stamp++;
      return Status.Success;
    }
    if (id >= this.#count) return Status.OutOfBounds;
    this.#remember(id, copy);
    this.#pages.set(id, copy);
    this.#dirty.delete(id);
    this.#stamp++;
    return Status.Success;
  }

  // copyDirty copies the dirty pages. The undo set stays until the commit lands.
  copyDirty(): Array<readonly [number, Uint8Array]> {
    const out: Array<readonly [number, Uint8Array]> = [];
    for (const id of this.#dirty) {
      const page = this.#pages.get(id);
      if (page === undefined) continue;
      out.push([id, page.slice()]);
    }
    return out;
  }

  // dropDirty forgets the commit. Call it after the store write succeeds.
  dropDirty(): void {
    this.#dirty.clear();
    this.#undo.clear();
    for (const [id, page] of this.#pages) this.#remember(id, page);
  }

  // takeDirty copies the dirty pages and clears the set.
  takeDirty(): Array<readonly [number, Uint8Array]> {
    const out = this.copyDirty();
    this.dropDirty();
    return out;
  }

  // rollback puts back the pages this commit replaced.
  rollback(): void {
    for (const id of this.#dirty) {
      const prev = this.#undo.get(id);
      if (prev === undefined) this.#pages.delete(id);
      else this.#pages.set(id, prev);
    }
    this.#undo.clear();
    this.#dirty.clear();
    this.#stamp++;
    const head = this.#pages.get(0);
    if (head !== undefined) {
      const n = this.#fileCount(head);
      if (n !== undefined) this.#count = n;
    }
  }

  // read returns the loaded page at off. A missing page is read first.
  async read(off: number, len: number): Promise<ValStat<Uint8Array>> {
    if (off % pageBytes !== 0 || !Number.isInteger(len) || len < 1) {
      return err(Status.StorageError);
    }
    const id = off / pageBytes;
    const hit = this.#pages.get(id);
    if (hit !== undefined) {
      if (hit.byteLength !== len) return err(Status.StorageError);
      return ok(hit);
    }
    const tRead = performance.now();
    const [page, st] = await this.#fetch(id, len);
    this.#readN += 1;
    this.#readMillis += performance.now() - tRead;
    if (st !== Status.Success) return err(st);
    if (page === undefined) {
      if (id === 0 && !this.#known) return err(Status.NotFound);
      return err(Status.InvalidMessage);
    }
    if (page.byteLength !== len) return err(Status.InvalidMessage);
    return ok(this.#hold(id, page));
  }

  // remember keeps the bytes from before this commit mutates page.
  #remember(id: number, page: Uint8Array): void {
    if (!this.#undo.has(id)) this.#undo.set(id, page.slice());
  }

  // fetch reads one page. A length other than pageBytes is an overflow page.
  #fetch(id: number, len: number): Promise<ValStat<Uint8Array | undefined>> {
    return this.store.readPage(id, len);
  }

  // resetReads starts a new count of page fetches.
  resetReads(): void {
    this.#readN = 0;
    this.#readMillis = 0;
  }

  // takeReads returns page fetches since resetReads and clears the count.
  takeReads(): { n: number; millis: number } {
    const n = this.#readN;
    const millis = Math.round(this.#readMillis);
    this.#readN = 0;
    this.#readMillis = 0;
    return { n, millis };
  }

  // hold keeps page. Page 0 records the file length.
  #hold(id: number, page: Uint8Array): Uint8Array {
    this.#remember(id, page);
    this.#pages.set(id, page);
    if (id === 0) {
      this.#known = true;
      const n = this.#fileCount(page);
      if (n !== undefined) this.#count = n;
    }
    return page;
  }

  // write keeps bytes as page id.
  write(off: number, bytes: Uint8Array): Status {
    if (off % pageBytes !== 0 || bytes.byteLength < 1) {
      return Status.StorageError;
    }
    const id = off / pageBytes;
    if (id === 0) {
      if (bytes.byteLength !== pageBytes) return Status.InvalidMessage;
      const n = this.#fileCount(bytes);
      if (n === undefined) return Status.InvalidMessage;
      this.#known = true;
      this.#count = n;
    }
    this.#pages.set(id, bytes);
    if (id >= this.#count) this.#count = id + 1;
    this.#dirty.add(id);
    this.#stamp++;
    return Status.Success;
  }

  // release drops a clean page that is not page 0.
  release(id: number): void {
    if (!Number.isInteger(id) || id <= 0 || this.#dirty.has(id)) return;
    this.#pages.delete(id);
    this.#undo.delete(id);
  }

  // sync keeps the buffers. The page store is written by the commit.
  sync(): Status {
    return Status.Success;
  }

  // close drops nothing. The loaded pages stay until keep.
  close(): void {}
}
