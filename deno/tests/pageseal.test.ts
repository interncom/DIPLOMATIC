// A stand-in seal proves every at-rest page passes through PageSeal.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { putU32, readU32 } from "../../shared/blockpile/btree/bytes.ts";
import { PageSeal } from "../../shared/blockpile/btree/pageseal.ts";
import {
  pageBytes,
  type PageIO,
  pageMagic,
  Pager,
} from "../../shared/blockpile/btree/pager.ts";
import { Status } from "../../shared/consts.ts";
import { err, ok, type ValStat } from "../../shared/valstat.ts";

class MemIO implements PageIO {
  buf = new Uint8Array(0);

  async read(off: number, len: number): Promise<ValStat<Uint8Array>> {
    if (this.buf.byteLength === 0 && off === 0) return err(Status.NotFound);
    if (off < 0 || len < 0 || off + len > this.buf.byteLength) {
      return err(Status.StorageError);
    }
    return ok(this.buf.slice(off, off + len));
  }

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

  sync(): Status {
    return Status.Success;
  }

  close(): void {}
}

// XorSeal flips each byte with the page id. Opening it again restores the page.
class XorSeal extends PageSeal {
  // seal masks plain. The cache buffer is not the stored buffer.
  override seal(id: number, plain: Uint8Array): ValStat<Uint8Array> {
    return mask(id, plain);
  }

  // open undoes seal.
  override open(id: number, stored: Uint8Array): ValStat<Uint8Array> {
    return mask(id, stored);
  }
}

// mask xors each byte with the page id.
function mask(id: number, src: Uint8Array): ValStat<Uint8Array> {
  if (src.byteLength !== pageBytes) return err(Status.InvalidMessage);
  const out = new Uint8Array(pageBytes);
  const m = (id + 1) & 0xff;
  for (let i = 0; i < pageBytes; i++) out[i] = (src[i] ?? 0) ^ m;
  return ok(out);
}

Deno.test("flush stores sealed pages and open restores them", async () => {
  const io = new MemIO();
  const seal = new XorSeal();
  const [pager, st] = await Pager.open(io, seal);
  if (st !== Status.Success) throw new Error("pager");
  const id = pager.alloc();
  const [page, pst] = await pager.page(id);
  if (pst !== Status.Success) throw new Error("page");
  page[0] = 7;
  pager.dirty(id);
  assertEquals(await pager.flush(), Status.Success);
  assertEquals(io.buf[id * pageBytes], 7 ^ ((id + 1) & 0xff));
  assertEquals(page[0], 7);
  pager.close();

  const [bare, bst] = await Pager.open(io, new PageSeal());
  assertEquals(bst, Status.InvalidMessage);
  bare?.close();

  const [again, ast] = await Pager.open(io, seal);
  if (ast !== Status.Success) throw new Error("open");
  const [got, gst] = await again.page(id);
  assertEquals(gst, Status.Success);
  assertEquals(got?.[0], 7);
  const [head, hst] = await again.page(0);
  assertEquals(hst, Status.Success);
  assertEquals(head === undefined ? 0 : readU32(head, 0), pageMagic);
  again.close();
});

Deno.test("place unseals an at-rest page into the cache", async () => {
  const io = new MemIO();
  const seal = new XorSeal();
  const [pager, st] = await Pager.open(io, seal);
  if (st !== Status.Success) throw new Error("pager");
  assertEquals(await pager.flush(), Status.Success);
  const stored = io.buf.slice(0, pageBytes);
  const [peer, pst] = await Pager.open(new MemIO(), seal);
  if (pst !== Status.Success) throw new Error("peer");
  assertEquals(await peer.place(0, stored), Status.Success);
  const [head, hst] = await peer.page(0);
  assertEquals(hst, Status.Success);
  assertEquals(head === undefined ? 0 : readU32(head, 0), pageMagic);
  peer.close();
  pager.close();
});

// ViewIO reads are views of one image, as BufIO and GrowIO do.
class ViewIO implements PageIO {
  buf = new Uint8Array(0);

  async read(off: number, len: number): Promise<ValStat<Uint8Array>> {
    if (this.buf.byteLength === 0 && off === 0) return err(Status.NotFound);
    if (off < 0 || len < 0 || off + len > this.buf.byteLength) {
      return err(Status.StorageError);
    }
    return ok(this.buf.subarray(off, off + len));
  }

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

  sync(): Status {
    return Status.Success;
  }

  close(): void {}
}

Deno.test("plaintext seal returns the same buffer", async () => {
  const seal = new PageSeal();
  const buf = new Uint8Array(pageBytes);
  buf[0] = 9;
  const [sealed, sst] = seal.seal(3, buf);
  assertEquals(sst, Status.Success);
  assertEquals(sealed === buf, true);
  const [opened, ost] = await seal.open(3, buf);
  assertEquals(ost, Status.Success);
  assertEquals(opened === buf, true);
});

Deno.test("place does not keep the caller's buffer", async () => {
  const [pager, st] = await Pager.open(new MemIO(), new PageSeal());
  if (st !== Status.Success || pager === undefined) throw new Error("pager");
  const stored = new Uint8Array(pageBytes);
  putU32(stored, 0, pageMagic);
  putU32(stored, 4, 1);
  stored[8] = 3;
  assertEquals(await pager.place(0, stored), Status.Success);
  stored[8] = 9;
  const [head, hst] = await pager.page(0);
  assertEquals(hst, Status.Success);
  assertEquals(head === undefined ? 0 : head[8], 3);
  pager.close();
});

Deno.test("a view read is the cache slot after flush", async () => {
  const io = new ViewIO();
  const [pager, st] = await Pager.open(io, new PageSeal());
  if (st !== Status.Success || pager === undefined) throw new Error("pager");
  const id = pager.alloc();
  const [page, pst] = await pager.page(id);
  if (pst !== Status.Success || page === undefined) throw new Error("page");
  page[0] = 11;
  pager.dirty(id);
  assertEquals(await pager.flush(), Status.Success);
  const [got, gst] = await pager.page(id);
  assertEquals(gst, Status.Success);
  assertEquals(got === undefined ? null : got.buffer, io.buf.buffer);
  assertEquals(got === undefined ? 0 : got[0], 11);
  pager.close();

  const [again, ast] = await Pager.open(io, new PageSeal());
  if (ast !== Status.Success || again === undefined) throw new Error("open");
  const [back, bst] = await again.page(id);
  assertEquals(bst, Status.Success);
  assertEquals(back === undefined ? 0 : back[0], 11);
  assertEquals(back === undefined ? null : back.buffer, io.buf.buffer);
  again.close();
});
