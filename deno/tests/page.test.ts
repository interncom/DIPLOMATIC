// Bag secretbox page seals hide pager pages and reject a flipped byte.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { bytesEqual } from "../../shared/binary.ts";
import { Btree } from "../../shared/blockpile/btree/btree.ts";
import { Ents } from "../../shared/blockpile/dbs/ents.ts";
import { makeEID } from "../../shared/codecs/eid.ts";
import { readU32 } from "../../shared/blockpile/btree/bytes.ts";
import {
  type PageSeal,
  plainSeal,
} from "../../shared/blockpile/btree/pageseal.ts";
import {
  pageBytes,
  type PageIO,
  pageMagic,
  Pager,
} from "../../shared/blockpile/btree/pager.ts";
import { spillPut, spillTake } from "../../shared/blockpile/btree/spill.ts";
import { Status } from "../../shared/consts.ts";
import { Enclave } from "../../shared/crypto/enclave.ts";
import { pagePlain } from "../../shared/crypto/page.ts";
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

// fileSeal is the pager seal pageSeal returns for one file.
async function fileSeal(fill: number, file = "p"): Promise<PageSeal> {
  const [e, st] = Enclave.fromBytes(new Uint8Array(32).fill(fill));
  if (st !== Status.Success || e === undefined) throw new Error("enclave");
  const [seal, sst] = await e.pageSeal(file);
  if (sst !== Status.Success || seal === undefined) throw new Error("seal");
  return seal;
}

// hasRun reports whether run occurs in buf.
function hasRun(buf: Uint8Array, run: Uint8Array): boolean {
  const n = run.byteLength;
  for (let i = 0; i + n <= buf.byteLength; i++) {
    let same = true;
    for (let j = 0; j < n; j++) {
      if (buf[i + j] !== run[j]) {
        same = false;
        break;
      }
    }
    if (same) return true;
  }
  return false;
}

Deno.test("page seal round-trips and does not store pager magic", async () => {
  const seal = await fileSeal(1);
  assertEquals(seal.plainBytes, pagePlain);
  const plain = new Uint8Array(pagePlain).fill(7);
  const [a, ast] = seal.seal(1, plain);
  const [b, bst] = seal.seal(1, plain);
  if (ast !== Status.Success || a === undefined) throw new Error("a");
  if (bst !== Status.Success || b === undefined) throw new Error("b");
  assertEquals(a.byteLength, pageBytes);
  assertEquals(plain[0], 7);
  assertEquals(a === plain, false);
  assertEquals(bytesEqual(a, b), false);
  const [opened, ost] = seal.open(1, b);
  if (ost !== Status.Success || opened === undefined) throw new Error("open");
  assertEquals(opened.byteLength, pagePlain);
  assertEquals(bytesEqual(opened, plain), true);
  const flipped = b.slice();
  const at = flipped[40] ?? 0;
  flipped[40] = at ^ 1;
  const [, tst] = seal.open(1, flipped);
  assertEquals(tst, Status.DecryptionError);
  const [, wst] = seal.seal(0, new Uint8Array(0));
  assertEquals(wst, Status.InvalidMessage);

  const io = new MemIO();
  const [pager, pst] = await Pager.open(io, seal);
  if (pst !== Status.Success || pager === undefined) throw new Error("pager");
  const id = pager.alloc();
  const [page, gst] = await pager.page(id);
  if (gst !== Status.Success || page === undefined) throw new Error("page");
  assertEquals(page.byteLength, pagePlain);
  const mark = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  page.set(mark, 32);
  pager.dirty(id);
  assertEquals(await pager.flush(), Status.Success);
  assertEquals(io.buf.byteLength, pager.count * pageBytes);
  assertEquals(readU32(io.buf, 0) === pageMagic, false);
  assertEquals(hasRun(io.buf, mark), false);
  assertEquals(page[32], 1);
  pager.close();

  const [bare, qst] = await Pager.open(io, plainSeal);
  assertEquals(qst, Status.InvalidMessage);
  bare?.close();

  const [again, rst] = await Pager.open(io, seal);
  if (rst !== Status.Success || again === undefined) throw new Error("again");
  const [got, hst] = await again.page(id);
  if (hst !== Status.Success || got === undefined) throw new Error("got");
  assertEquals(got[32], 1);
  assertEquals(got[43], 12);
  const [head, nst] = await again.page(0);
  if (nst !== Status.Success || head === undefined) throw new Error("head");
  assertEquals(readU32(head, 0), pageMagic);
  assertEquals(head.byteLength, pagePlain);
  again.close();

  io.buf[40] ^= 1;
  const [bad, xst] = await Pager.open(io, seal);
  assertEquals(xst, Status.DecryptionError);
  bad?.close();
});

Deno.test("page seal round-trips a page longer than pageBytes", async () => {
  const seal = await fileSeal(2);
  const plain = new Uint8Array(20_000);
  plain[0] = 9;
  plain[19_999] = 4;
  const [sealed, st] = seal.seal(3, plain);
  if (st !== Status.Success || sealed === undefined) throw new Error("seal");
  assertEquals(sealed.byteLength, plain.byteLength + (pageBytes - pagePlain));
  assertEquals(plain[0], 9);
  const [opened, ost] = seal.open(3, sealed);
  if (ost !== Status.Success || opened === undefined) throw new Error("open");
  assertEquals(bytesEqual(opened, plain), true);
  const flipped = sealed.slice();
  const at = flipped[80] ?? 0;
  flipped[80] = at ^ 1;
  const [, tst] = seal.open(3, flipped);
  assertEquals(tst, Status.DecryptionError);
});

Deno.test("sealed ents round-trip a record longer than one page", async () => {
  const seal = await fileSeal(6, "ents");
  const io = new MemIO();
  const [db, dst] = await Ents.create(io, seal);
  if (dst !== Status.Success || db === undefined) throw new Error("tree");
  const [eid, est] = makeEID({ id: Uint8Array.of(4), ts: new Date(0) });
  const [other, ost] = makeEID({ id: Uint8Array.of(5), ts: new Date(0) });
  if (est !== Status.Success || ost !== Status.Success) throw new Error("eid");
  const body = new Uint8Array(20_000);
  body[0] = 6;
  body[19_999] = 2;
  assertEquals(
    await db.put({ eid, crd: 1, upd: 1, ctr: 1, typ: "blob", body }),
    Status.Success,
  );
  assertEquals(await db.flush(), Status.Success);
  db.close();

  const [re, rst] = await Ents.open(io, seal);
  if (rst !== Status.Success || re === undefined) throw new Error("open");
  const [got, gst] = await re.get(eid);
  if (gst !== Status.Success || got === undefined) throw new Error("get");
  assertEquals(bytesEqual(got.body, body), true);
  const small = Uint8Array.of(1);
  assertEquals(
    await re.put({ eid, crd: 1, upd: 2, ctr: 2, typ: "blob", body: small }),
    Status.Success,
  );
  const again = new Uint8Array(12_000);
  again[10] = 8;
  assertEquals(
    await re.put({
      eid: other,
      crd: 1,
      upd: 1,
      ctr: 1,
      typ: "blob",
      body: again,
    }),
    Status.Success,
  );
  assertEquals(await re.flush(), Status.Success);
  re.close();

  const [back, bst] = await Ents.open(io, seal);
  if (bst !== Status.Success || back === undefined) throw new Error("back");
  const [kept, kst] = await back.get(eid);
  if (kst !== Status.Success || kept === undefined) throw new Error("kept");
  assertEquals(bytesEqual(kept.body, small), true);
  const [second, sst] = await back.get(other);
  if (sst !== Status.Success || second === undefined) throw new Error("second");
  assertEquals(bytesEqual(second.body, again), true);
  back.close();
});

Deno.test("page seal does not expose the key", async () => {
  const seal = await fileSeal(9);
  assertEquals("key" in seal, false);
  for (const name of Object.getOwnPropertyNames(seal)) {
    const desc = Object.getOwnPropertyDescriptor(seal, name);
    if (desc === undefined) throw new Error(name);
    assertEquals(desc.value instanceof Uint8Array, false);
  }
  const plain = new Uint8Array(pagePlain).fill(3);
  const [sealed, st] = seal.seal(1, plain);
  if (st !== Status.Success || sealed === undefined) throw new Error("seal");
  const [opened, ost] = seal.open(1, sealed);
  if (ost !== Status.Success || opened === undefined) throw new Error("open");
  assertEquals(bytesEqual(opened, plain), true);
});

Deno.test("sealed btree and spill round-trip on the short page", async () => {
  const seal = await fileSeal(4);
  const io = new MemIO();
  const [pager, pst] = await Pager.open(io, seal);
  if (pst !== Status.Success || pager === undefined) throw new Error("pager");
  const [tree, tst] = await Btree.create(pager);
  if (tst !== Status.Success || tree === undefined) throw new Error("tree");
  const key = new Uint8Array([1, 2, 3, 4]);
  const val = new Uint8Array([9, 8, 7]);
  assertEquals(await tree.put(key, val), Status.Success);
  const raw = new Uint8Array(pagePlain);
  raw[0] = 3;
  raw[raw.byteLength - 1] = 4;
  const [cell, cst] = await spillPut(pager, raw, key.byteLength);
  if (cst !== Status.Success || cell === undefined) throw new Error("spill");
  const [back, bst] = await spillTake(pager, cell);
  if (bst !== Status.Success || back === undefined) throw new Error("take");
  assertEquals(bytesEqual(back, raw), true);
  assertEquals(await pager.flush(), Status.Success);
  assertEquals(io.buf.byteLength % pageBytes, 0);
  assertEquals(readU32(io.buf, 0) === pageMagic, false);
  const root = tree.root;
  pager.close();

  const [again, rst] = await Pager.open(io, seal);
  if (rst !== Status.Success || again === undefined) throw new Error("again");
  const [got, gst] = await Btree.open(again, root).get(key);
  assertEquals(gst, Status.Success);
  assertEquals(got, val);
  again.close();
});

Deno.test("enclave pageSeal rejects a bad file name", async () => {
  const [e, st] = Enclave.fromBytes(new Uint8Array(32).fill(3));
  if (st !== Status.Success || e === undefined) throw new Error("enclave");
  const [, empty] = await e.pageSeal("");
  assertEquals(empty, Status.InvalidParam);
  const [, big] = await e.pageSeal("a".repeat(65));
  assertEquals(big, Status.InvalidParam);
  const [seal, okst] = await e.pageSeal("a".repeat(64));
  assertEquals(okst, Status.Success);
  if (seal === undefined) throw new Error("seal");
  assertEquals(seal.plainBytes, pagePlain);
  const [other, ost] = await e.pageSeal("ents");
  if (ost !== Status.Success || other === undefined) throw new Error("other");
  const plain = new Uint8Array(pagePlain).fill(5);
  const [a, ast] = seal.seal(0, plain);
  const [b, bst] = other.seal(0, plain);
  if (ast !== Status.Success || a === undefined) throw new Error("a");
  if (bst !== Status.Success || b === undefined) throw new Error("b");
  assertEquals(bytesEqual(a, b), false);
  const [, wrong] = other.open(0, a);
  assertEquals(wrong, Status.DecryptionError);
});
