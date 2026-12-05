// A TreeDB pager image kept in one IndexedDB object store.

import { readU32 } from "../../shared/blockpile/bytes";
import {
  pageBytes,
  pageHead,
  type PageIO,
  pageMagic,
} from "../../shared/blockpile/pager";
import { PageSeal } from "../../shared/blockpile/pageseal";
import { Status } from "../../shared/consts";
import { err, ok, type ValStat } from "../../shared/valstat";

// Dirty is one commit: the new page count, the count before it, and the pages.
export type Dirty = {
  count: number;
  before: number;
  pages: ReadonlyArray<readonly [number, Uint8Array]>;
};

// SlotView is what a transaction compares against page 0.
export type SlotView = {
  gen: number;
  genOff: number;
  live: boolean;
  stale: boolean;
};

// SlotHit says whether the cached image still matches the stored file.
export type SlotHit = {
  hit: boolean;
  buf: Uint8Array | undefined;
};

// Held is a slot a transaction can reopen and commit.
export type Held = {
  readonly name: string;
  stale: boolean;
  view(): SlotView;
  reopen(buf: Uint8Array | undefined): Status;
  commit(): ValStat<Dirty>;
};

type Changed<T> = {
  value: T;
  writes: readonly (Dirty | undefined)[];
};

// Tree is one open pager. flush writes its meta and its dirty pages.
type Tree = {
  flush(): Status;
  close(): void;
  gen(): number;
};

// fileGen reads the commit count on a sealed page 0. A bad page is undefined.
export function fileGen(
  seal: PageSeal,
  page: Uint8Array,
  genOff: number,
): number | undefined {
  const [plain, st] = seal.open(0, page);
  if (st !== Status.Success || plain === undefined) return undefined;
  const at = pageHead + genOff;
  if (at + 4 > plain.byteLength) return undefined;
  if (readU32(plain, 0) !== pageMagic) return undefined;
  return readU32(plain, at);
}

// GrowIO is the pager file image. Capacity doubles. end is the file size.
export class GrowIO implements PageIO {
  buf: Uint8Array;
  #end = 0;
  #dirty = new Set<number>();

  constructor(src: Uint8Array | undefined) {
    if (src === undefined || src.byteLength === 0) {
      this.buf = new Uint8Array(0);
      return;
    }
    this.buf = new Uint8Array(src.byteLength);
    this.buf.set(src);
    this.#end = src.byteLength;
  }

  // end is the stored file size, in bytes.
  get end(): number {
    return this.#end;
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
    if (this.#end === 0 && off === 0) return err(Status.NotFound);
    if (off < 0 || len < 0 || off + len > this.#end) {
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
      let cap = this.buf.byteLength === 0 ? pageBytes : this.buf.byteLength;
      while (cap < end) cap *= 2;
      const next = new Uint8Array(cap);
      next.set(this.buf.subarray(0, this.#end));
      this.buf = next;
    }
    this.buf.set(bytes, off);
    if (end > this.#end) this.#end = end;
    this.#dirty.add(off / pageBytes);
    return Status.Success;
  }

  // sync keeps the buffer. IndexedDB is written by the transaction.
  sync(): Status {
    return Status.Success;
  }

  // close drops nothing. The buffer stays until the slot reopens.
  close(): void {}
}

// Slot is one pager and the object store it is written to.
export class Slot<T extends Tree> {
  io = new GrowIO(undefined);
  tree: T | undefined;
  stale = false;

  // constructor names the store and the openers. create runs on an empty file.
  constructor(
    readonly name: string,
    readonly genOff: number,
    private create: (io: PageIO, seal: PageSeal) => ValStat<T>,
    private open: (io: PageIO, seal: PageSeal) => ValStat<T>,
    private seal: PageSeal,
  ) {}

  // view is the cache the next transaction checks against page 0.
  view(): SlotView {
    return {
      gen: this.tree?.gen() ?? 0,
      genOff: this.genOff,
      live: this.tree !== undefined,
      stale: this.stale,
    };
  }

  // reopen replaces the image with buf. An empty buf allocates a new file.
  reopen(buf: Uint8Array | undefined): Status {
    this.tree?.close();
    this.tree = undefined;
    this.io = new GrowIO(buf);
    const empty = buf === undefined || buf.byteLength === 0;
    const [tree, st] = empty
      ? this.create(this.io, this.seal)
      : this.open(this.io, this.seal);
    if (st !== Status.Success || tree === undefined) {
      this.stale = true;
      return st === Status.Success ? Status.DatabaseError : st;
    }
    this.tree = tree;
    this.stale = false;
    return Status.Success;
  }

  // commit flushes the pager and returns the pages to write.
  commit(): ValStat<Dirty> {
    if (this.tree === undefined) return err(Status.DatabaseError);
    const before = this.io.end / pageBytes;
    const st = this.tree.flush();
    if (st !== Status.Success) return err(st);
    const count = this.io.end / pageBytes;
    if (!Number.isInteger(count) || !Number.isInteger(before)) {
      return err(Status.DatabaseError);
    }
    return ok({ count, before, pages: this.io.takeDirty() });
  }

  // close releases the pager.
  close(): void {
    this.tree?.close();
    this.tree = undefined;
  }
}

// txn reopens any slot whose page 0 moved, runs body, and commits when write is set.
export function txn<T>(
  db: IDBDatabase,
  slots: readonly Held[],
  mode: IDBTransactionMode,
  seal: PageSeal,
  write: boolean,
  body: () => ValStat<T>,
): Promise<ValStat<T>> {
  const names: string[] = [];
  const views: SlotView[] = [];
  for (const slot of slots) {
    names.push(slot.name);
    views.push(slot.view());
  }
  return runSlots<T>(db, names, mode, views, seal, (hits) => {
    // A miss reloads that file before body sees it.
    for (let i = 0; i < slots.length; i++) {
      const hit = hits[i];
      const slot = slots[i];
      if (hit === undefined || slot === undefined) {
        return err(Status.DatabaseError);
      }
      if (hit.hit) continue;
      const rst = slot.reopen(hit.buf);
      if (rst !== Status.Success) return err(rst);
    }
    const [value, st] = body();
    if (st !== Status.Success) {
      if (write) {
        for (const slot of slots) slot.stale = true;
      }
      return err(st);
    }
    if (!write) return ok({ value, writes: slots.map(() => undefined) });

    // Flush each pager and write those pages in this transaction.
    const writes: (Dirty | undefined)[] = [];
    for (const slot of slots) {
      const [dirty, dst] = slot.commit();
      if (dst !== Status.Success) {
        for (const item of slots) item.stale = true;
        return err(dst);
      }
      if (dirty === undefined) {
        for (const item of slots) item.stale = true;
        return err(Status.DatabaseError);
      }
      writes.push(dirty);
    }
    return ok({ value, writes });
  });
}

// runSlots runs change inside one transaction on names.
// A matching page 0 skips the scan. change returns the pages to write.
export function runSlots<T>(
  db: IDBDatabase,
  names: readonly string[],
  mode: IDBTransactionMode,
  views: readonly SlotView[],
  seal: PageSeal,
  change: (hits: readonly SlotHit[]) => ValStat<Changed<T>>,
): Promise<ValStat<T>> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (res: ValStat<T>) => {
      if (done) return;
      done = true;
      resolve(res);
    };
    let tx: IDBTransaction;
    try {
      tx = db.transaction(names.slice(), mode);
    } catch {
      finish(err(Status.DatabaseError));
      return;
    }
    tx.onerror = () => finish(err(Status.DatabaseError));
    tx.onabort = () => finish(err(Status.DatabaseError));
    tx.oncomplete = () => finish(err(Status.DatabaseError));
    const stores: IDBObjectStore[] = [];
    try {
      for (const name of names) stores.push(tx.objectStore(name));
    } catch {
      finish(err(Status.DatabaseError));
      return;
    }

    // Page 0 decides whether the cached image is still the stored file.
    const page0s: (Uint8Array | undefined)[] = new Array(names.length);
    const missing: boolean[] = new Array(names.length);
    let left = names.length;
    const after0 = () => {
      left -= 1;
      if (left > 0 || done) return;
      const hits: SlotHit[] = new Array(names.length);
      const need: number[] = [];
      for (let i = 0; i < names.length; i++) {
        const view = views[i];
        if (view === undefined) {
          finish(err(Status.DatabaseError));
          return;
        }
        if (missing[i] === true) {
          const hit = view.live && !view.stale && view.gen === 0;
          hits[i] = { hit, buf: undefined };
          continue;
        }
        const page = page0s[i];
        if (page === undefined) {
          finish(err(Status.InvalidMessage));
          return;
        }
        const stored = fileGen(seal, page, view.genOff);
        if (stored === undefined) {
          finish(err(Status.InvalidMessage));
          return;
        }
        const hit = view.live && !view.stale && stored === view.gen;
        hits[i] = { hit, buf: undefined };
        if (!hit) need.push(i);
      }
      if (need.length === 0) {
        apply(tx, stores, hits, change, finish);
        return;
      }
      loadMisses(stores, need, hits, (st) => {
        if (done) return;
        if (st !== Status.Success) {
          finish(err(st));
          return;
        }
        apply(tx, stores, hits, change, finish);
      });
    };
    for (let i = 0; i < stores.length; i++) {
      const store = stores[i];
      if (store === undefined) {
        finish(err(Status.DatabaseError));
        return;
      }
      const req = store.get(0);
      const idx = i;
      req.onerror = () => finish(err(Status.DatabaseError));
      req.onsuccess = () => {
        if (done) return;
        const got = readPage0(req.result);
        if (got === undefined) {
          finish(err(Status.InvalidMessage));
          return;
        }
        missing[idx] = got.missing;
        page0s[idx] = got.page;
        after0();
      };
    }
  });
}

// apply runs change and writes the pages it returns. The transaction commits them.
function apply<T>(
  tx: IDBTransaction,
  stores: readonly IDBObjectStore[],
  hits: readonly SlotHit[],
  change: (hits: readonly SlotHit[]) => ValStat<Changed<T>>,
  finish: (res: ValStat<T>) => void,
): void {
  const [out, st] = change(hits);
  if (st !== Status.Success) {
    finish(err(st));
    return;
  }
  if (out === undefined) {
    finish(err(Status.DatabaseError));
    return;
  }
  if (out.writes.length !== stores.length) {
    finish(err(Status.DatabaseError));
    return;
  }
  for (let i = 0; i < stores.length; i++) {
    const write = out.writes[i];
    const store = stores[i];
    if (write === undefined || store === undefined) continue;
    for (const [id, page] of write.pages) {
      if (
        !Number.isInteger(id) || id < 0 || id >= write.count ||
        page.byteLength !== pageBytes
      ) {
        finish(err(Status.DatabaseError));
        return;
      }
      const copy = new Uint8Array(pageBytes);
      copy.set(page);
      const req = store.put(copy, id);
      req.onerror = () => finish(err(Status.DatabaseError));
    }
    for (let id = write.count; id < write.before; id++) {
      const req = store.delete(id);
      req.onerror = () => finish(err(Status.DatabaseError));
    }
  }
  tx.oncomplete = () => finish(ok(out.value));
}

// loadMisses reads each missed store into hits. An empty store stays undefined.
function loadMisses(
  stores: readonly IDBObjectStore[],
  need: readonly number[],
  hits: SlotHit[],
  done: (st: Status) => void,
): void {
  let left = need.length;
  let failed = Status.Success;
  const arrive = (st: Status) => {
    if (st !== Status.Success && failed === Status.Success) failed = st;
    left -= 1;
    if (left > 0) return;
    done(failed);
  };
  for (const i of need) {
    const store = stores[i];
    const hit = hits[i];
    if (store === undefined || hit === undefined) {
      arrive(Status.DatabaseError);
      continue;
    }
    loadStore(store, (buf, st) => {
      if (st === Status.Success) hit.buf = buf;
      arrive(st);
    });
  }
}

// loadStore reads every page in order. No pages is an empty file.
function loadStore(
  store: IDBObjectStore,
  done: (buf: Uint8Array | undefined, st: Status) => void,
): void {
  const pages: Uint8Array[] = [];
  const req = store.openCursor();
  req.onerror = () => done(undefined, Status.DatabaseError);
  req.onsuccess = () => {
    const cur = req.result;
    if (cur === null) {
      done(packPages(pages), Status.Success);
      return;
    }
    const page = pageOf(cur.key, cur.value, pages.length);
    if (page === undefined) {
      done(undefined, Status.InvalidMessage);
      return;
    }
    pages.push(page);
    cur.continue();
  };
}

// packPages joins pages in order. No pages is an empty file.
function packPages(pages: Uint8Array[]): Uint8Array | undefined {
  if (pages.length === 0) return undefined;
  const buf = new Uint8Array(pages.length * pageBytes);
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    if (page === undefined) continue;
    buf.set(page, i * pageBytes);
  }
  return buf;
}

// readPage0 accepts a missing page or one full page. Anything else is absent.
function readPage0(
  value: unknown,
): { missing: boolean; page?: Uint8Array } | undefined {
  if (value === undefined) return { missing: true };
  const page = copyPage(value);
  if (page === undefined) return undefined;
  return { missing: false, page };
}

// pageOf accepts the next page id and one full page. Anything else is absent.
function pageOf(
  key: IDBValidKey,
  value: unknown,
  next: number,
): Uint8Array | undefined {
  if (key !== next) return undefined;
  return copyPage(value);
}

// copyPage copies one full page. IndexedDB may reuse the value buffer.
function copyPage(value: unknown): Uint8Array | undefined {
  let bytes: Uint8Array | undefined;
  if (value instanceof Uint8Array && value.byteLength === pageBytes) {
    bytes = value;
  } else if (value instanceof ArrayBuffer && value.byteLength === pageBytes) {
    bytes = new Uint8Array(value);
  }
  if (bytes === undefined) return undefined;
  const copy = new Uint8Array(pageBytes);
  copy.set(bytes);
  return copy;
}
