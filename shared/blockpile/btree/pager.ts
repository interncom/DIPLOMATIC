// Pager caches fixed-size pages of one file.

import { Status } from "../../consts.ts";
import { putU32, readU32 } from "./bytes.ts";
import type { PageSeal } from "./pageseal.ts";
import { err, ok, ValStat } from "../../valstat.ts";

// pageBytes is the stored size of one pager page. The cache may be shorter.
export const pageBytes = 4096;

// pageMagic marks a pager file. The bytes are "pagr".
export const pageMagic = 0x72676170;

// pageHead is the pager header: magic and page count. The rest of page 0 is meta.
export const pageHead = 8;

// PageIO reads and writes the file behind a pager. off is a byte offset.
export interface PageIO {
  // read returns len bytes at off. A missing file is NotFound.
  // The promise settles before the next page is used.
  read(off: number, len: number): Promise<ValStat<Uint8Array>>;

  // write stores bytes at off.
  write(off: number, bytes: Uint8Array): Status;

  // sync pushes written pages to storage.
  sync(): Status;

  // close releases the file.
  close(): void;

  // release drops one stored page. Page 0 stays.
  release?(id: number): void;
}

// Pager is a cache of plaintext pages. Page 0 holds the header and caller meta.
// Bytes in PageIO have passed through PageSeal. The cache has not.
// The plaintext seal returns the same buffer, so a view from read is the slot.
export class Pager {
  #io: PageIO;
  #seal: PageSeal;
  // plain is the cache page length. Stored reads and writes use pageBytes.
  #plain: number;
  #pages: (Uint8Array | undefined)[] = [];
  #dirty = new Set<number>();
  #busy = new Map<number, Promise<ValStat<Uint8Array>>>();
  #count = 0;

  // freeHead is the newest free page. 0 means the chain is empty.
  #freeHead = 0;

  // freeIds is the free chain, newest last. freeHas is the same ids.
  #freeIds: number[] = [];
  #freeHas = new Set<number>();

  // freeOn means freeIds matches the chain. place of page 0 turns it off.
  #freeOn = false;

  // constructor takes a plaintext page 0. open is the public entry.
  private constructor(
    io: PageIO,
    seal: PageSeal,
    count: number,
    head: Uint8Array,
  ) {
    this.#io = io;
    this.#seal = seal;
    this.#plain = seal.plainBytes;
    this.#count = count;
    this.#pages[0] = head;
  }

  // open reads a pager file, or starts an empty one when the file is missing.
  // seal is the at-rest boundary. The caller chooses it.
  static async open(io: PageIO, seal: PageSeal): Promise<ValStat<Pager>> {
    // plain is the cache page. Stored pages are pageBytes.
    const plain = seal.plainBytes;
    if (!Number.isInteger(plain) || plain < pageHead + 4 || plain > pageBytes) {
      return err(Status.InvalidParam);
    }
    const [buf, st] = await io.read(0, pageBytes);
    if (st === Status.NotFound) {
      const head = new Uint8Array(plain);
      putU32(head, 0, pageMagic);
      putU32(head, 4, 1);
      const pager = new Pager(io, seal, 1, head);
      pager.#dirty.add(0);
      const fst = pager.catchFree();
      if (fst !== Status.Success) return err(fst);
      return ok(pager);
    }
    if (st !== Status.Success) return err(st);
    const [head, ost] = seal.open(0, buf);
    if (ost !== Status.Success) return err(ost);
    if (head.byteLength !== plain) return err(Status.InvalidMessage);
    if (readU32(head, 0) !== pageMagic) return err(Status.InvalidMessage);
    const count = readU32(head, 4);
    if (count < 1) return err(Status.InvalidMessage);
    const top = readU32(head, plain - 4);
    if (top !== 0 && top >= count) return err(Status.InvalidMessage);
    const pager = new Pager(io, seal, count, head);

    // Load the chain so catchFree can read it from the cache.
    const seen = new Set<number>();
    let id = top;
    while (id !== 0) {
      if (seen.has(id) || id <= 0 || id >= count) {
        return err(Status.InvalidMessage);
      }
      seen.add(id);
      const [page, pst] = await pager.page(id);
      if (pst !== Status.Success) return err(pst);
      if (page === undefined) return err(Status.DatabaseError);
      id = readU32(page, 0);
    }
    const fst = pager.catchFree();
    if (fst !== Status.Success) return err(fst);
    return ok(pager);
  }

  // count is how many pages the file holds, including page 0.
  get count(): number {
    return this.#count;
  }

  // plainBytes is the cache page length. A cipher is shorter than pageBytes.
  get plainBytes(): number {
    return this.#plain;
  }

  // freeAt is the freelist head at the end of page 0. 0 means the chain is empty.
  #freeAt(): number {
    return this.#plain - 4;
  }

  // meta is the caller region of page 0. Edit it, then dirty(0).
  // The last four bytes are the freelist head, not caller meta.
  meta(): Uint8Array | undefined {
    const head = this.#pages[0];
    if (head === undefined) return undefined;
    return head.subarray(pageHead, this.#freeAt());
  }

  // page returns the cached bytes of id. A hit is not a promise.
  // A page that is not loaded yet is read before the promise settles.
  page(id: number): ValStat<Uint8Array> | Promise<ValStat<Uint8Array>> {
    if (!Number.isInteger(id) || id < 0 || id >= this.#count) {
      return err(Status.OutOfBounds);
    }
    const hit = this.#pages[id];
    if (hit !== undefined) return ok(hit);
    const busy = this.#busy.get(id);
    if (busy !== undefined) return busy;
    const job = this.#load(id);
    this.#busy.set(id, job);
    return job;
  }

  // load reads id into the cache. A second caller waits on the same read.
  async #load(id: number): Promise<ValStat<Uint8Array>> {
    try {
      const [buf, st] = await this.#io.read(id * pageBytes, pageBytes);
      if (st !== Status.Success) return err(st);
      if (buf === undefined) return err(Status.InvalidMessage);
      const [plain, ost] = this.#seal.open(id, buf);
      if (ost !== Status.Success) return err(ost);
      if (plain === undefined || plain.byteLength !== this.#plain) {
        return err(Status.InvalidMessage);
      }
      this.#pages[id] = plain;
      return ok(plain);
    } finally {
      this.#busy.delete(id);
    }
  }

  // release drops a clean page that is not page 0.
  release(id: number): void {
    if (!Number.isInteger(id) || id <= 0 || id >= this.#count) return;
    if (this.#dirty.has(id)) return;
    this.#pages[id] = undefined;
    this.#io.release?.(id);
  }

  // keep drops every cached page except page 0. Dirty pages stay.
  keep(): void {
    for (let id = 1; id < this.#pages.length; id++) {
      if (this.#dirty.has(id)) continue;
      this.#pages[id] = undefined;
      this.#io.release?.(id);
    }
  }

  // plain unseals an at-rest page. The cache is not changed.
  plain(id: number, stored: Uint8Array): ValStat<Uint8Array> {
    return this.#seal.open(id, stored);
  }

  // alloc returns a free page, or appends a zero page.
  alloc(): number {
    if (this.#freeOn) {
      const id = this.#freeIds.pop();
      if (id !== undefined) {
        this.#freeHas.delete(id);
        const top = this.#freeIds[this.#freeIds.length - 1];
        this.#freeHead = top ?? 0;
        this.#writeHead();
        const page = this.#pages[id];
        if (page !== undefined) page.fill(0);
        this.#dirty.add(id);
        return id;
      }
    }
    const id = this.#count;
    this.#count++;
    const buf = new Uint8Array(this.#plain);
    this.#pages[id] = buf;
    this.#dirty.add(id);
    const head = this.#pages[0];
    if (head !== undefined) {
      putU32(head, 4, this.#count);
      this.#dirty.add(0);
    }
    return id;
  }

  // canFree reports whether free would accept id.
  canFree(id: number): boolean {
    if (!this.#freeOn) return false;
    if (!Number.isInteger(id) || id <= 0 || id >= this.#count) return false;
    if (this.#freeHas.has(id)) return false;
    return this.#pages[id] !== undefined;
  }

  // free puts id back for alloc. Page 0 stays. The page must be cached.
  free(id: number): Status {
    if (!this.#freeOn) return Status.DatabaseError;
    if (!Number.isInteger(id) || id <= 0 || id >= this.#count) {
      return Status.OutOfBounds;
    }
    if (this.#freeHas.has(id)) return Status.Success;
    const page = this.#pages[id];
    if (page === undefined) return Status.DatabaseError;
    page.fill(0);
    putU32(page, 0, this.#freeHead);
    this.#freeHead = id;
    this.#freeIds.push(id);
    this.#freeHas.add(id);
    this.#dirty.add(id);
    this.#writeHead();
    return Status.Success;
  }

  // catchFree loads the free chain from cached pages. A gap leaves reuse off.
  catchFree(): Status {
    const head = this.#pages[0];
    if (head === undefined) return Status.DatabaseError;
    const top = readU32(head, this.#freeAt());
    if (top !== 0 && top >= this.#count) return Status.InvalidMessage;
    const ids: number[] = [];
    const seen = new Set<number>();
    let id = top;
    while (id !== 0) {
      if (seen.has(id) || id <= 0 || id >= this.#count) {
        return Status.InvalidMessage;
      }
      const page = this.#pages[id];
      if (page === undefined) {
        this.#freeIds = [];
        this.#freeHas.clear();
        this.#freeHead = top;
        this.#freeOn = false;
        return Status.Success;
      }
      seen.add(id);
      ids.push(id);
      id = readU32(page, 0);
    }
    ids.reverse();
    this.#freeIds = ids;
    this.#freeHas = new Set(ids);
    this.#freeHead = top;
    this.#freeOn = true;
    return Status.Success;
  }

  // writeHead stores the freelist head in page 0.
  #writeHead(): void {
    const head = this.#pages[0];
    if (head === undefined) return;
    putU32(head, this.#freeAt(), this.#freeHead);
    this.#dirty.add(0);
  }

  // dirty marks id so flush writes it.
  dirty(id: number): void {
    if (!Number.isInteger(id) || id < 0 || id >= this.#count) return;
    this.#dirty.add(id);
  }

  // clean means no page is waiting to be written.
  clean(): boolean {
    return this.#dirty.size === 0;
  }

  // plant caches one stored page. Page 0 sets the file length.
  plant(id: number, stored: Uint8Array): Status {
    if (!Number.isInteger(id) || id < 0) return Status.InvalidMessage;
    const [plain, st] = this.#seal.open(id, stored);
    if (st !== Status.Success) return st;
    if (plain === undefined || plain.byteLength !== this.#plain) {
      return Status.InvalidMessage;
    }
    if (id === 0) {
      if (readU32(plain, 0) !== pageMagic) return Status.InvalidMessage;
      const n = readU32(plain, 4);
      if (n < 1) return Status.InvalidMessage;
      this.#count = n;
      this.#pages.length = n;
      this.#freeIds = [];
      this.#freeHas.clear();
      this.#freeOn = false;
    } else if (id >= this.#count) {
      return Status.OutOfBounds;
    }
    this.#pages[id] = plain;
    this.#dirty.delete(id);
    this.#busy.delete(id);
    return Status.Success;
  }

  // place installs an at-rest peer page. It does not mark the page dirty.
  // Page 0 updates the page count and drops cached pages past that count.
  // The caller's buffer is not kept. A view of the image is the cache slot.
  async place(id: number, page: Uint8Array): Promise<Status> {
    if (!Number.isInteger(id) || id < 0) return Status.InvalidMessage;
    const [plain, st] = this.#seal.open(id, page);
    if (st !== Status.Success) return st;
    if (plain === undefined || plain.byteLength !== this.#plain) {
      return Status.InvalidMessage;
    }
    if (id === 0) {
      if (readU32(plain, 0) !== pageMagic) return Status.InvalidMessage;
      const n = readU32(plain, 4);
      if (n < 1) return Status.InvalidMessage;
      this.#count = n;
      this.#pages.length = n;
      this.#freeIds = [];
      this.#freeHas.clear();
      this.#freeOn = false;
    } else if (id >= this.#count) {
      return Status.OutOfBounds;
    }

    // A cipher's new buffer is the slot. Plaintext prefers the image view.
    const slot = await this.#adopt(id, plain, page);
    this.#pages[id] = slot;
    this.#dirty.delete(id);
    if (id !== 0 || slot.buffer.byteLength === slot.byteLength) {
      return Status.Success;
    }
    return this.#aliasImage();
  }

  // flush writes dirty pages and syncs. Ids stay dirty until sync succeeds.
  async flush(): Promise<Status> {
    const ids: number[] = [];
    for (const id of this.#dirty) ids.push(id);
    for (const id of ids) {
      const buf = this.#pages[id];
      if (buf === undefined) return Status.DatabaseError;
      const [sealed, sst] = this.#seal.seal(id, buf);
      if (sst !== Status.Success) return sst;
      if (sealed === undefined || sealed.byteLength !== pageBytes) {
        return Status.InvalidMessage;
      }
      const st = this.#io.write(id * pageBytes, sealed);
      if (st !== Status.Success) return st;
    }
    const st = this.#io.sync();
    if (st !== Status.Success) return st;
    const rst = await this.#aliasImage();
    if (rst !== Status.Success) return rst;
    for (const id of ids) this.#dirty.delete(id);
    return Status.Success;
  }

  // adopt keeps plain without retaining the caller's buffer.
  // A cipher's fresh buffer is kept. A view of the image is preferred.
  async #adopt(
    id: number,
    plain: Uint8Array,
    src: Uint8Array,
  ): Promise<Uint8Array> {
    if (plain !== src) return plain;
    const [view, st] = await this.#io.read(id * pageBytes, pageBytes);
    if (st !== Status.Success || view === undefined) {
      const owned = new Uint8Array(this.#plain);
      owned.set(plain);
      return owned;
    }
    if (view.byteLength !== pageBytes) {
      const owned = new Uint8Array(this.#plain);
      owned.set(plain);
      return owned;
    }
    if (view !== plain) view.set(plain);
    return view;
  }

  // aliasImage points cached pages at the current image after that image moves.
  // A one-page read buffer is left alone. A cipher keeps its plaintext slots.
  async #aliasImage(): Promise<Status> {
    const [base, st] = await this.#io.read(0, pageBytes);
    if (st !== Status.Success || base === undefined) return Status.Success;
    if (base.byteLength !== pageBytes) return Status.Success;
    if (base.buffer.byteLength === base.byteLength) return Status.Success;
    const [probe, ost] = this.#seal.open(0, base);
    if (ost !== Status.Success) return ost;
    if (probe !== base) return Status.Success;
    for (let id = 0; id < this.#count; id++) {
      const slot = this.#pages[id];
      if (slot === undefined || slot.buffer === base.buffer) continue;
      const [view, vst] = await this.#io.read(id * pageBytes, pageBytes);
      if (vst !== Status.Success || view === undefined) continue;
      if (view.byteLength !== pageBytes || view.buffer !== base.buffer) {
        continue;
      }
      this.#pages[id] = view;
    }
    return Status.Success;
  }

  // close releases the file. flush first to keep dirty pages.
  close(): void {
    this.#io.close();
  }
}

// openDb opens io with seal and builds a database. A failed build closes the pager.
export async function openDb<T>(
  io: PageIO,
  seal: PageSeal,
  build: (pager: Pager) => Promise<ValStat<T>>,
): Promise<ValStat<T>> {
  const [pager, pst] = await Pager.open(io, seal);
  if (pst !== Status.Success) return err(pst);
  if (pager === undefined) return err(Status.DatabaseError);
  const [db, st] = await build(pager);
  if (st !== Status.Success) {
    pager.close();
    return err(st);
  }
  if (db === undefined) {
    pager.close();
    return err(Status.DatabaseError);
  }
  return ok(db);
}
