// PageIDB stores one pager page per IndexedDB row.

import { pageBytes } from "../shared/blockpile/btree/pager.ts";
import { Status } from "../shared/consts";
import { err, ok, type ValStat } from "../shared/valstat.ts";
import { openAt } from "../stores/idb/idbutil";

const pageStore = "pages";
const overflowStore = "overflow";
const logStore = "log";
const pageLogEvery = 50;

// pageIdbVersion is the schema of this database. It does not match EntIDB.
// Version 4 keeps a page that is not pageBytes in the overflow store.
const pageIdbVersion = 4;

// PageStore is the pager file. read loads a uniform file. entries lists each page.
export interface PageStore {
  read(): Promise<ValStat<Uint8Array | undefined>>;
  count(): Promise<ValStat<number>>;
  entries(): Promise<ValStat<Array<readonly [number, Uint8Array]>>>;
  readPage(id: number, len?: number): Promise<ValStat<Uint8Array | undefined>>;
  readSome(
    ids: readonly number[],
  ): Promise<ValStat<Array<readonly [number, Uint8Array]>>>;
  write(
    count: number,
    pages: ReadonlyArray<readonly [number, Uint8Array]>,
  ): Promise<Status>;
  close(): void;
}

// PageIDB is the IndexedDB page file. One transaction writes one commit.
export class PageIDB implements PageStore {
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
  // A hole or a page that is not pageBytes is InvalidMessage.
  read(): Promise<ValStat<Uint8Array | undefined>> {
    return this.entries().then((res) => {
      const [rows, st] = res;
      if (st !== Status.Success) return err(st);
      if (rows.length === 0) return ok(undefined);
      const pages: Uint8Array[] = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (
          row === undefined || row[0] !== i || row[1].byteLength !== pageBytes
        ) {
          return err(Status.InvalidMessage);
        }
        pages.push(row[1]);
      }
      return ok(packPages(pages));
    });
  }

  // count is the number of stored page rows. It does not read them.
  count(): Promise<ValStat<number>> {
    let tx: IDBTransaction;
    try {
      tx = this.db.transaction(pageStore, "readonly");
    } catch {
      return Promise.resolve(err(Status.DatabaseError));
    }
    const req = tx.objectStore(pageStore).count();
    return new Promise((resolve) => {
      req.onerror = () => resolve(err(Status.DatabaseError));
      req.onsuccess = () => resolve(ok(req.result));
    });
  }

  // entries loads the fixed pages in one request. A longer page is left out.
  entries(): Promise<ValStat<Array<readonly [number, Uint8Array]>>> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (
        res: ValStat<Array<readonly [number, Uint8Array]>>,
      ) => {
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
      const store = tx.objectStore(pageStore);
      const keysReq = store.getAllKeys();
      const valsReq = store.getAll();
      let keys: unknown[] | undefined;
      let vals: unknown[] | undefined;
      const fail = (ev: Event) => {
        ev.preventDefault();
        finish(err(Status.DatabaseError));
      };
      tx.onerror = () => finish(err(Status.DatabaseError));
      keysReq.onerror = fail;
      valsReq.onerror = fail;
      // join pairs the two results. Either request may land first.
      const join = () => {
        if (keys === undefined || vals === undefined) return;
        finish(fixedRows(keys, vals));
      };
      keysReq.onsuccess = () => {
        const got: unknown = keysReq.result;
        if (!Array.isArray(got)) {
          finish(err(Status.InvalidMessage));
          return;
        }
        keys = listOf(got);
        join();
      };
      valsReq.onsuccess = () => {
        const got: unknown = valsReq.result;
        if (!Array.isArray(got)) {
          finish(err(Status.InvalidMessage));
          return;
        }
        vals = listOf(got);
        join();
      };
    });
  }

  // readPage loads one page. A length other than pageBytes is the overflow store.
  readPage(
    id: number,
    len = pageBytes,
  ): Promise<ValStat<Uint8Array | undefined>> {
    if (!Number.isInteger(id) || id < 0) {
      return Promise.resolve(err(Status.InvalidMessage));
    }
    const name = len === pageBytes ? pageStore : overflowStore;
    let tx: IDBTransaction;
    try {
      tx = this.db.transaction(name, "readonly");
    } catch {
      return Promise.resolve(err(Status.DatabaseError));
    }
    const req = tx.objectStore(name).get(id);
    return new Promise((resolve) => {
      req.onerror = () => resolve(err(Status.DatabaseError));
      req.onsuccess = () => resolve(this.#got(req.result));
    });
  }

  // got accepts one stored value. Undefined means the id is absent.
  #got(value: unknown): ValStat<Uint8Array | undefined> {
    if (value === undefined) return ok(undefined);
    const page = copyPage(value);
    if (page === undefined) return err(Status.InvalidMessage);
    return ok(page);
  }

  // readSome loads ids. A missing page is InvalidMessage. It does not scan.
  readSome(
    ids: readonly number[],
  ): Promise<ValStat<Array<readonly [number, Uint8Array]>>> {
    for (const id of ids) {
      if (!Number.isInteger(id) || id < 0) {
        return Promise.resolve(err(Status.InvalidMessage));
      }
    }
    let tx: IDBTransaction;
    try {
      tx = this.db.transaction([pageStore, overflowStore], "readonly");
    } catch {
      return Promise.resolve(err(Status.DatabaseError));
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (
        res: ValStat<Array<readonly [number, Uint8Array]>>,
      ) => {
        if (done) return;
        done = true;
        resolve(res);
      };
      if (ids.length === 0) {
        finish(ok([]));
        return;
      }
      const fixed = tx.objectStore(pageStore);
      const over = tx.objectStore(overflowStore);
      const pages: Array<readonly [number, Uint8Array]> = [];
      let left = ids.length;
      let bad = false;
      // take records one stored page. A missing or unreadable page fails the read.
      const take = (id: number, value: unknown) => {
        const page = copyPage(value);
        if (page === undefined) bad = true;
        else pages.push([id, page]);
        left -= 1;
        if (left > 0) return;
        if (bad) finish(err(Status.InvalidMessage));
        else finish(ok(pages));
      };
      tx.onerror = () => finish(err(Status.DatabaseError));
      for (const id of ids) {
        const req = fixed.get(id);
        req.onerror = () => {
          bad = true;
        };
        req.onsuccess = () => {
          if (req.result !== undefined) {
            take(id, req.result);
            return;
          }
          const more = over.get(id);
          more.onerror = () => {
            bad = true;
          };
          more.onsuccess = () => {
            take(id, more.result);
          };
        };
      }
    });
  }

  // write puts each page in the fixed or overflow store and drops the tail.
  write(
    count: number,
    pages: ReadonlyArray<readonly [number, Uint8Array]>,
  ): Promise<Status> {
    if (!Number.isInteger(count) || count < 0) {
      return Promise.resolve(Status.DatabaseError);
    }
    for (const [id, page] of pages) {
      if (
        !Number.isInteger(id) || id < 0 || id >= count || page.byteLength < 1
      ) {
        return Promise.resolve(Status.DatabaseError);
      }
      if (id === 0 && page.byteLength !== pageBytes) {
        return Promise.resolve(Status.DatabaseError);
      }
    }
    let tx: IDBTransaction;
    try {
      tx = this.db.transaction([pageStore, overflowStore], "readwrite");
    } catch {
      return Promise.resolve(Status.DatabaseError);
    }
    const name = this.db.name || "ents";
    const total = pages.length;
    return new Promise((resolve) => {
      let done = false;
      const finish = (st: Status) => {
        if (done) return;
        done = true;
        resolve(st);
      };
      const fixed = tx.objectStore(pageStore);
      const over = tx.objectStore(overflowStore);
      let failed = false;
      let wrote = 0;
      const tPut = performance.now();

      // Log puts as IndexedDB accepts them. committed is the durable commit.
      const step = () => {
        wrote += 1;
        logPages(name, wrote, total, false);
      };
      const fail = () => {
        failed = true;
      };
      tx.oncomplete = () => {
        const putMillis = Math.round(performance.now() - tPut);
        if (failed) console.info(`pages ${name}: failed ${putMillis}ms`);
        else logPages(name, total, total, true, putMillis);
        finish(failed ? Status.DatabaseError : Status.Success);
      };
      tx.onerror = () => {
        console.info(`pages ${name}: failed`);
        finish(Status.DatabaseError);
      };
      logPages(name, 0, total, false);
      for (const [id, page] of pages) {
        const copy = new Uint8Array(page.byteLength);
        copy.set(page);
        // A page that is not pageBytes is an overflow record.
        const long = copy.byteLength !== pageBytes;
        const dest = long ? over : fixed;
        const other = long ? fixed : over;
        const req = dest.put(copy, id);
        req.onsuccess = step;
        req.onerror = fail;
        other.delete(id).onerror = fail;
      }

      // Drop ids past the new length. A sealed page 0 does not tell it.
      dropTail(fixed, count, fail);
      dropTail(over, count, fail);
    });
  }
}

// dropTail deletes every stored page id at or past count.
function dropTail(
  store: IDBObjectStore,
  count: number,
  fail: () => void,
): void {
  // A bare count is the lower bound for the test store. Browsers use a range.
  const query = typeof IDBKeyRange === "undefined"
    ? count
    : IDBKeyRange.lowerBound(count);
  const req = store.openCursor(query);
  req.onerror = () => fail();
  req.onsuccess = () => {
    const cur = req.result;
    if (cur === null) return;
    const key = cur.key;
    if (typeof key === "number" && key >= count) {
      store.delete(key).onerror = () => fail();
    }
    cur.continue();
  };
}

// logPages records one page-file write. committed means the transaction finished.
// millis is how long the queued puts waited to land.
function logPages(
  name: string,
  done: number,
  total: number,
  committed: boolean,
  millis?: number,
): void {
  if (total < 1) return;
  if (committed) {
    const took = millis === undefined ? "" : ` ${millis}ms`;
    console.info(`pages ${name}: committed ${done}/${total}${took}`);
    return;
  }
  if (done > 1 && done < total && done % pageLogEvery !== 0) return;
  console.info(`pages ${name}: write ${done}/${total}`);
}

// upgradePages creates the page stores. A long page lives in the overflow store.
function upgradePages(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(pageStore)) {
    db.createObjectStore(pageStore);
  }
  if (!db.objectStoreNames.contains(overflowStore)) {
    db.createObjectStore(overflowStore);
  }
  if (db.objectStoreNames.contains(logStore)) db.deleteObjectStore(logStore);
}

// listOf copies an array so its elements are not an untyped request result.
function listOf(got: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (let i = 0; i < got.length; i++) out.push(got[i]);
  return out;
}

// fixedRows pairs keys with pageBytes values. A longer value is left out.
function fixedRows(
  keys: readonly unknown[],
  vals: readonly unknown[],
): ValStat<Array<readonly [number, Uint8Array]>> {
  if (keys.length !== vals.length) return err(Status.InvalidMessage);
  const rows: Array<readonly [number, Uint8Array]> = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (typeof key !== "number" || !Number.isInteger(key) || key < 0) {
      return err(Status.InvalidMessage);
    }
    const value = vals[i];
    const len = storedLen(value);
    if (len === undefined) return err(Status.InvalidMessage);
    if (len !== pageBytes) continue;
    const page = copyPage(value);
    if (page === undefined) return err(Status.InvalidMessage);
    rows.push([key, page]);
  }
  return ok(rows);
}

// packPages joins pages in order. No pages is an empty file.
function packPages(pages: Uint8Array[]): Uint8Array | undefined {
  if (pages.length === 0) return undefined;
  const buf = new Uint8Array(pages.length * pageBytes);
  for (let i = 0; i < pages.length; i++) buf.set(pages[i], i * pageBytes);
  return buf;
}

// storedLen is the byte length of one stored page. Anything else is undefined.
function storedLen(value: unknown): number | undefined {
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
    return value.byteLength;
  }
  return undefined;
}

// copyPage copies one stored page. IndexedDB may reuse the value buffer.
function copyPage(value: unknown): Uint8Array | undefined {
  let bytes: Uint8Array | undefined;
  if (value instanceof Uint8Array && value.byteLength >= 1) {
    bytes = value;
  } else if (value instanceof ArrayBuffer && value.byteLength >= 1) {
    bytes = new Uint8Array(value);
  }
  if (bytes === undefined) return undefined;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}
