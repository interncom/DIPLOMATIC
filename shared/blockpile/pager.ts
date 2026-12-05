// Pager caches fixed-size pages of one file.

import { Status } from "../consts.ts";
import { putU32, readU32 } from "./bytes.ts";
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

// Pager is a cache of fixed-size pages. Page 0 holds the header and caller meta.
export class Pager {
  #io: PageIO;
  #pages: (Uint8Array | undefined)[] = [];
  #dirty = new Set<number>();
  #count = 0;

  // constructor takes a loaded page 0. open is the public entry.
  private constructor(io: PageIO, count: number, head: Uint8Array) {
    this.#io = io;
    this.#count = count;
    this.#pages[0] = head;
  }

  // open reads a pager file, or starts an empty one when the file is missing.
  static open(io: PageIO): ValStat<Pager> {
    const [buf, st] = io.read(0, pageBytes);
    if (st === Status.NotFound) {
      const head = new Uint8Array(pageBytes);
      putU32(head, 0, pageMagic);
      putU32(head, 4, 1);
      const pager = new Pager(io, 1, head);
      pager.#dirty.add(0);
      return ok(pager);
    }
    if (st !== Status.Success || buf === undefined) return err(st);
    if (buf.byteLength !== pageBytes) return err(Status.InvalidMessage);
    if (readU32(buf, 0) !== pageMagic) return err(Status.InvalidMessage);
    const count = readU32(buf, 4);
    if (count < 1) return err(Status.InvalidMessage);
    return ok(new Pager(io, count, buf));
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
    if (buf === undefined || buf.byteLength !== pageBytes) {
      return err(Status.InvalidMessage);
    }
    this.#pages[id] = buf;
    return ok(buf);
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

  // place installs a peer page. It does not mark the page dirty.
  // Page 0 updates the page count and drops cached pages past that count.
  place(id: number, page: Uint8Array): Status {
    if (!Number.isInteger(id) || id < 0 || page.byteLength !== pageBytes) {
      return Status.InvalidMessage;
    }
    const copy = new Uint8Array(pageBytes);
    copy.set(page);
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
      const st = this.#io.write(id * pageBytes, buf);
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
