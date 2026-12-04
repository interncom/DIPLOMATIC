// TreeEntDB is IEntDB over a TreeDB. IndexedDB holds the pager pages.

import { type Ent } from "../shared/blockpile/ent.ts";
import { pageBytes, type PageIO, Pager } from "../shared/blockpile/pager.ts";
import { TreeDB } from "../shared/blockpile/treedb.ts";
import { Status } from "../shared/consts";
import {
  EntitiesQuery,
  EntityID,
  Hash,
  ICrypto,
  IEntDB,
  IEntity,
  IEntRow,
  IOp,
} from "../shared/types";
import { err, ok, type ValStat } from "../shared/valstat.ts";
import { openAt } from "../stores/idb/idbutil";
import { realmLabel } from "../stores/realm";
import { isLiveEnt } from "./entdb";

const pageStore = "pages";
const treeIdbVersion = 1;

// TreeEntDB reads ents from a TreeDB. open loads that tree from IndexedDB.
export class TreeEntDB implements IEntDB {
  // constructor wraps an open tree. db is set when the pages came from IndexedDB.
  constructor(private trees: TreeDB, private db?: IDBDatabase) {}

  // open reads every page from db. An empty store creates a tree.
  static async open(db: IDBDatabase): Promise<ValStat<TreeEntDB>> {
    const [buf, bst] = await readPages(db);
    if (bst !== Status.Success) return err(bst);
    const io = new BufIO(buf);
    const [pager, pst] = Pager.open(io);
    if (pst !== Status.Success || pager === undefined) return err(pst);
    const [trees, tst] = buf === undefined
      ? TreeDB.create(pager)
      : TreeDB.open(pager);
    if (tst !== Status.Success || trees === undefined) {
      pager.close();
      return err(tst);
    }
    return ok(new TreeEntDB(trees, db));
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

  // getEntities is not implemented yet.
  async getEntities<T>(
    _query: EntitiesQuery,
  ): Promise<ValStat<IEntity<T>[]>> {
    return err(Status.NotImplemented);
  }

  // countEntities is not implemented yet.
  async countEntities(
    _query: { type: string },
  ): Promise<ValStat<number>> {
    return err(Status.NotImplemented);
  }

  // checksum is not implemented yet.
  async checksum(_crypto: ICrypto): Promise<ValStat<Hash>> {
    return err(Status.NotImplemented);
  }

  // apply is not implemented yet.
  async apply(ops: IOp[]) {
    return {
      stats: ops.map(() => Status.NotImplemented),
      types: new Set<string>(),
      eids: [],
    };
  }

  // clear is not implemented yet.
  async clear(): Promise<Status> {
    return Status.NotImplemented;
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
