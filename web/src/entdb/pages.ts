// PageIDB stores one pager page per IndexedDB row.

import { pageBytes } from "../shared/blockpile/pager.ts";
import { Status } from "../shared/consts";
import { err, ok, type ValStat } from "../shared/valstat.ts";
import { openAt } from "../stores/idb/idbutil";

const pageStore = "pages";

// pageIdbVersion is the schema of this database. It does not match EntIDB.
const pageIdbVersion = 1;

// PageStore is the pager file. read loads it. write commits one flush.
export interface PageStore {
  read(): Promise<ValStat<Uint8Array | undefined>>;
  write(
    count: number,
    pages: ReadonlyArray<readonly [number, Uint8Array]>,
  ): Promise<Status>;
  close(): void;
}

// PageIDB is the IndexedDB page file. A commit is one transaction.
export class PageIDB implements PageStore {
  #count = 0;

  // constructor wraps an open database.
  constructor(private db: IDBDatabase) {}

  // open creates name when it is missing. The name must not be an EntIDB file.
  static async open(name: string): Promise<ValStat<PageIDB>> {
    if (typeof indexedDB === "undefined") return err(Status.DatabaseClosed);
    try {
      const db = await openAt(name, pageIdbVersion, upgradePages);
      return ok(new PageIDB(db));
    } catch {
      return err(Status.DatabaseError);
    }
  }

  // close releases the database connection.
  close(): void {
    this.db.close();
  }

  // read loads pages 0..n into one buffer. An empty store is undefined.
  read(): Promise<ValStat<Uint8Array | undefined>> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (res: ValStat<Uint8Array | undefined>) => {
        if (done) return;
        done = true;
        resolve(res);
      };
      let tx: IDBTransaction;
      try {
        tx = this.db.transaction(pageStore, "readonly");
      } catch {
        finish(err(Status.DatabaseError));
        return;
      }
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
          const buf = packPages(pages);
          this.#count = buf === undefined ? 0 : buf.byteLength / pageBytes;
          finish(ok(buf));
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

  // write puts pages and deletes ids at or past count, in one transaction.
  write(
    count: number,
    pages: ReadonlyArray<readonly [number, Uint8Array]>,
  ): Promise<Status> {
    if (!Number.isInteger(count) || count < 0) {
      return Promise.resolve(Status.DatabaseError);
    }
    for (const [id, page] of pages) {
      if (
        !Number.isInteger(id) || id < 0 || id >= count ||
        page.byteLength !== pageBytes
      ) {
        return Promise.resolve(Status.DatabaseError);
      }
    }
    let tx: IDBTransaction;
    try {
      tx = this.db.transaction(pageStore, "readwrite");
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
      let failed = false;
      tx.oncomplete = () => {
        if (!failed) this.#count = count;
        finish(failed ? Status.DatabaseError : Status.Success);
      };
      tx.onerror = () => finish(Status.DatabaseError);
      for (const [id, page] of pages) {
        const copy = new Uint8Array(pageBytes);
        copy.set(page);
        const req = store.put(copy, id);
        req.onerror = () => {
          failed = true;
        };
      }
      for (let id = count; id < this.#count; id++) {
        const req = store.delete(id);
        req.onerror = () => {
          failed = true;
        };
      }
    });
  }
}

// upgradePages creates the out-of-line page store.
function upgradePages(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(pageStore)) {
    db.createObjectStore(pageStore);
  }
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
