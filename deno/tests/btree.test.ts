// Pager and B+ tree round-trips.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { Btree } from "../../shared/blockpile/btree.ts";
import { PageIO, Pager } from "../../shared/blockpile/pager.ts";
import { Status } from "../../shared/consts.ts";
import { err, ok, ValStat } from "../../shared/valstat.ts";

// MemIO keeps the pager file in a buffer.
class MemIO implements PageIO {
  buf = new Uint8Array(0);

  // read copies len bytes at off. An empty file is NotFound.
  read(off: number, len: number): ValStat<Uint8Array> {
    if (this.buf.byteLength === 0 && off === 0) return err(Status.NotFound);
    if (off < 0 || len < 0 || off + len > this.buf.byteLength) {
      return err(Status.StorageError);
    }
    return ok(this.buf.slice(off, off + len));
  }

  // write copies bytes at off, growing the buffer.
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

  // sync keeps the buffer. There is no disk.
  sync(): Status {
    return Status.Success;
  }

  // close drops nothing. The buffer stays for a reopen.
  close(): void {}
}

// key encodes n as four big-endian bytes so numeric order matches byte order.
function key(n: number): Uint8Array {
  const buf = new Uint8Array(4);
  buf[0] = (n >>> 24) & 0xff;
  buf[1] = (n >>> 16) & 0xff;
  buf[2] = (n >>> 8) & 0xff;
  buf[3] = n & 0xff;
  return buf;
}

// val encodes n as one byte repeated.
function val(n: number): Uint8Array {
  return new Uint8Array([n & 0xff, (n >>> 8) & 0xff]);
}

// openTree creates a tree on io and returns the pager that owns its pages.
function openTree(io: PageIO): { pager: Pager; tree: Btree } {
  const [pager, st] = Pager.open(io);
  if (st !== Status.Success || pager === undefined) throw new Error("pager");
  const [tree, tst] = Btree.create(pager);
  if (tst !== Status.Success || tree === undefined) throw new Error("tree");
  return { pager, tree };
}

Deno.test("btree puts, overwrites, and scans across splits", () => {
  const io = new MemIO();
  const { tree } = openTree(io);
  const n = 5000;
  for (let i = 0; i < n; i++) {
    const st = tree.put(key(i), val(i));
    assertEquals(st, Status.Success);
  }
  const again = tree.put(key(10), val(999));
  assertEquals(again, Status.Success);
  for (let i = 0; i < n; i++) {
    const [got, st] = tree.get(key(i));
    assertEquals(st, Status.Success);
    const want = i === 10 ? 999 : i;
    assertEquals(got, val(want));
  }
  const [miss, mst] = tree.get(key(n + 1));
  assertEquals(mst, Status.Success);
  assertEquals(miss, undefined);

  // 256 is the bytes 0, 0, 1, 0. The prefix covers 256 through 511.
  const prefix = Uint8Array.of(0, 0, 1);
  const seen: number[] = [];
  const sst = tree.scan(prefix, (k) => {
    seen.push((k[2] ?? 0) * 256 + (k[3] ?? 0));
    return seen.length < 3;
  });
  assertEquals(sst, Status.Success);
  assertEquals(seen, [256, 257, 258]);
});

Deno.test("btree reopens from the pager file", () => {
  const io = new MemIO();
  const { pager, tree } = openTree(io);
  for (let i = 0; i < 300; i++) {
    assertEquals(tree.put(key(300 - i), val(i)), Status.Success);
  }
  const meta = pager.meta();
  if (meta === undefined) throw new Error("meta");
  meta[0] = tree.root & 0xff;
  meta[1] = (tree.root >>> 8) & 0xff;
  meta[2] = (tree.root >>> 16) & 0xff;
  meta[3] = (tree.root >>> 24) & 0xff;
  pager.dirty(0);
  assertEquals(pager.flush(), Status.Success);
  pager.close();

  const [re, st] = Pager.open(io);
  assertEquals(st, Status.Success);
  if (st !== Status.Success || re === undefined) return;
  const root = metaOf(re);
  const again = Btree.open(re, root);
  const [got, gst] = again.get(key(300));
  assertEquals(gst, Status.Success);
  assertEquals(got, val(0));
  const [last, lst] = again.get(key(1));
  assertEquals(lst, Status.Success);
  assertEquals(last, val(299));
  re.close();
});

// metaOf reads the root page id stored in the pager meta.
function metaOf(pager: Pager): number {
  const meta = pager.meta();
  if (meta === undefined) throw new Error("meta");
  const b0 = meta[0] ?? 0;
  const b1 = meta[1] ?? 0;
  const b2 = meta[2] ?? 0;
  const b3 = meta[3] ?? 0;
  return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
}
