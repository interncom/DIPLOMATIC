// Pager caches fixed-size pages of one file.

import { Status } from "../consts.ts";
import { putU32, readU32 } from "./bytes.ts";
import { PageSeal } from "./pageseal.ts";
import { err, ok, ValStat } from "../valstat.ts";

// pageBytes is the size of one pager page.
export const pageBytes = 4096;

// pageMagic marks a pager file. The bytes are "pagr".
export const pageMagic = 0x72676170;

// pageHead is the pager header: magic and page count. The rest of page 0 is meta.
export const pageHead = 8;

// PageIO reads and writes the file behind a pager. off is a byte offset.
export interface PageIO {
  // read returns len bytes at off. A missing file is NotFound.
  read(off: number, len: number): ValStat<Uint8Array>;

  // write stores bytes at off.
  write(off: number, bytes: Uint8Array): Status;

  // sync pushes written pages to storage.
  sync(): Status;

  // close releases the file.
  close(): void;
}

// Pager is a cache of plaintext pages. Page 0 holds the header and caller meta.
// Bytes in PageIO have passed through PageSeal. The cache has not.
export class Pager {
  #io: PageIO;
  #seal: PageSeal;
  #pages: (Uint8Array | undefined)[] = [];
  #dirty = new Set<number>();
  #count = 0;

  // constructor takes a plaintext page 0. open is the public entry.
  private constructor(
    io: PageIO,
    seal: PageSeal,
    count: number,
    head: Uint8Array,
  ) {
    this.#io = io;
    this.#seal = seal;
    this.#count = count;
    this.#pages[0] = head;
  }

  // open reads a pager file, or starts an empty one when the file is missing.
  // seal is the at-rest boundary. The caller chooses it.
  static open(io: PageIO, seal: PageSeal): ValStat<Pager> {
    const [buf, st] = io.read(0, pageBytes);
    if (st === Status.NotFound) {
      const head = new Uint8Array(pageBytes);
      putU32(head, 0, pageMagic);
      putU32(head, 4, 1);
      const pager = new Pager(io, seal, 1, head);
      pager.#dirty.add(0);
      return ok(pager);
    }
    if (st !== Status.Success || buf === undefined) return err(st);
    const [head, ost] = seal.open(0, buf);
    if (ost !== Status.Success || head === undefined) return err(ost);
    if (head.byteLength !== pageBytes) return err(Status.InvalidMessage);
    if (readU32(head, 0) !== pageMagic) return err(Status.InvalidMessage);
    const count = readU32(head, 4);
    if (count < 1) return err(Status.InvalidMessage);
    return ok(new Pager(io, seal, count, head));
  }

  // count is how many pages the file holds, including page 0.
  get count(): number {
    return this.#count;
  }

  // meta is the caller region of page 0. Edit it, then dirty(0).
  meta(): Uint8Array | undefined {
    const head = this.#pages[0];
    if (head === undefined) return undefined;
    return head.subarray(pageHead);
  }

  // page returns the cached bytes of id. A bad id is OutOfBounds.
  page(id: number): ValStat<Uint8Array> {
    if (!Number.isInteger(id) || id < 0 || id >= this.#count) {
      return err(Status.OutOfBounds);
    }
    const hit = this.#pages[id];
    if (hit !== undefined) return ok(hit);
    const [buf, st] = this.#io.read(id * pageBytes, pageBytes);
    if (st !== Status.Success) return err(st);
    if (buf === undefined) return err(Status.InvalidMessage);
    const [plain, ost] = this.#seal.open(id, buf);
    if (ost !== Status.Success || plain === undefined) return err(ost);
    if (plain.byteLength !== pageBytes) return err(Status.InvalidMessage);
    this.#pages[id] = plain;
    return ok(plain);
  }

  // plain unseals an at-rest page. The cache is not changed.
  plain(id: number, stored: Uint8Array): ValStat<Uint8Array> {
    return this.#seal.open(id, stored);
  }

  // alloc appends a zero page and returns its id.
  alloc(): number {
    const id = this.#count;
    this.#count++;
    const buf = new Uint8Array(pageBytes);
    this.#pages[id] = buf;
    this.#dirty.add(id);
    const head = this.#pages[0];
    if (head !== undefined) {
      putU32(head, 4, this.#count);
      this.#dirty.add(0);
    }
    return id;
  }

  // dirty marks id so flush writes it.
  dirty(id: number): void {
    if (!Number.isInteger(id) || id < 0 || id >= this.#count) return;
    this.#dirty.add(id);
  }

  // place installs an at-rest peer page. It does not mark the page dirty.
  // Page 0 updates the page count and drops cached pages past that count.
  place(id: number, page: Uint8Array): Status {
    if (!Number.isInteger(id) || id < 0) return Status.InvalidMessage;
    const [copy, st] = this.#seal.open(id, page);
    if (st !== Status.Success || copy === undefined) return st;
    if (id === 0) {
      if (readU32(copy, 0) !== pageMagic) return Status.InvalidMessage;
      const n = readU32(copy, 4);
      if (n < 1) return Status.InvalidMessage;
      this.#count = n;
      this.#pages.length = n;
    } else if (id >= this.#count) {
      return Status.OutOfBounds;
    }
    this.#pages[id] = copy;
    this.#dirty.delete(id);
    return Status.Success;
  }

  // flush writes dirty pages and syncs. Ids stay dirty until sync succeeds.
  flush(): Status {
    const ids: number[] = [];
    for (const id of this.#dirty) ids.push(id);
    for (const id of ids) {
      const buf = this.#pages[id];
      if (buf === undefined) return Status.DatabaseError;
      const [sealed, sst] = this.#seal.seal(id, buf);
      if (sst !== Status.Success || sealed === undefined) return sst;
      const st = this.#io.write(id * pageBytes, sealed);
      if (st !== Status.Success) return st;
    }
    const st = this.#io.sync();
    if (st !== Status.Success) return st;
    for (const id of ids) this.#dirty.delete(id);
    return Status.Success;
  }

  // close releases the file. flush first to keep dirty pages.
  close(): void {
    this.#io.close();
  }
}

// openDb opens io with seal and builds a database. A failed build closes the pager.
export function openDb<T>(
  io: PageIO,
  seal: PageSeal,
  build: (pager: Pager) => ValStat<T>,
): ValStat<T> {
  const [pager, pst] = Pager.open(io, seal);
  if (pst !== Status.Success || pager === undefined) return err(pst);
  const [db, st] = build(pager);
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
