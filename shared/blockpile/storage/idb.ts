// IndexedDB files for a pile, one record per path.
//
// A body block stays its own row. Packing paths into one file is for a
// filesystem store.

import { Status } from "../../consts.ts";
import { err, ok, type StatusNOK, ValStat } from "../../valstat.ts";
import { IPileStorage } from "./block.ts";

// fileStore is the only object store. The key is the path.
const fileStore = "files";

// idbPileVersion is the schema version. One store, out-of-line path keys.
const idbPileVersion = 1;

// blobMinLen is 64KiB, where Chromium wraps a value. Shorter stays inline.
const blobMinLen = 64 * 1024;

type Put = {
  path: string;
  body: Uint8Array | Blob;
  done: (vs: ValStat<void>) => void;
};

type Get = {
  path: string;
  done: (vs: ValStat<Uint8Array>) => void;
};

// FileIO is one transaction, either puts or gets, in call order.
type FileIO = { put: Put[] } | { get: Get[] };

// pack copies bytes so a later edit does not change the file.
function pack(bytes: Uint8Array): Uint8Array | Blob {
  // A short file stays inline.
  if (bytes.byteLength < blobMinLen) return bytes.slice();

  // A long file is a Blob. IndexedDB stores that outside the row.
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return new Blob([copy]);
}

// readValue returns the bytes from a get. A missing record is NotFound.
function readValue(value: unknown): Promise<ValStat<Uint8Array>> {
  if (value === undefined) return Promise.resolve(err(Status.NotFound));
  if (value instanceof Uint8Array) return Promise.resolve(ok(value));
  if (value instanceof ArrayBuffer) {
    return Promise.resolve(ok(new Uint8Array(value)));
  }
  if (value instanceof Blob) {
    return value.arrayBuffer().then(
      (buf) => ok(new Uint8Array(buf)),
      () => err(Status.StorageError),
    );
  }
  return Promise.resolve(err(Status.DatabaseError));
}

// txStatus resolves when tx commits or aborts.
function txStatus(tx: IDBTransaction, closed: () => boolean): Promise<Status> {
  return new Promise((resolve) => {
    tx.oncomplete = () => resolve(Status.Success);
    tx.onabort = () => {
      resolve(closed() ? Status.DatabaseClosed : Status.StorageError);
    };
    // Abort resolves the promise. This marks the error handled.
    tx.onerror = () => {
      resolve(closed() ? Status.DatabaseClosed : Status.StorageError);
    };
  });
}

// IDBPileStorage stores pile files in IndexedDB, keyed by path.
export class IDBPileStorage implements IPileStorage {
  #q: FileIO[] = [];
  #chain: Promise<void> = Promise.resolve();
  #scheduled = false;
  #closed = false;

  constructor(private db: IDBDatabase) {
    db.onversionchange = () => this.close();
    db.onclose = () => this.close();
  }

  // write stores bytes at path. A run of writes shares one transaction.
  write(path: string, bytes: Uint8Array): Promise<ValStat<void>> {
    if (this.#closed) return Promise.resolve(err(Status.DatabaseClosed));
    const body = pack(bytes);
    return new Promise((resolve) => {
      this.#enqueue({ put: [{ path, body, done: resolve }] });
    });
  }

  // read returns the bytes at path. A missing path is NotFound.
  read(path: string): Promise<ValStat<Uint8Array>> {
    if (this.#closed) return Promise.resolve(err(Status.DatabaseClosed));
    return new Promise((resolve) => {
      this.#enqueue({ get: [{ path, done: resolve }] });
    });
  }

  // writeMany stores every file in one transaction. An empty list is Success.
  writeMany(
    files: readonly [string, Uint8Array][],
  ): Promise<ValStat<void>> {
    if (files.length === 0) return Promise.resolve(ok(undefined));
    if (this.#closed) return Promise.resolve(err(Status.DatabaseClosed));
    return new Promise((resolve) => {
      let left = files.length;
      let failed: StatusNOK | undefined;
      const puts: Put[] = [];
      for (const [path, bytes] of files) {
        puts.push({
          path,
          body: pack(bytes),
          done: (vs) => {
            if (vs[1] !== Status.Success && failed === undefined) {
              failed = vs[1];
            }
            left--;
            if (left > 0) return;
            resolve(failed === undefined ? ok(undefined) : err(failed));
          },
        });
      }
      this.#enqueue({ put: puts });
    });
  }

  // readMany reads every path in one transaction. Each slot is that path.
  readMany(paths: readonly string[]): Promise<ValStat<Uint8Array>[]> {
    if (paths.length === 0) return Promise.resolve([]);
    if (this.#closed) {
      const closed = err<Uint8Array>(Status.DatabaseClosed);
      return Promise.resolve(paths.map(() => closed));
    }
    return new Promise((resolve) => {
      const out: ValStat<Uint8Array>[] = [];
      let left = paths.length;
      const gets: Get[] = paths.map((path, i) => ({
        path,
        done: (vs) => {
          out[i] = vs;
          left--;
          if (left > 0) return;
          const ready: ValStat<Uint8Array>[] = [];
          for (let n = 0; n < paths.length; n++) {
            const vs = out[n];
            ready.push(vs === undefined ? err(Status.DatabaseError) : vs);
          }
          resolve(ready);
        },
      }));
      this.#enqueue({ get: gets });
    });
  }

  // close drops the connection. Later reads and writes are DatabaseClosed.
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.db.close();

    // Fail batches that have not started. The open one aborts with the db.
    const left = this.#q;
    this.#q = [];
    for (const batch of left) this.#fail(batch, Status.DatabaseClosed);
  }

  // enqueue adds io to the trailing batch of the same kind, else a new one.
  #enqueue(io: FileIO): void {
    const last = this.#q[this.#q.length - 1];
    if (last !== undefined && "put" in last && "put" in io) {
      last.put.push(...io.put);
      return;
    }
    if (last !== undefined && "get" in last && "get" in io) {
      last.get.push(...io.get);
      return;
    }
    this.#q.push(io);
    this.#kick();
  }

  // kick schedules a drain when one is not already scheduled.
  #kick(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    const run = () => this.#drain();
    this.#chain = this.#chain.then(run, run);
  }

  // drain runs the next batch. A batch behind it runs when this one finishes.
  async #drain(): Promise<void> {
    this.#scheduled = false;
    const batch = this.#q.shift();
    if (batch === undefined) return;
    try {
      if ("put" in batch) await this.#runPuts(batch.put);
      else await this.#runGets(batch.get);
    } finally {
      if (this.#q.length > 0) this.#kick();
    }
  }

  // fail resolves every job in batch with st.
  #fail(batch: FileIO, st: Exclude<Status, Status.Success>): void {
    if ("put" in batch) {
      const vs = err<void>(st);
      for (const put of batch.put) put.done(vs);
      return;
    }
    const vs = err<Uint8Array>(st);
    for (const get of batch.get) get.done(vs);
  }

  // runPuts writes puts in one transaction and resolves each put.
  async #runPuts(puts: Put[]): Promise<void> {
    let st: Status;
    try {
      st = await this.#putTx(puts);
    } catch {
      st = Status.StorageError;
    }
    if (this.#closed && st !== Status.Success) st = Status.DatabaseClosed;
    if (st === Status.Success) {
      const vs = ok(undefined);
      for (const put of puts) put.done(vs);
      return;
    }
    const vs = err<void>(st);
    for (const put of puts) put.done(vs);
  }

  // putTx commits puts. relaxed returns before the bytes must reach disk.
  #putTx(puts: Put[]): Promise<Status> {
    if (this.#closed) return Promise.resolve(Status.DatabaseClosed);

    // The msg archive can replay a commit that a crash drops.
    let tx: IDBTransaction;
    try {
      tx = this.db.transaction(fileStore, "readwrite", {
        durability: "relaxed",
      });
    } catch {
      return Promise.resolve(
        this.#closed ? Status.DatabaseClosed : Status.StorageError,
      );
    }
    try {
      const store = tx.objectStore(fileStore);
      for (const put of puts) {
        const req = store.put(put.body, put.path);
        req.onerror = () => {
          // The transaction aborts and rolls this batch back.
        };
      }
    } catch {
      try {
        tx.abort();
      } catch {
        // The transaction is already finished.
      }
      return Promise.resolve(Status.StorageError);
    }
    return txStatus(tx, () => this.#closed);
  }

  // runGets reads gets in one transaction and resolves each get.
  async #runGets(gets: Get[]): Promise<void> {
    if (this.#closed) {
      const vs = err<Uint8Array>(Status.DatabaseClosed);
      for (const get of gets) get.done(vs);
      return;
    }
    let tx: IDBTransaction;
    try {
      tx = this.db.transaction(fileStore, "readonly");
    } catch {
      const vs = err<Uint8Array>(
        this.#closed ? Status.DatabaseClosed : Status.StorageError,
      );
      for (const get of gets) get.done(vs);
      return;
    }
    const store = tx.objectStore(fileStore);
    await Promise.all(gets.map((get) => this.#oneGet(store, get)));
  }

  // oneGet resolves get from one request. A missing path is NotFound.
  #oneGet(store: IDBObjectStore, get: Get): Promise<void> {
    return new Promise((resolve) => {
      let req: IDBRequest;
      try {
        req = store.get(get.path);
      } catch {
        get.done(err(
          this.#closed ? Status.DatabaseClosed : Status.StorageError,
        ));
        resolve();
        return;
      }
      req.onsuccess = () => {
        const value: unknown = req.result;
        void readValue(value).then((vs) => {
          get.done(vs);
          resolve();
        });
      };
      req.onerror = () => {
        get.done(err(Status.StorageError));
        resolve();
      };
    });
  }
}

// openIDBPile opens name and returns a file store keyed by path.
export function openIDBPile(name: string): Promise<ValStat<IDBPileStorage>> {
  if (name.length === 0) return Promise.resolve(err(Status.InvalidParam));
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(err(Status.StorageError));
  }
  return new Promise((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(name, idbPileVersion);
    } catch {
      resolve(err(Status.StorageError));
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      const tx = req.transaction;
      try {
        if (!db.objectStoreNames.contains(fileStore)) {
          db.createObjectStore(fileStore);
        }
      } catch {
        if (tx !== null) tx.abort();
      }
    };
    req.onsuccess = () => resolve(ok(new IDBPileStorage(req.result)));
    req.onerror = () => resolve(err(Status.StorageError));
    req.onblocked = () => {
      // A blocked open waits until the other connection closes.
    };
  });
}

// deleteIDBPile deletes the database name. A missing database is Success.
export function deleteIDBPile(name: string): Promise<Status> {
  if (name.length === 0) return Promise.resolve(Status.InvalidParam);
  if (typeof indexedDB === "undefined") {
    return Promise.resolve(Status.StorageError);
  }
  return new Promise((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.deleteDatabase(name);
    } catch {
      resolve(Status.StorageError);
      return;
    }
    req.onsuccess = () => resolve(Status.Success);
    req.onerror = () => resolve(Status.StorageError);
    req.onblocked = () => {
      // A blocked delete waits until the other connection closes.
    };
  });
}
