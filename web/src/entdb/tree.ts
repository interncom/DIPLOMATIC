// TreeEntDB is IEntDB over a TreeDB. A PageStore holds the pager pages.

import { bytesEqual } from "../shared/binary";
import { readU32 } from "../shared/blockpile/bytes.ts";
import { type Ent } from "../shared/blockpile/ent.ts";
import { pageBytes, pageHead, type PageIO } from "../shared/blockpile/pager.ts";
import { PageSeal } from "../shared/blockpile/pageseal.ts";
import { metaGenOff, TreeDB } from "../shared/blockpile/treedb.ts";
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
import { err, ok, type ValStat } from "../shared/valstat.ts";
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

// TreeEntDB reads ents from a TreeDB. open loads that tree from a page store.
export class TreeEntDB implements IEntDB {
  // pages are the ids committed by the last successful write.
  #pages: number[] = [];

  // constructor wraps an open tree. io is the image flush writes. store saves it.
  constructor(
    private trees: TreeDB,
    private seal: PageSeal,
    private io?: BufIO,
    private store?: PageStore,
  ) {}

  // open reads every page from store. An empty store creates a tree.
  static async open(
    store: PageStore,
    seal: PageSeal,
  ): Promise<ValStat<TreeEntDB>> {
    const [buf, bst] = await store.read();
    if (bst !== Status.Success) return err(bst);
    const [opened, st] = openImage(buf, seal);
    if (st !== Status.Success || opened === undefined) return err(st);
    return ok(new TreeEntDB(opened.trees, seal, opened.io, store));
  }

  // close releases the tree and the page store.
  close() {
    this.trees.close();
    if (this.store !== undefined) this.store.close();
  }

  // getRow returns the live ent or the tombstone for eid.
  async getRow<T>(
    eid: EntityID,
  ): Promise<ValStat<IEntRow<T> | undefined>> {
    return this.#row(eid);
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
    const [ents, st] = this.#ofQuery(query);
    if (st !== Status.Success) return err(st);
    const out: IEntity<T>[] = [];
    for (const ent of ents ?? []) {
      if (ent.type.length === 0) continue;
      const body = byteBody<T>(ent.body);
      if (body === undefined) return err(Status.InvalidMessage);
      out.push(liveEnt(ent, body));
    }
    return ok(out);
  }

  // countEntities counts live ents of one type. Tombstones are not indexed.
  async countEntities({ type }: { type: string }): Promise<ValStat<number>> {
    return this.trees.countType(type);
  }

  // checksum covers live ents and tombstones. Order does not matter.
  async checksum(crypto: ICrypto): Promise<ValStat<Hash>> {
    const revs: IEntRev[] = [];
    const st = this.trees.each((ent) => {
      revs.push({
        eid: ent.eid,
        updatedAt: ent.updatedAt,
        ctr: ent.ctr,
      });
      return true;
    });
    if (st !== Status.Success) return err(st);
    return checksumEntRevs(revs, crypto);
  }

  // gen is the commit count the last flush wrote.
  gen(): number {
    return this.trees.gen();
  }

  // pull installs the named pages. An empty list is a no-op.
  // gen is the commit those ids belong to. A newer page 0 loads the whole file.
  async pull(ids: readonly number[], gen?: number): Promise<Status> {
    const store = this.store;
    const io = this.io;
    if (ids.length === 0 || store === undefined || io === undefined) {
      return Status.Success;
    }
    const [pages, st] = await store.readSome(ids);
    if (st !== Status.Success || pages === undefined) return st;
    const [have, hst] = headerGen(this.trees, pages);
    if (hst !== Status.Success) return hst;
    if (gen !== undefined && have !== gen) return this.#loadAll();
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
    return this.#applyMemory(ops);
  };

  // clear drops every ent and tombstone. A store then writes the empty image.
  async clear(): Promise<Status> {
    const store = this.store;
    if (store === undefined || this.io === undefined) {
      return this.#clearMemory();
    }
    const [opened, st] = openImage(undefined, this.seal);
    if (st !== Status.Success || opened === undefined) return st;
    const fst = opened.trees.flush();
    if (fst !== Status.Success) {
      opened.trees.close();
      return fst;
    }
    const ids = opened.io.dirtyIds();
    const cst = await commitPages(store, opened.io);
    if (cst !== Status.Success) {
      opened.trees.close();
      return cst;
    }
    this.trees.close();
    this.trees = opened.trees;
    this.io = opened.io;
    this.#pages = ids;
    return Status.Success;
  }

  // applyMemory mutates this image. There is no peer to catch up with.
  async #applyMemory(ops: IOp[]) {
    const prior = this.io?.buf.slice();
    const result = this.#mutate(ops);
    if (!result.changed) {
      return { stats: result.stats, types: result.types, eids: result.eids };
    }
    const fst = await this.#persist();
    if (fst !== Status.Success) {
      this.#restore(prior);
      return {
        stats: result.stats.map((s) => s === Status.Success ? fst : s),
        types: new Set<string>(),
        eids: [],
      };
    }
    return { stats: result.stats, types: result.types, eids: result.eids };
  }

  // clearMemory swaps in an empty image. A page store uses clear.
  async #clearMemory(): Promise<Status> {
    const [opened, st] = openImage(undefined, this.seal);
    if (st !== Status.Success || opened === undefined) return st;
    const fst = opened.trees.flush();
    if (fst !== Status.Success) {
      opened.trees.close();
      return fst;
    }
    this.trees.close();
    this.trees = opened.trees;
    this.io = opened.io;
    return Status.Success;
  }

  // mutate applies ops to the open tree. It does not flush.
  #mutate(ops: IOp[]): Mutated {
    const types = new Set<string>();
    const eids: EntityID[] = [];
    const stats: Status[] = [];
    let changed = false;
    for (const op of ops) {
      const [curr, cst] = this.#row<Uint8Array>(op.eid);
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
      const pst = this.trees.put(rec);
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
  #ofQuery(query: EntitiesQuery): ValStat<Ent[]> {
    // updatedAt is a bound on the type index.
    if ("updatedAt" in query) {
      const [win, bst] = bounds(query);
      if (bst !== Status.Success) return err(bst);
      if (win === undefined) return ok([]);
      return this.trees.ofType(query.type, win.lo, win.hi);
    }

    // A tag spec that cannot match skips the scan.
    if ("tag" in query) {
      const [may, tst] = tagSpecMayMatch(query.tag);
      if (tst !== Status.Success) return err(tst);
      if (!may) return ok([]);
    }

    const [ents, st] = this.trees.ofType(query.type);
    if (st !== Status.Success) return err(st);
    const rows = ents ?? [];
    if ("pid" in query) return ok(withPid(rows, query.pid));
    if ("tag" in query) return ok(withTag(rows, query.tag));
    return ok(rows);
  }

  // row reads eid once. An empty type is a tombstone, so getEnt can drop it.
  #row<T>(eid: EntityID): ValStat<IEntRow<T> | undefined> {
    const [ent, st] = this.trees.get(eid);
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
    const st = this.trees.flush();
    if (st !== Status.Success) return st;
    if (this.io === undefined) return Status.Success;
    return this.#commit(this.io);
  }

  // commit writes io's dirty pages and remembers their ids.
  async #commit(io: BufIO): Promise<Status> {
    if (this.store === undefined) return Status.Success;
    const ids = io.dirtyIds();
    const st = await commitPages(this.store, io);
    if (st === Status.Success) this.#pages = ids;
    return st;
  }

  // install copies pages into the open image and reopens the roots.
  #install(
    io: BufIO,
    pages: ReadonlyArray<readonly [number, Uint8Array]>,
  ): Status {
    let count = io.buf.byteLength / pageBytes;
    for (const [id, page] of pages) {
      if (id !== 0) continue;
      const [plain, st] = this.trees.pagePlain(0, page);
      if (st !== Status.Success) return st;
      if (plain === undefined) return Status.InvalidMessage;
      count = readU32(plain, 4);
    }
    const pst = io.place(count, pages);
    if (pst !== Status.Success) return pst;
    return this.trees.place(pages);
  }

  // loadAll replaces the image with every page in the store.
  async #loadAll(): Promise<Status> {
    const store = this.store;
    if (store === undefined) return Status.DatabaseError;
    const [buf, st] = await store.read();
    if (st !== Status.Success) return st;
    const [opened, ost] = openImage(buf, this.seal);
    if (ost !== Status.Success) return ost;
    if (opened === undefined) return Status.DatabaseError;
    this.trees.close();
    this.trees = opened.trees;
    this.io = opened.io;
    return Status.Success;
  }

  // restore reopens a flushed image after a failed persist.
  #restore(buf: Uint8Array | undefined): void {
    if (buf === undefined) return;
    const [opened, st] = openImage(buf, this.seal);
    if (st !== Status.Success || opened === undefined) return;
    this.trees.close();
    this.trees = opened.trees;
    this.io = opened.io;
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
  trees: TreeDB,
  pages: ReadonlyArray<readonly [number, Uint8Array]>,
): ValStat<number | undefined> {
  for (const [id, page] of pages) {
    if (id !== 0) continue;
    const [plain, st] = trees.pagePlain(0, page);
    if (st !== Status.Success) return err(st);
    if (plain === undefined) return err(Status.InvalidMessage);
    return ok(readU32(plain, pageHead + metaGenOff));
  }
  return ok(undefined);
}

// openImage opens buf, or creates a tree when buf is missing or empty.
function openImage(
  buf: Uint8Array | undefined,
  seal: PageSeal,
): ValStat<{ trees: TreeDB; io: BufIO }> {
  const empty = buf === undefined || buf.byteLength === 0;
  const io = new BufIO(empty ? undefined : buf);
  const [trees, tst] = empty ? TreeDB.create(io, seal) : TreeDB.open(io, seal);
  if (tst !== Status.Success) return err(tst);
  if (trees === undefined) return err(Status.DatabaseError);
  return ok({ trees, io });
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

// commitPages writes io's dirty pages. A failed commit leaves the store as it was.
function commitPages(store: PageStore, io: BufIO): Promise<Status> {
  const count = io.buf.byteLength / pageBytes;
  if (!Number.isInteger(count)) return Promise.resolve(Status.DatabaseError);
  return store.write(count, io.takeDirty());
}

// openTreeEntDB opens a new page database and loads its tree.
export async function openTreeEntDB(
  name: string,
  seal: PageSeal,
): Promise<ValStat<TreeEntDB>> {
  const [store, st] = await PageIDB.open(name);
  if (st !== Status.Success || store === undefined) return err(st);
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

// BufIO is the pager file image. Reads copy so the cache can outlive the source.
class BufIO implements PageIO {
  buf: Uint8Array;
  #dirty = new Set<number>();

  constructor(buf: Uint8Array | undefined) {
    this.buf = buf ?? new Uint8Array(0);
  }

  // dirtyIds lists pages a commit will write.
  dirtyIds(): number[] {
    return [...this.#dirty];
  }

  // place copies pages into a file of count pages. It does not mark them dirty.
  place(
    count: number,
    pages: ReadonlyArray<readonly [number, Uint8Array]>,
  ): Status {
    if (!Number.isInteger(count) || count < 1) return Status.StorageError;
    const bytes = count * pageBytes;
    if (this.buf.byteLength !== bytes) {
      const next = new Uint8Array(bytes);
      next.set(this.buf.subarray(0, Math.min(this.buf.byteLength, bytes)));
      this.buf = next;
    }
    for (const [id, page] of pages) {
      if (
        !Number.isInteger(id) || id < 0 || id >= count ||
        page.byteLength !== pageBytes
      ) {
        return Status.StorageError;
      }
      this.buf.set(page, id * pageBytes);
    }
    return Status.Success;
  }

  // takeDirty copies the dirty pages and clears the set.
  takeDirty(): Array<readonly [number, Uint8Array]> {
    const out: Array<readonly [number, Uint8Array]> = [];
    for (const id of this.#dirty) {
      const off = id * pageBytes;
      out.push([id, this.buf.slice(off, off + pageBytes)]);
    }
    this.#dirty.clear();
    return out;
  }

  // read copies len bytes at off. An empty file is NotFound.
  read(off: number, len: number): ValStat<Uint8Array> {
    if (this.buf.byteLength === 0 && off === 0) return err(Status.NotFound);
    if (off < 0 || len < 0 || off + len > this.buf.byteLength) {
      return err(Status.StorageError);
    }
    return ok(this.buf.slice(off, off + len));
  }

  // write copies one page at off. off is a page boundary.
  write(off: number, bytes: Uint8Array): Status {
    if (off % pageBytes !== 0 || bytes.byteLength !== pageBytes) {
      return Status.StorageError;
    }
    const end = off + pageBytes;
    if (end > this.buf.byteLength) {
      const next = new Uint8Array(end);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf.set(bytes, off);
    this.#dirty.add(off / pageBytes);
    return Status.Success;
  }

  // sync keeps the buffer. The page store is written by a later commit.
  sync(): Status {
    return Status.Success;
  }

  // close drops nothing. The buffer stays for a reopen.
  close(): void {}
}
