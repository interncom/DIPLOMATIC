// Pager and B+ tree round-trips.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { makeEID } from "../../shared/codecs/eid.ts";
import { Btree } from "../../shared/blockpile/btree.ts";
import { PageIO, Pager } from "../../shared/blockpile/pager.ts";
import { TreeDB } from "../../shared/blockpile/treedb.ts";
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
  const back: number[] = [];
  const rst = tree.rscan(prefix, Uint8Array.of(0, 0, 2), (k) => {
    back.push((k[2] ?? 0) * 256 + (k[3] ?? 0));
    return back.length < 3;
  });
  assertEquals(rst, Status.Success);
  assertEquals(back, [511, 510, 509]);
});

Deno.test("btree keeps an ordered insert packed", () => {
  const desc = new MemIO();
  const { pager, tree } = openTree(desc);
  const n = 4000;
  for (let i = n; i >= 1; i--) {
    assertEquals(tree.put(key(i), val(i)), Status.Success);
  }
  assertEquals(idsOf(tree), range(1, n));
  // A half split of this key would take about twice the pages.
  assertEquals(pager.count <= 16, true);

  const mid = new MemIO();
  const { tree: gaps } = openTree(mid);
  for (let i = 0; i < n; i += 2) {
    assertEquals(gaps.put(key(i), val(i)), Status.Success);
  }
  for (let i = 1; i < n; i += 2) {
    assertEquals(gaps.put(key(i), val(i)), Status.Success);
  }
  assertEquals(idsOf(gaps), range(0, n - 1));

  // Two prefixes, each appended in time order, stay packed after they split apart.
  const both = new MemIO();
  const { pager: wide, tree: groups } = openTree(both);
  const m = 8000;
  for (let i = 0; i < m; i++) {
    const buf = new Uint8Array(5);
    buf[0] = i % 5 === 0 ? 2 : 1;
    buf[1] = (i >>> 24) & 0xff;
    buf[2] = (i >>> 16) & 0xff;
    buf[3] = (i >>> 8) & 0xff;
    buf[4] = i & 0xff;
    assertEquals(groups.put(buf, val(i), true), Status.Success);
  }
  assertEquals(wide.count <= 40, true);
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

// range is lo through hi.
function range(lo: number, hi: number): number[] {
  const out: number[] = [];
  for (let i = lo; i <= hi; i++) out.push(i);
  return out;
}

// idsOf scans every key and returns its integer.
function idsOf(tree: Btree): number[] {
  const out: number[] = [];
  const st = tree.scan(new Uint8Array(0), (k) => {
    const b0 = k[0] ?? 0;
    const b1 = k[1] ?? 0;
    const b2 = k[2] ?? 0;
    const b3 = k[3] ?? 0;
    out.push(((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0);
    return true;
  });
  if (st !== Status.Success) throw new Error("scan");
  return out;
}

Deno.test("btree remove leaves neighbors and a bump appends", () => {
  const { tree } = openTree(new MemIO());
  for (let i = 1; i <= 40; i++) {
    assertEquals(tree.put(key(i), val(i), true), Status.Success);
  }
  assertEquals(tree.remove(key(10)), Status.Success);
  assertEquals(tree.remove(key(10)), Status.Success);
  const [gone, gst] = tree.get(key(10));
  assertEquals(gst, Status.Success);
  assertEquals(gone, undefined);
  const [stay, sst] = tree.get(key(11));
  assertEquals(sst, Status.Success);
  assertEquals(stay, val(11));
  assertEquals(tree.put(key(41), val(41), true), Status.Success);
  const ids = idsOf(tree);
  assertEquals(ids[ids.length - 1], 41);
  assertEquals(ids.includes(10), false);
});

Deno.test("treedb bump moves the ent to the end of its type", () => {
  const io = new MemIO();
  const [pager, pst] = Pager.open(io);
  if (pst !== Status.Success || pager === undefined) throw new Error("pager");
  const [db, dst] = TreeDB.create(pager);
  if (dst !== Status.Success || db === undefined) throw new Error("tree");
  for (const n of [1, 2, 3]) {
    const [eid, est] = makeEID({ id: Uint8Array.of(n), ts: new Date(0) });
    if (est !== Status.Success || eid === undefined) throw new Error("eid");
    assertEquals(
      db.put({ eid, crd: 0, upd: n, ctr: 1, typ: "note", tags: ["hot"] }),
      Status.Success,
    );
  }
  const [bumped, bst] = makeEID({ id: Uint8Array.of(2), ts: new Date(0) });
  if (bst !== Status.Success || bumped === undefined) throw new Error("eid");
  assertEquals(
    db.put({ eid: bumped, crd: 0, upd: 9, ctr: 2, typ: "note", tags: ["hot"] }),
    Status.Success,
  );
  const [byTyp, tst] = db.byType("note", 10);
  if (tst !== Status.Success || byTyp === undefined) throw new Error("typ");
  assertEquals(byTyp.map((ent) => ent.updatedAt.getTime()), [9, 3, 1]);
  const [byTag, gst] = db.byTag("hot", 10);
  if (gst !== Status.Success || byTag === undefined) throw new Error("tag");
  assertEquals(byTag.map((ent) => ent.updatedAt.getTime()), [9, 3, 1]);
  const [one, oneSt] = db.get(bumped);
  if (oneSt !== Status.Success || one === undefined) throw new Error("get");
  assertEquals(one.updatedAt.getTime(), 9);
  assertEquals(db.flush(), Status.Success);
  db.close();

  const [re, reSt] = Pager.open(io);
  if (reSt !== Status.Success || re === undefined) throw new Error("re");
  const [again, againSt] = TreeDB.open(re);
  if (againSt !== Status.Success || again === undefined) {
    throw new Error("open");
  }
  const [got, gotSt] = again.get(bumped);
  if (gotSt !== Status.Success || got === undefined) throw new Error("get");
  assertEquals(got.ctr, 2);
  again.close();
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
