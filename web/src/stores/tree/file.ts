// A pager image kept in one IndexedDB object store.

import { readU32 } from "../../shared/blockpile/btree/bytes";
import {
  pageBytes,
  pageHead,
  type PageIO,
  pageMagic,
} from "../../shared/blockpile/btree/pager";
import type { PageSeal } from "../../shared/blockpile/btree/pageseal";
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
  // paged means the slot loads one page at a time.
  paged?: boolean;
};

// SlotHit says whether the cached image still matches the stored file.
export type SlotHit = {
  hit: boolean;
  buf: Uint8Array | undefined;
};

// Held is a slot a transaction can reopen and commit.
export type Held = {
  readonly name: string;
  readonly seal: PageSeal;
  stale: boolean;
  view(): SlotView;
  reopen(buf: Uint8Array | undefined): Promise<Status>;
  commit(): Promise<ValStat<Dirty>>;
  // arm lets a paged slot read missing pages from this store.
  arm?(store: IDBObjectStore): void;
  // disarm drops that reader when the transaction ends.
  disarm?(): void;
  // keep drops every page but 0 after the commit is copied out.
  keep?(): void;
  // takeReads returns page reads since arm and clears the count.
  takeReads?(): { n: number; millis: number };
};

type Changed<T> = {
  value: T;
  writes: readonly (Dirty | undefined)[];
};

// Tree is one open pager. flush writes its meta and its dirty pages.
type Tree = {
  flush(): Promise<Status>;
  close(): void;
  gen(): number;
};

// Paged is a tree whose pages are loaded one at a time.
type Paged = Tree & {
  keep(): void;
};

// fileGen returns the commit count on page 0. A bad page returns that status.
export function fileGen(
  seal: PageSeal,
  page: Uint8Array,
  genOff: number,
): ValStat<number> {
  const [plain, st] = seal.open(0, page);
  if (st !== Status.Success) return err(st);
  const at = pageHead + genOff;
  if (at + 4 > plain.byteLength) return err(Status.InvalidMessage);
  if (readU32(plain, 0) !== pageMagic) return err(Status.InvalidMessage);
  return ok(readU32(plain, at));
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

  // read returns a view at off. An empty file is NotFound.
  async read(off: number, len: number): Promise<ValStat<Uint8Array>> {
    if (this.#end === 0 && off === 0) return err(Status.NotFound);
    if (off < 0 || len < 0 || off + len > this.#end) {
      return err(Status.StorageError);
    }
    return ok(this.buf.subarray(off, off + len));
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
    private create: (io: PageIO, seal: PageSeal) => Promise<ValStat<T>>,
    private open: (io: PageIO, seal: PageSeal) => Promise<ValStat<T>>,
    readonly seal: PageSeal,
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
  async reopen(buf: Uint8Array | undefined): Promise<Status> {
    this.tree?.close();
    this.tree = undefined;
    this.io = new GrowIO(buf);
    const empty = buf === undefined || buf.byteLength === 0;
    const [tree, st] =
      await (empty
        ? this.create(this.io, this.seal)
        : this.open(this.io, this.seal));
    if (st !== Status.Success) {
      this.stale = true;
      return st;
    }
    this.tree = tree;
    this.stale = false;
    return Status.Success;
  }

  // commit flushes the pager and returns the pages to write.
  async commit(): Promise<ValStat<Dirty>> {
    if (this.tree === undefined) return err(Status.DatabaseError);
    const before = this.io.end / pageBytes;
    const tSeal = performance.now();
    const st = await this.tree.flush();
    if (st !== Status.Success) return err(st);
    const count = this.io.end / pageBytes;
    if (!Number.isInteger(count) || !Number.isInteger(before)) {
      return err(Status.DatabaseError);
    }
    const pages = this.io.takeDirty();
    logSeal(this.name, pages.length, tSeal);
    return ok({ count, before, pages });
  }

  // close releases the pager.
  close(): void {
    this.tree?.close();
    this.tree = undefined;
  }
}

// MapIO keeps one buffer per page. A missing page is read through the loader.
// Page 0 of a file that was never opened is NotFound.
export class MapIO implements PageIO {
  #pages = new Map<number, Uint8Array>();
  #dirty = new Set<number>();
  #count = 0;
  #known = false;
  #load: ((id: number) => Promise<ValStat<Uint8Array>>) | undefined;

  constructor(private seal: PageSeal) {}

  // plainCount reads page count on a sealed page 0. A bad page is undefined.
  #plainCount(page: Uint8Array): number | undefined {
    const [plain, st] = this.seal.open(0, page);
    if (st !== Status.Success) return undefined;
    if (plain.byteLength < pageHead) return undefined;
    if (readU32(plain, 0) !== pageMagic) return undefined;
    const n = readU32(plain, 4);
    if (n < 1) return undefined;
    return n;
  }

  // num is how many pages the file holds, including page 0.
  num(): number {
    return this.#count;
  }

  // resident is how many of those pages are loaded.
  resident(): number {
    return this.#pages.size;
  }

  // arm reads a missing page from the open transaction.
  arm(load: (id: number) => Promise<ValStat<Uint8Array>>): void {
    this.#load = load;
  }

  // disarm drops that reader. The loaded pages stay.
  disarm(): void {
    this.#load = undefined;
  }

  // loader is the reader armed for this transaction.
  loader(): ((id: number) => Promise<ValStat<Uint8Array>>) | undefined {
    return this.#load;
  }

  // read returns the loaded page at off. A missing page is read first.
  async read(off: number, len: number): Promise<ValStat<Uint8Array>> {
    if (off % pageBytes !== 0 || len !== pageBytes) {
      return err(Status.StorageError);
    }
    const id = off / pageBytes;
    const hit = this.#pages.get(id);
    if (hit !== undefined) return ok(hit);
    if (id === 0 && !this.#known) return err(Status.NotFound);
    const load = this.#load;
    if (load === undefined) return err(Status.StorageError);
    const [page, st] = await load(id);
    if (st !== Status.Success) return err(st);
    const ist = this.install(id, page);
    if (ist !== Status.Success) return err(ist);
    const got = this.#pages.get(id);
    if (got === undefined) return err(Status.DatabaseError);
    return ok(got);
  }

  // write keeps bytes as page id. A cipher's buffer is the stored page.
  write(off: number, bytes: Uint8Array): Status {
    if (off % pageBytes !== 0 || bytes.byteLength !== pageBytes) {
      return Status.StorageError;
    }
    const id = off / pageBytes;
    this.#pages.set(id, bytes);
    if (id === 0) this.#known = true;
    if (id >= this.#count) this.#count = id + 1;
    this.#dirty.add(id);
    return Status.Success;
  }

  // install copies one page in. IndexedDB may reuse the buffer it handed us.
  install(id: number, page: Uint8Array): Status {
    if (!Number.isInteger(id) || id < 0 || page.byteLength !== pageBytes) {
      return Status.InvalidMessage;
    }
    const copy = new Uint8Array(pageBytes);
    copy.set(page);
    if (id === 0) {
      const n = this.#plainCount(copy);
      if (n === undefined) return Status.InvalidMessage;
      this.#pages.set(0, copy);
      this.#known = true;
      this.#count = n;
      return Status.Success;
    }
    if (id >= this.#count) return Status.OutOfBounds;
    this.#pages.set(id, copy);
    return Status.Success;
  }

  // release drops a clean page that is not page 0.
  release(id: number): void {
    if (!Number.isInteger(id) || id <= 0 || this.#dirty.has(id)) return;
    this.#pages.delete(id);
  }

  // takeDirty copies the dirty pages and clears the set.
  takeDirty(): Array<readonly [number, Uint8Array]> {
    const out: Array<readonly [number, Uint8Array]> = [];
    for (const id of this.#dirty) {
      const page = this.#pages.get(id);
      if (page === undefined) continue;
      out.push([id, page.slice()]);
    }
    this.#dirty.clear();
    return out;
  }

  // keep drops every page but 0. The copies from takeDirty stay with the caller.
  keep(): void {
    const head = this.#pages.get(0);
    this.#pages.clear();
    this.#dirty.clear();
    if (head !== undefined) this.#pages.set(0, head);
  }

  // sync keeps the buffers. IndexedDB is written by the transaction.
  sync(): Status {
    return Status.Success;
  }

  // close drops nothing. The loaded pages stay.
  close(): void {}
}

// PageSlot is one pager whose pages are loaded when a walk reads them.
export class PageSlot<T extends Paged> {
  io: MapIO;
  tree: T | undefined;
  stale = false;
  // readN counts page fetches since arm. readMillis is their time.
  #readN = 0;
  #readMillis = 0;

  // constructor names the store and the openers. create runs on an empty file.
  constructor(
    readonly name: string,
    readonly genOff: number,
    private create: (io: PageIO, seal: PageSeal) => Promise<ValStat<T>>,
    private open: (io: PageIO, seal: PageSeal) => Promise<ValStat<T>>,
    readonly seal: PageSeal,
  ) {
    this.io = new MapIO(seal);
  }

  // view is the cache the next transaction checks against page 0.
  view(): SlotView {
    return {
      gen: this.tree?.gen() ?? 0,
      genOff: this.genOff,
      live: this.tree !== undefined,
      stale: this.stale,
      paged: true,
    };
  }

  // arm reads missing pages from store while this transaction is open.
  arm(store: IDBObjectStore): void {
    this.#readN = 0;
    this.#readMillis = 0;
    this.io.arm((id) =>
      readIDBPage(store, id, (millis) => {
        this.#readN += 1;
        this.#readMillis += millis;
      })
    );
  }

  // takeReads returns page reads since arm and clears the count.
  takeReads(): { n: number; millis: number } {
    const n = this.#readN;
    const millis = Math.round(this.#readMillis);
    this.#readN = 0;
    this.#readMillis = 0;
    return { n, millis };
  }

  // disarm drops that reader. Loaded pages stay until keep.
  disarm(): void {
    this.io.disarm();
  }

  // reopen replaces the page map and keeps its reader. buf is page 0 or empty.
  async reopen(buf: Uint8Array | undefined): Promise<Status> {
    this.tree?.close();
    this.tree = undefined;
    const load = this.io.loader();
    this.io = new MapIO(this.seal);
    if (load !== undefined) this.io.arm(load);
    let opened: Promise<ValStat<T>>;
    if (buf === undefined || buf.byteLength === 0) {
      opened = this.create(this.io, this.seal);
    } else if (buf.byteLength !== pageBytes) {
      this.stale = true;
      return Status.InvalidMessage;
    } else {
      const ist = this.io.install(0, buf);
      if (ist !== Status.Success) {
        this.stale = true;
        return ist;
      }
      opened = this.open(this.io, this.seal);
    }
    const [tree, st] = await opened;
    if (st !== Status.Success) {
      this.stale = true;
      return st;
    }
    this.tree = tree;
    this.stale = false;
    return Status.Success;
  }

  // keep drops every page but 0.
  keep(): void {
    this.tree?.keep();
  }

  // commit flushes the pager and returns the pages to write.
  async commit(): Promise<ValStat<Dirty>> {
    if (this.tree === undefined) return err(Status.DatabaseError);
    const before = this.io.num();
    const tSeal = performance.now();
    const st = await this.tree.flush();
    if (st !== Status.Success) return err(st);
    const count = this.io.num();
    if (!Number.isInteger(count) || !Number.isInteger(before)) {
      return err(Status.DatabaseError);
    }
    const pages = this.io.takeDirty();
    logSeal(this.name, pages.length, tSeal);
    this.tree.keep();
    this.io.keep();
    return ok({ count, before, pages });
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
  body: () => Promise<ValStat<T>>,
): Promise<ValStat<T>> {
  const names: string[] = [];
  const views: SlotView[] = [];
  for (const slot of slots) {
    names.push(slot.name);
    views.push(slot.view());
  }
  return runSlots<T>(
    db,
    names,
    mode,
    views,
    seal,
    async (hits) => {
      // A stale file is opened from page 0. Later pages are read as the walk asks.
      for (let i = 0; i < slots.length; i++) {
        const hit = hits[i];
        const slot = slots[i];
        if (hit === undefined || slot === undefined) {
          return err(Status.DatabaseError);
        }
        if (hit.hit) continue;
        const rst = await slot.reopen(hit.buf);
        if (rst !== Status.Success) return err(rst);
        hit.hit = true;
      }
      const tTree = performance.now();
      const [value, st] = await body();
      const treeMillis = Math.round(performance.now() - tTree);
      if (st !== Status.Success) {
        if (write) {
          for (const slot of slots) slot.stale = true;
        } else {
          for (const slot of slots) slot.keep?.();
        }
        return err(st);
      }
      if (!write) {
        for (const slot of slots) slot.keep?.();
        return ok({ value, writes: slots.map(() => undefined) });
      }

      // tree is the edit before pages are sealed. read is fetches inside it.
      const names = slots.map((slot) => slot.name).join(",");
      for (const slot of slots) {
        const reads = slot.takeReads?.();
        if (reads === undefined || reads.n < 1) continue;
        console.info(`pages ${slot.name}: read ${reads.n} ${reads.millis}ms`);
      }
      console.info(`pages ${names}: tree ${treeMillis}ms`);

      // Flush each pager. A tree that did not change writes no pages.
      const writes: (Dirty | undefined)[] = [];
      for (const slot of slots) {
        const [dirty, dst] = await slot.commit();
        if (dst !== Status.Success) {
          console.info(`pages ${names}: commit ${Status[dst]}`);
          for (const item of slots) item.stale = true;
          return err(dst);
        }
        writes.push(dirty);
      }
      return ok({ value, writes });
    },
    slots,
  );
}

// runSlots runs change inside one transaction on names.
// A matching page 0 skips the scan. change returns the pages to write.
export function runSlots<T>(
  db: IDBDatabase,
  names: readonly string[],
  mode: IDBTransactionMode,
  views: readonly SlotView[],
  seal: PageSeal,
  change: (hits: readonly SlotHit[]) => Promise<ValStat<Changed<T>>>,
  slots?: readonly Held[],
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
        const slotSeal = slots?.[i]?.seal ?? seal;
        const [stored, gst] = fileGen(slotSeal, page, view.genOff);
        if (gst !== Status.Success) {
          finish(err(gst));
          return;
        }
        const hit = view.live && !view.stale && stored === view.gen;
        // A paged slot keeps this page 0 and loads later pages on miss.
        if (view.paged === true) {
          hits[i] = { hit, buf: hit ? undefined : page };
          continue;
        }
        hits[i] = { hit, buf: undefined };
        if (!hit) need.push(i);
      }
      if (need.length === 0) {
        void apply(tx, stores, hits, change, finish, slots);
        return;
      }
      loadMisses(stores, need, hits, (st) => {
        if (done) return;
        if (st !== Status.Success) {
          finish(err(st));
          return;
        }
        void apply(tx, stores, hits, change, finish, slots);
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

const pageLogEvery = 50;

// logSeal prints the time spent sealing dirty pages.
function logSeal(name: string, pages: number, t0: number): void {
  if (pages < 1) return;
  const millis = Math.round(performance.now() - t0);
  console.info(`pages ${name}: seal ${millis}ms`);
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

// pageLabel names the pagers this commit writes.
function pageLabel(
  slots: readonly Held[] | undefined,
  writes: readonly (Dirty | undefined)[],
): string {
  const names: string[] = [];
  for (let i = 0; i < writes.length; i++) {
    const write = writes[i];
    if (write === undefined) continue;
    if (write.pages.length < 1 && write.before <= write.count) continue;
    const slot = slots?.[i];
    names.push(slot === undefined ? String(i) : slot.name);
  }
  return names.join(",") || "idb";
}

// apply runs change and writes the pages it returns.
// Missing pages are read on the same transaction while change waits.
async function apply<T>(
  tx: IDBTransaction,
  stores: readonly IDBObjectStore[],
  hits: readonly SlotHit[],
  change: (hits: readonly SlotHit[]) => Promise<ValStat<Changed<T>>>,
  finish: (res: ValStat<T>) => void,
  slots: readonly Held[] | undefined,
): Promise<void> {
  let stopped = false;
  const end = (res: ValStat<T>) => {
    if (stopped) return;
    stopped = true;
    finish(res);
  };
  if (slots !== undefined) {
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i];
      const store = stores[i];
      if (slot !== undefined && store !== undefined) slot.arm?.(store);
    }
  }
  const [out, st] = await change(hits);
  if (slots !== undefined) {
    for (const slot of slots) slot.disarm?.();
  }
  if (stopped) return;
  if (st !== Status.Success) {
    end(err(st));
    return;
  }
  if (out.writes.length !== stores.length) {
    end(err(Status.DatabaseError));
    return;
  }

  // Count puts and deletes. The write line is queued, not yet on disk.
  const label = pageLabel(slots, out.writes);
  let total = 0;
  for (const write of out.writes) {
    if (write === undefined) continue;
    const drop = write.before > write.count ? write.before - write.count : 0;
    total += write.pages.length + drop;
  }
  if (total >= 1) console.info(`pages ${label}: commit`);
  const tPut = performance.now();
  logPages(label, 0, total, false);

  // step means one accepted page. Log the first, every 50, and the last.
  let wrote = 0;
  const step = () => {
    wrote += 1;
    logPages(label, wrote, total, false);
  };

  // fail means the transaction will not commit.
  const fail = () => {
    console.info(`pages ${label}: failed`);
    end(err(Status.DatabaseError));
  };
  for (let i = 0; i < stores.length; i++) {
    const write = out.writes[i];
    const store = stores[i];
    if (write === undefined || store === undefined) continue;
    for (const [id, page] of write.pages) {
      if (
        !Number.isInteger(id) || id < 0 || id >= write.count ||
        page.byteLength !== pageBytes
      ) {
        fail();
        return;
      }
      const copy = new Uint8Array(pageBytes);
      copy.set(page);
      const req = store.put(copy, id);
      req.onsuccess = step;
      req.onerror = fail;
    }
    for (let id = write.count; id < write.before; id++) {
      const req = store.delete(id);
      req.onsuccess = step;
      req.onerror = fail;
    }
  }
  tx.oncomplete = () => {
    if (stopped) return;

    // committed means the transaction finished and the pages are on disk.
    const putMillis = Math.round(performance.now() - tPut);
    logPages(label, total, total, true, putMillis);
    end(ok(out.value));
  };
}

// readIDBPage reads one page. The get is issued before this promise waits.
// took receives the fetch time. It runs before the promise resolves.
function readIDBPage(
  store: IDBObjectStore,
  id: number,
  took?: (millis: number) => void,
): Promise<ValStat<Uint8Array>> {
  // A finished transaction throws. The walk turns that into a status.
  const tRead = performance.now();
  let req: IDBRequest;
  try {
    req = store.get(id);
  } catch {
    return Promise.resolve(err(Status.DatabaseError));
  }
  return new Promise((resolve) => {
    req.onerror = () => resolve(err(Status.DatabaseError));
    req.onsuccess = () => {
      if (took !== undefined) took(performance.now() - tRead);
      const page = copyPage(req.result);
      if (page === undefined) resolve(err(Status.InvalidMessage));
      else resolve(ok(page));
    };
  });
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
