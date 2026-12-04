// TreeEntDB is IEntDB over a TreeDB. IndexedDB holds the pager pages.

import { bytesEqual } from "../shared/binary";
import { type Ent } from "../shared/blockpile/ent.ts";
import { pageBytes, type PageIO, Pager } from "../shared/blockpile/pager.ts";
import { TreeDB } from "../shared/blockpile/treedb.ts";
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
import { openAt } from "../stores/idb/idbutil";
import { realmLabel } from "../stores/realm";
import {
  applyOp,
  dateSpecMayMatch,
  isLiveEnt,
  tagMatches,
  tagSpecMayMatch,
  typesChanged,
} from "./entdb";

const pageStore = "pages";
const treeIdbVersion = 1;

// TreeEntDB reads ents from a TreeDB. open loads that tree from IndexedDB.
export class TreeEntDB implements IEntDB {
  // constructor wraps an open tree. io is the image flush writes. db stores it.
  constructor(
    private trees: TreeDB,
    private io?: BufIO,
    private db?: IDBDatabase,
  ) {}

  // open reads every page from db. An empty store creates a tree.
  static async open(db: IDBDatabase): Promise<ValStat<TreeEntDB>> {
    const [buf, bst] = await readPages(db);
    if (bst !== Status.Success) return err(bst);
    const [opened, st] = openImage(buf);
    if (st !== Status.Success || opened === undefined) return err(st);
    return ok(new TreeEntDB(opened.trees, opened.io, db));
  }

  // close releases the tree and the IndexedDB connection.
  close() {
    this.trees.close();
    if (this.db !== undefined) this.db.close();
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

  // apply runs ops in order, then flushes. A later op sees the earlier write.
  async apply(ops: IOp[]) {
    const types = new Set<string>();
    const eids: EntityID[] = [];
    const stats: Status[] = [];
    const prior = this.io?.buf.slice();
    let changed = false;
    for (const op of ops) {
      const [curr, cst] = this.#row<Uint8Array>(op.eid);
      if (cst !== Status.Success) {
        stats.push(cst);
        continue;
      }
      const [next, st] = applyOp(curr, op);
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
    if (!changed) return { stats, types, eids };
    const fst = await this.#persist();
    if (fst !== Status.Success) {
      this.#restore(prior);
      return {
        stats: stats.map((s) => s === Status.Success ? fst : s),
        types: new Set<string>(),
        eids: [],
      };
    }
    return { stats, types, eids };
  }

  // clear drops every ent and tombstone, then writes the empty image.
  async clear(): Promise<Status> {
    const [opened, st] = openImage(undefined);
    if (st !== Status.Success || opened === undefined) return st;
    const fst = opened.trees.flush();
    if (fst !== Status.Success) {
      opened.trees.close();
      return fst;
    }
    if (this.db !== undefined) {
      const wst = await writePages(this.db, opened.io.buf);
      if (wst !== Status.Success) {
        opened.trees.close();
        return wst;
      }
    }
    this.trees.close();
    this.trees = opened.trees;
    this.io = opened.io;
    return Status.Success;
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

  // persist flushes the pager, then writes pages when this tree has a database.
  async #persist(): Promise<Status> {
    const st = this.trees.flush();
    if (st !== Status.Success) return st;
    if (this.db === undefined || this.io === undefined) return Status.Success;
    return writePages(this.db, this.io.buf);
  }

  // restore reopens a flushed image after a failed persist.
  #restore(buf: Uint8Array | undefined): void {
    if (buf === undefined) return;
    const [opened, st] = openImage(buf);
    if (st !== Status.Success || opened === undefined) return;
    this.trees.close();
    this.trees = opened.trees;
    this.io = opened.io;
  }
}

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

// openImage opens buf, or creates a tree when buf is missing or empty.
function openImage(
  buf: Uint8Array | undefined,
): ValStat<{ trees: TreeDB; io: BufIO }> {
  const empty = buf === undefined || buf.byteLength === 0;
  const io = new BufIO(empty ? undefined : buf);
  const [pager, pst] = Pager.open(io);
  if (pst !== Status.Success || pager === undefined) return err(pst);
  const [trees, tst] = empty ? TreeDB.create(pager) : TreeDB.open(pager);
  if (tst !== Status.Success || trees === undefined) {
    pager.close();
    return err(tst);
  }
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
  if (!(row.body instanceof Uint8Array)) return undefined;
  const rec: IEntRecord = {
    eid: row.eid,
    crd: row.createdAt.getTime(),
    upd: row.updatedAt.getTime(),
    ctr: row.ctr,
    typ: row.type,
  };
  if (row.pid !== undefined) rec.pid = row.pid;
  if (row.tags !== undefined) rec.tags = row.tags;
  if (row.body.byteLength > 0) rec.body = row.body;
  const rlm = realmLabel(row.rlm);
  if (rlm !== undefined) rec.rlm = rlm;
  return rec;
}

// writePages replaces the page store with buf. Keys stay dense from 0.
function writePages(db: IDBDatabase, buf: Uint8Array): Promise<Status> {
  if (buf.byteLength % pageBytes !== 0) {
    return Promise.resolve(Status.DatabaseError);
  }
  let tx: IDBTransaction;
  try {
    tx = db.transaction(pageStore, "readwrite");
  } catch {
    return Promise.resolve(Status.DatabaseError);
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (st: Status) => {
      if (done) return;
      done = true;
      resolve(st);
    };
    const store = tx.objectStore(pageStore);
    const n = buf.byteLength / pageBytes;
    let failed = false;
    tx.oncomplete = () => {
      finish(failed ? Status.DatabaseError : Status.Success);
    };
    tx.onerror = () => finish(Status.DatabaseError);
    store.clear();
    for (let i = 0; i < n; i++) {
      const page = buf.slice(i * pageBytes, (i + 1) * pageBytes);
      const req = store.put(page, i);
      req.onerror = () => {
        failed = true;
      };
    }
  });
}

// openTreeEntDB opens name and loads its pager pages.
export async function openTreeEntDB(
  name: string,
): Promise<ValStat<TreeEntDB>> {
  let db: IDBDatabase;
  try {
    db = await openAt(name, treeIdbVersion, upgradePages);
  } catch {
    return err(Status.DatabaseClosed);
  }
  const opened = await TreeEntDB.open(db);
  if (opened[1] !== Status.Success) db.close();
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

// upgradePages creates the out-of-line page store.
function upgradePages(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(pageStore)) {
    db.createObjectStore(pageStore);
  }
}

// readPages loads pages 0..n into one buffer. An empty store is undefined.
function readPages(
  db: IDBDatabase,
): Promise<ValStat<Uint8Array | undefined>> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (res: ValStat<Uint8Array | undefined>) => {
      if (done) return;
      done = true;
      resolve(res);
    };
    const tx = db.transaction(pageStore, "readonly");
    const pages: Uint8Array[] = [];
    const req = tx.objectStore(pageStore).openCursor();
    tx.onerror = () => finish(err(Status.DatabaseError));
    req.onerror = (ev) => {
      ev.preventDefault();
      finish(err(Status.DatabaseError));
    };
    req.onsuccess = () => {
      if (done) return;
      const cur = req.result;
      if (cur === null) {
        finish(ok(packPages(pages)));
        return;
      }
      const page = pageOf(cur.key, cur.value, pages.length);
      if (page === undefined) {
        finish(err(Status.InvalidMessage));
        return;
      }
      pages.push(page);
      cur.continue();
    };
  });
}

// packPages joins pages in order. No pages is an empty file.
function packPages(pages: Uint8Array[]): Uint8Array | undefined {
  if (pages.length === 0) return undefined;
  const buf = new Uint8Array(pages.length * pageBytes);
  for (let i = 0; i < pages.length; i++) buf.set(pages[i], i * pageBytes);
  return buf;
}

// pageOf accepts the next page id and one full page. Anything else is absent.
function pageOf(
  key: IDBValidKey,
  value: unknown,
  next: number,
): Uint8Array | undefined {
  if (key !== next) return undefined;
  let bytes: Uint8Array | undefined;
  if (value instanceof Uint8Array && value.byteLength === pageBytes) {
    bytes = value;
  } else if (value instanceof ArrayBuffer && value.byteLength === pageBytes) {
    bytes = new Uint8Array(value);
  }
  if (bytes === undefined) return undefined;

  // Copy before the cursor moves. IndexedDB may reuse the value buffer.
  const copy = new Uint8Array(pageBytes);
  copy.set(bytes);
  return copy;
}

// BufIO is the pager file image. Reads copy so the cache can outlive the source.
class BufIO implements PageIO {
  buf: Uint8Array;

  constructor(buf: Uint8Array | undefined) {
    this.buf = buf ?? new Uint8Array(0);
  }

  // read copies len bytes at off. An empty file is NotFound.
  read(off: number, len: number): ValStat<Uint8Array> {
    if (this.buf.byteLength === 0 && off === 0) return err(Status.NotFound);
    if (off < 0 || len < 0 || off + len > this.buf.byteLength) {
      return err(Status.StorageError);
    }
    return ok(this.buf.slice(off, off + len));
  }

  // write copies bytes at off, growing the buffer.
  write(off: number, bytes: Uint8Array): Status {
    const end = off + bytes.byteLength;
    if (end > this.buf.byteLength) {
      const next = new Uint8Array(end);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf.set(bytes, off);
    return Status.Success;
  }

  // sync keeps the buffer. IndexedDB is written by a later flush.
  sync(): Status {
    return Status.Success;
  }

  // close drops nothing. The buffer stays for a reopen.
  close(): void {}
}
