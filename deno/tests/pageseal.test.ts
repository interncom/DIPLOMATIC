// A stand-in seal proves every at-rest page passes through PageSeal.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { readU32 } from "../../shared/blockpile/bytes.ts";
import { PageSeal } from "../../shared/blockpile/pageseal.ts";
import {
  pageBytes,
  type PageIO,
  pageMagic,
  Pager,
} from "../../shared/blockpile/pager.ts";
import { Status } from "../../shared/consts.ts";
import { err, ok, type ValStat } from "../../shared/valstat.ts";

class MemIO implements PageIO {
  buf = new Uint8Array(0);

  read(off: number, len: number): ValStat<Uint8Array> {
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

Deno.test("flush stores sealed pages and open restores them", () => {
  const io = new MemIO();
  const seal = new XorSeal();
  const [pager, st] = Pager.open(io, seal);
  if (st !== Status.Success || pager === undefined) throw new Error("pager");
  const id = pager.alloc();
  const [page, pst] = pager.page(id);
  if (pst !== Status.Success || page === undefined) throw new Error("page");
  page[0] = 7;
  pager.dirty(id);
  assertEquals(pager.flush(), Status.Success);
  assertEquals(io.buf[id * pageBytes], 7 ^ ((id + 1) & 0xff));
  assertEquals(page[0], 7);
  pager.close();

  const [bare, bst] = Pager.open(io, new PageSeal());
  assertEquals(bst, Status.InvalidMessage);
  bare?.close();

  const [again, ast] = Pager.open(io, seal);
  if (ast !== Status.Success || again === undefined) throw new Error("open");
  const [got, gst] = again.page(id);
  assertEquals(gst, Status.Success);
  assertEquals(got?.[0], 7);
  const [head, hst] = again.page(0);
  assertEquals(hst, Status.Success);
  assertEquals(head === undefined ? 0 : readU32(head, 0), pageMagic);
  again.close();
});

Deno.test("place unseals an at-rest page into the cache", () => {
  const io = new MemIO();
  const seal = new XorSeal();
  const [pager, st] = Pager.open(io, seal);
  if (st !== Status.Success || pager === undefined) throw new Error("pager");
  assertEquals(pager.flush(), Status.Success);
  const stored = io.buf.slice(0, pageBytes);
  const [peer, pst] = Pager.open(new MemIO(), seal);
  if (pst !== Status.Success || peer === undefined) throw new Error("peer");
  assertEquals(peer.place(0, stored), Status.Success);
  const [head, hst] = peer.page(0);
  assertEquals(hst, Status.Success);
  assertEquals(head === undefined ? 0 : readU32(head, 0), pageMagic);
  peer.close();
  pager.close();
});
