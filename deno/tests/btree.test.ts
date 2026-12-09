// Pager and B+ tree round-trips, and the page invariants of the tree.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { bytesEqual } from "../../shared/binary.ts";
import { makeEID } from "../../shared/codecs/eid.ts";
import { readU16, readU32 } from "../../shared/blockpile/btree/bytes.ts";
import { Btree } from "../../shared/blockpile/btree/btree.ts";
import {
  childAt,
  cmp,
  descend,
  headBytes,
  keyAt,
  nOf,
  prevOf,
  sideOf,
  valAt,
} from "../../shared/blockpile/btree/btreenode.ts";
import {
  pageBytes,
  PageIO,
  Pager,
} from "../../shared/blockpile/btree/pager.ts";
import { plainSeal } from "../../shared/blockpile/btree/pageseal.ts";
import { Ents, metaGenOff } from "../../shared/blockpile/dbs/ents.ts";
import { Status } from "../../shared/consts.ts";
import { EntityID } from "../../shared/types.ts";
import { err, ok, ValStat } from "../../shared/valstat.ts";

// plain leaves pages unchanged. Tests pass it so the seal is a choice.
const plain = plainSeal;

// kindLeaf is the header byte of a leaf. kindBranch is a branch.
const kindLeaf = 1;
const kindBranch = 2;

// MemIO keeps the pager file in a buffer.
class MemIO implements PageIO {
  buf = new Uint8Array(0);

  // read copies len bytes at off. An empty file is NotFound.
  async read(off: number, len: number): Promise<ValStat<Uint8Array>> {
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
async function openTree(io: PageIO) {
  const [pager, st] = await Pager.open(io, plain);
  if (st !== Status.Success) throw new Error("pager");
  const [tree, tst] = await Btree.create(pager);
  if (tst !== Status.Success) throw new Error("tree");
  return { pager, tree };
}

Deno.test("btree puts, overwrites, and scans across splits", async () => {
  const io = new MemIO();
  const { tree } = await openTree(io);
  const n = 5000;
  for (let i = 0; i < n; i++) {
    const st = await tree.put(key(i), val(i));
    assertEquals(st, Status.Success);
  }
  const again = await tree.put(key(10), val(999));
  assertEquals(again, Status.Success);
  for (let i = 0; i < n; i++) {
    const [got, st] = await tree.get(key(i));
    assertEquals(st, Status.Success);
    const want = i === 10 ? 999 : i;
    assertEquals(got, val(want));
  }
  const [miss, mst] = await tree.get(key(n + 1));
  assertEquals(mst, Status.Success);
  assertEquals(miss, undefined);

  // 256 is the bytes 0, 0, 1, 0. The prefix covers 256 through 511.
  const prefix = Uint8Array.of(0, 0, 1);
  const seen: number[] = [];
  const sst = await tree.scan(prefix, (k) => {
    seen.push((k[2] ?? 0) * 256 + (k[3] ?? 0));
    return seen.length < 3;
  });
  assertEquals(sst, Status.Success);
  assertEquals(seen, [256, 257, 258]);
  const back: number[] = [];
  const rst = await tree.rscan(prefix, Uint8Array.of(0, 0, 2), (k) => {
    back.push((k[2] ?? 0) * 256 + (k[3] ?? 0));
    return back.length < 3;
  });
  assertEquals(rst, Status.Success);
  assertEquals(back, [511, 510, 509]);
});

Deno.test("btree keeps an ordered insert packed", async () => {
  const desc = new MemIO();
  const { pager, tree } = await openTree(desc);
  const n = 4000;
  for (let i = n; i >= 1; i--) {
    assertEquals(await tree.put(key(i), val(i)), Status.Success);
  }
  assertEquals(await idsOf(tree), range(1, n));
  // A half split of this key would take about twice the pages.
  assertEquals(pager.count <= 16, true);

  const mid = new MemIO();
  const { tree: gaps } = await openTree(mid);
  for (let i = 0; i < n; i += 2) {
    assertEquals(await gaps.put(key(i), val(i)), Status.Success);
  }
  for (let i = 1; i < n; i += 2) {
    assertEquals(await gaps.put(key(i), val(i)), Status.Success);
  }
  assertEquals(await idsOf(gaps), range(0, n - 1));

  // Two prefixes, each appended in time order, stay packed after they split apart.
  const both = new MemIO();
  const { pager: wide, tree: groups } = await openTree(both);
  const m = 8000;
  for (let i = 0; i < m; i++) {
    const buf = new Uint8Array(5);
    buf[0] = i % 5 === 0 ? 2 : 1;
    buf[1] = (i >>> 24) & 0xff;
    buf[2] = (i >>> 16) & 0xff;
    buf[3] = (i >>> 8) & 0xff;
    buf[4] = i & 0xff;
    assertEquals(await groups.put(buf, val(i), true), Status.Success);
  }
  assertEquals(wide.count <= 40, true);
});

Deno.test("btree reopens from the pager file", async () => {
  const io = new MemIO();
  const { pager, tree } = await openTree(io);
  for (let i = 0; i < 300; i++) {
    assertEquals(await tree.put(key(300 - i), val(i)), Status.Success);
  }
  const meta = pager.meta();
  if (meta === undefined) throw new Error("meta");
  meta[0] = tree.root & 0xff;
  meta[1] = (tree.root >>> 8) & 0xff;
  meta[2] = (tree.root >>> 16) & 0xff;
  meta[3] = (tree.root >>> 24) & 0xff;
  pager.dirty(0);
  assertEquals(await pager.flush(), Status.Success);
  pager.close();

  const [re, st] = await Pager.open(io, plain);
  assertEquals(st, Status.Success);
  if (st !== Status.Success) return;
  const root = metaOf(re);
  const again = await Btree.open(re, root);
  const [got, gst] = await again.get(key(300));
  assertEquals(gst, Status.Success);
  assertEquals(got, val(0));
  const [last, lst] = await again.get(key(1));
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
async function idsOf(tree: Btree) {
  const out: number[] = [];
  const st = await tree.scan(new Uint8Array(0), (k) => {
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

Deno.test("btree remove leaves neighbors and a bump appends", async () => {
  const { tree } = await openTree(new MemIO());
  for (let i = 1; i <= 40; i++) {
    assertEquals(await tree.put(key(i), val(i), true), Status.Success);
  }
  assertEquals(await tree.remove(key(10)), Status.Success);
  assertEquals(await tree.remove(key(10)), Status.Success);
  const [gone, gst] = await tree.get(key(10));
  assertEquals(gst, Status.Success);
  assertEquals(gone, undefined);
  const [stay, sst] = await tree.get(key(11));
  assertEquals(sst, Status.Success);
  assertEquals(stay, val(11));
  assertEquals(await tree.put(key(41), val(41), true), Status.Success);
  const ids = await idsOf(tree);
  assertEquals(ids[ids.length - 1], 41);
  assertEquals(ids.includes(10), false);
});

Deno.test("ents bump moves the ent to the end of its type", async () => {
  const io = new MemIO();
  const [db, dst] = await Ents.create(io, plain);
  if (dst !== Status.Success) throw new Error("tree");
  for (const n of [1, 2, 3]) {
    const [eid, est] = makeEID({ id: Uint8Array.of(n), ts: new Date(0) });
    if (est !== Status.Success) throw new Error("eid");
    assertEquals(
      await db.put({ eid, crd: 0, upd: n, ctr: 1, typ: "note", tags: ["hot"] }),
      Status.Success,
    );
  }
  const [bumped, bst] = makeEID({ id: Uint8Array.of(2), ts: new Date(0) });
  if (bst !== Status.Success) throw new Error("eid");
  assertEquals(
    await db.put({
      eid: bumped,
      crd: 0,
      upd: 9,
      ctr: 2,
      typ: "note",
      tags: ["hot"],
    }),
    Status.Success,
  );
  const [byTyp, tst] = await db.byType("note", 10);
  if (tst !== Status.Success) throw new Error("typ");
  assertEquals(byTyp.map((ent) => ent.updatedAt.getTime()), [9, 3, 1]);
  const [byTag, gst] = await db.byTag("hot", 10);
  if (gst !== Status.Success) throw new Error("tag");
  assertEquals(byTag.map((ent) => ent.updatedAt.getTime()), [9, 3, 1]);
  const [tagged, tagSt] = await db.ofTag("hot");
  if (tagSt !== Status.Success) throw new Error("ofTag");
  assertEquals(tagged.map((ent) => ent.updatedAt.getTime()), [1, 3, 9]);
  const [one, oneSt] = await db.get(bumped);
  if (oneSt !== Status.Success || one === undefined) throw new Error("get");
  assertEquals(one.updatedAt.getTime(), 9);
  assertEquals(await db.flush(), Status.Success);
  db.close();

  const [again, againSt] = await Ents.open(io, plain);
  if (againSt !== Status.Success) {
    throw new Error("open");
  }
  const [got, gotSt] = await again.get(bumped);
  if (gotSt !== Status.Success || got === undefined) throw new Error("get");
  assertEquals(got.ctr, 2);
  again.close();
});

Deno.test("ents reads two types at the same time", async () => {
  const [db, dst] = await Ents.create(new MemIO(), plain);
  if (dst !== Status.Success || db === undefined) throw new Error("tree");
  const n = 40;
  for (let i = 0; i < n; i++) {
    const [note, nst] = makeEID({ id: Uint8Array.of(i), ts: new Date(0) });
    const [task, tst] = makeEID({
      id: Uint8Array.of(i + n),
      ts: new Date(0),
    });
    if (nst !== Status.Success || note === undefined) throw new Error("eid");
    if (tst !== Status.Success || task === undefined) throw new Error("eid");
    assertEquals(
      await db.put({ eid: note, crd: 0, upd: i, ctr: 1, typ: "note" }),
      Status.Success,
    );
    assertEquals(
      await db.put({ eid: task, crd: 0, upd: i, ctr: 1, typ: "task" }),
      Status.Success,
    );
  }
  const [[notes, noteSt], [tasks, taskSt]] = await Promise.all([
    db.ofType("note"),
    db.ofType("task"),
  ]);
  assertEquals(noteSt, Status.Success);
  assertEquals(taskSt, Status.Success);
  assertEquals(notes?.length, n);
  assertEquals(tasks?.length, n);
  assertEquals(notes?.every((ent) => ent.type === "note"), true);
  assertEquals(tasks?.every((ent) => ent.type === "task"), true);
  db.close();
});

Deno.test("btree keeps a growing value reachable by get and scan", async () => {
  const big = new Uint8Array(3900);
  const small = new Uint8Array(40);
  const mid = new Uint8Array(200);
  const { tree } = await openTree(new MemIO());
  assertEquals(await tree.put(key(10), big), Status.Success);
  assertEquals(await tree.put(key(20), small), Status.Success);
  assertEquals(await tree.put(key(30), small), Status.Success);
  assertEquals(await tree.put(key(20), mid, true), Status.Success);
  assertEquals(await idsOf(tree), [10, 20, 30]);
  const [grown, gst] = await tree.get(key(20));
  assertEquals(gst, Status.Success);
  assertEquals(grown?.byteLength, 200);
  const [left, lst] = await tree.get(key(10));
  assertEquals(lst, Status.Success);
  assertEquals(left?.byteLength, 3900);
  const [right, rst] = await tree.get(key(30));
  assertEquals(rst, Status.Success);
  assertEquals(right?.byteLength, 40);

  // Neither neighbor can share a page with the new value.
  const { tree: both } = await openTree(new MemIO());
  assertEquals(await both.put(key(10), big), Status.Success);
  assertEquals(await both.put(key(30), big), Status.Success);
  assertEquals(await both.put(key(20), mid, true), Status.Success);
  assertEquals(await idsOf(both), [10, 20, 30]);
  const [one, ost] = await both.get(key(20));
  assertEquals(ost, Status.Success);
  assertEquals(one?.byteLength, 200);
  const [ten, tnst] = await both.get(key(10));
  assertEquals(tnst, Status.Success);
  assertEquals(ten?.byteLength, 3900);
  const [thirty, thst] = await both.get(key(30));
  assertEquals(thst, Status.Success);
  assertEquals(thirty?.byteLength, 3900);

  // Both sides of a full leaf are too large to share the page with the new value.
  const { tree: packed } = await openTree(new MemIO());
  for (let i = 0; i < 341; i++) {
    assertEquals(await packed.put(key(i), val(i), true), Status.Success);
  }
  const huge = new Uint8Array(2990);
  assertEquals(await packed.put(key(170), huge, true), Status.Success);
  assertEquals((await idsOf(packed)).length, 341);
  const [midKey, mst] = await packed.get(key(170));
  assertEquals(mst, Status.Success);
  assertEquals(midKey?.byteLength, 2990);
  const [before, bst] = await packed.get(key(169));
  assertEquals(bst, Status.Success);
  assertEquals(before, val(169));
  const [after, fst] = await packed.get(key(171));
  assertEquals(fst, Status.Success);
  assertEquals(after, val(171));
});

Deno.test("btree round-trips keys that fill a branch", async () => {
  const { tree } = await openTree(new MemIO());
  const n = 40;
  for (let i = 0; i < n; i++) {
    const k = new Uint8Array(1024);
    k[0] = i;
    assertEquals(await tree.put(k, val(i)), Status.Success);
  }
  for (let i = 0; i < n; i++) {
    const k = new Uint8Array(1024);
    k[0] = i;
    const [got, st] = await tree.get(k);
    assertEquals(st, Status.Success);
    assertEquals(got, val(i));
  }
  let seen = 0;
  const sst = await tree.scan(new Uint8Array(0), async () => {
    seen++;
    return true;
  });
  assertEquals(sst, Status.Success);
  assertEquals(seen, n);
});

Deno.test("pager flush retries a page after sync fails", async () => {
  const io = new MemIO();
  let fail = true;
  const wrapped: PageIO = {
    read(off, len) {
      return io.read(off, len);
    },
    write(off, bytes) {
      return io.write(off, bytes);
    },
    sync() {
      if (fail) return Status.StorageError;
      return io.sync();
    },
    close() {
      io.close();
    },
  };
  const [pager, st] = await Pager.open(wrapped, plain);
  if (st !== Status.Success) throw new Error("pager");
  const id = pager.alloc();
  const [page, pst] = await pager.page(id);
  if (pst !== Status.Success) throw new Error("page");
  page[0] = 7;
  pager.dirty(id);
  assertEquals(await pager.flush(), Status.StorageError);
  io.buf.fill(0);
  fail = false;
  assertEquals(await pager.flush(), Status.Success);
  pager.close();
  const [re, rst] = await Pager.open(io, plain);
  if (rst !== Status.Success) throw new Error("reopen");
  const [again, ast] = await re.page(id);
  assertEquals(ast, Status.Success);
  assertEquals(again?.[0], 7);
  re.close();
});

Deno.test("ents open rejects a header that was never flushed", async () => {
  const [db, dst] = await Ents.open(new MemIO(), plain);
  assertEquals(dst, Status.InvalidMessage);
  assertEquals(db, undefined);
});

Deno.test("ents rejects an order key before it writes the row", async () => {
  const io = new MemIO();
  const [db, dst] = await Ents.create(io, plain);
  if (dst !== Status.Success) throw new Error("tree");
  const [eid, est] = makeEID({ id: Uint8Array.of(1), ts: new Date(0) });
  if (est !== Status.Success) throw new Error("eid");
  const [other, ost] = makeEID({ id: Uint8Array.of(2), ts: new Date(0) });
  if (ost !== Status.Success) throw new Error("eid");
  assertEquals(
    await db.put({ eid, crd: 0, upd: 1, ctr: 1, typ: "note", tags: ["hot"] }),
    Status.Success,
  );
  const long = "x".repeat(256);
  assertEquals(
    await db.put({ eid, crd: 0, upd: 2, ctr: 2, typ: long, tags: ["hot"] }),
    Status.VarLimitExceeded,
  );
  const [kept, kst] = await db.get(eid);
  if (kst !== Status.Success || kept === undefined) throw new Error("get");
  assertEquals(kept.type, "note");
  const [byTyp, tst] = await db.byType("note", 10);
  if (tst !== Status.Success) throw new Error("typ");
  assertEquals(byTyp.length, 1);
  const [byTag, gst] = await db.byTag("hot", 10);
  if (gst !== Status.Success) throw new Error("tag");
  assertEquals(byTag.length, 1);

  // A rejected new eid does not take a row id.
  assertEquals(
    await db.put({ eid: other, crd: 0, upd: 1, ctr: 1, typ: long }),
    Status.VarLimitExceeded,
  );
  assertEquals(
    await db.put({ eid: other, crd: 0, upd: 3, ctr: 1, typ: "note" }),
    Status.Success,
  );
  assertEquals(await db.flush(), Status.Success);
  const [pager, pst] = await Pager.open(io, plain);
  if (pst !== Status.Success) throw new Error("pager");
  const meta = pager.meta();
  if (meta === undefined) throw new Error("meta");
  assertEquals(readU32(meta, 16), 3);
  assertEquals(readU32(meta, metaGenOff), 1);
  pager.close();
  db.close();
});

Deno.test("ents stores a record larger than one page", async () => {
  const io = new MemIO();
  const [db, dst] = await Ents.create(io, plain);
  if (dst !== Status.Success || db === undefined) throw new Error("tree");
  const [wide, est] = makeEID({ id: Uint8Array.of(1), ts: new Date(0) });
  const [mid, mst] = makeEID({ id: Uint8Array.of(2), ts: new Date(0) });
  const [other, ost] = makeEID({ id: Uint8Array.of(3), ts: new Date(0) });
  if (est !== Status.Success || mst !== Status.Success) throw new Error("eid");
  if (ost !== Status.Success) throw new Error("eid");

  // A body past the leaf, then one that still fits beside it.
  const body = new Uint8Array(20_000);
  body[0] = 7;
  body[19_999] = 9;
  const five = new Uint8Array(5_000);
  five[0] = 3;
  assertEquals(
    await db.put({ eid: wide, crd: 1, upd: 1, ctr: 1, typ: "blob", body }),
    Status.Success,
  );
  assertEquals(
    await db.put({ eid: mid, crd: 1, upd: 1, ctr: 1, typ: "blob", body: five }),
    Status.Success,
  );
  const [got, gst] = await db.get(wide);
  if (gst !== Status.Success || got === undefined) throw new Error("get");
  assertEquals(bytesEqual(got.body, body), true);
  const [also, ast] = await db.get(mid);
  if (ast !== Status.Success || also === undefined) throw new Error("mid");
  assertEquals(bytesEqual(also.body, five), true);

  // Replace with a longer record, then with one that fits in the leaf.
  const bigger = new Uint8Array(30_000);
  bigger[0] = 4;
  bigger[29_999] = 8;
  assertEquals(
    await db.put({
      eid: wide,
      crd: 1,
      upd: 2,
      ctr: 2,
      typ: "blob",
      body: bigger,
    }),
    Status.Success,
  );
  const [grown, qst] = await db.get(wide);
  if (qst !== Status.Success || grown === undefined) throw new Error("grown");
  assertEquals(bytesEqual(grown.body, bigger), true);
  const small = Uint8Array.of(1, 2, 3);
  assertEquals(
    await db.put({
      eid: wide,
      crd: 1,
      upd: 3,
      ctr: 3,
      typ: "blob",
      body: small,
    }),
    Status.Success,
  );

  // Freed slots stay usable. More rows, then another long record.
  for (let i = 0; i < 80; i++) {
    const [eid, ist] = makeEID({ id: Uint8Array.of(i + 10), ts: new Date(0) });
    if (ist !== Status.Success) throw new Error("eid");
    assertEquals(
      await db.put({ eid, crd: 1, upd: 1, ctr: 1, typ: "note" }),
      Status.Success,
    );
  }
  const again = new Uint8Array(8_000);
  again[100] = 5;
  assertEquals(
    await db.put({
      eid: other,
      crd: 1,
      upd: 1,
      ctr: 1,
      typ: "blob",
      body: again,
    }),
    Status.Success,
  );
  let n = 0;
  assertEquals(
    await db.each(() => {
      n++;
      return true;
    }),
    Status.Success,
  );
  assertEquals(n, 83);
  assertEquals(await db.flush(), Status.Success);
  db.close();

  const [re, rst] = await Ents.open(io, plain);
  if (rst !== Status.Success || re === undefined) throw new Error("open");
  const [back, bst] = await re.get(wide);
  if (bst !== Status.Success || back === undefined) throw new Error("back");
  assertEquals(bytesEqual(back.body, small), true);
  const [kept, kst] = await re.get(mid);
  if (kst !== Status.Success || kept === undefined) throw new Error("kept");
  assertEquals(bytesEqual(kept.body, five), true);
  const [third, tst] = await re.get(other);
  if (tst !== Status.Success || third === undefined) throw new Error("third");
  assertEquals(bytesEqual(third.body, again), true);
  const [notes, nst] = await re.byType("note", 80);
  if (nst !== Status.Success) throw new Error("notes");
  assertEquals(notes.length, 80);
  re.close();
});

Deno.test("btree orders high bytes and mixed key lengths", async () => {
  const { pager, tree } = await openTree(new MemIO());
  const marked = [
    Uint8Array.of(0xff),
    Uint8Array.of(0x7f),
    Uint8Array.of(0x00),
    Uint8Array.of(0xff, 0x00),
  ];
  for (const k of marked) assertEquals(await tree.put(k, k), Status.Success);
  for (let i = 0; i < 500; i++) {
    const len = 3 + (i % 40);
    const k = new Uint8Array(len);
    k[0] = 0x10;
    k[1] = (i >>> 8) & 0xff;
    k[2] = i & 0xff;
    if (i % 5 === 0) k[len - 1] = 0xff;
    assertEquals(await tree.put(k, val(i), i % 2 === 0), Status.Success);
    if (i % 11 === 0) assertEquals(await tree.remove(k), Status.Success);
  }
  assertEquals(
    await tree.put(Uint8Array.of(0x7f), new Uint8Array(50)),
    Status.Success,
  );
  assertEquals(
    await tree.put(Uint8Array.of(0x7f), Uint8Array.of(1)),
    Status.Success,
  );
  const head: Uint8Array[] = [];
  const st = await tree.scan(new Uint8Array(0), (k) => {
    if ((k[0] ?? 0) !== 0x10) head.push(k.slice());
    return true;
  });
  assertEquals(st, Status.Success);
  assertEquals(head, [
    Uint8Array.of(0x00),
    Uint8Array.of(0x7f),
    Uint8Array.of(0xff),
    Uint8Array.of(0xff, 0x00),
  ]);
  await checkTree(pager, tree);
});

Deno.test("btree reverse scan crosses a leaf boundary", async () => {
  const { pager, tree } = await openTree(new MemIO());
  for (let i = 0; i < 400; i++) {
    assertEquals(await tree.put(key(i), val(i)), Status.Success);
  }
  const ids = await leafIds(pager, tree);
  assertEquals(ids.length >= 2, true);
  const first = ids[0];
  const second = ids[1];
  if (first === undefined || second === undefined) fail("leaf");
  const end = (await keysOn(pager, second))[0];
  if (end === undefined) fail("end");
  const back: Uint8Array[] = [];
  const st = await tree.rscan(new Uint8Array(0), end, (k) => {
    back.push(k.slice());
    return true;
  });
  assertEquals(st, Status.Success);
  const prev = await keysOn(pager, first);
  const want = prev.slice().reverse();
  assertEquals(back, want);
  await checkTree(pager, tree);
});

Deno.test("btree delete clears a leaf and keeps its neighbors", async () => {
  const { pager, tree } = await openTree(new MemIO());
  const body = new Uint8Array(200);
  for (let i = 0; i < 60; i++) {
    assertEquals(await tree.put(key(i), body, true), Status.Success);
  }
  const ids = await leafIds(pager, tree);
  const left = ids[0];
  const mid = ids[1];
  const right = ids[2];
  if (left === undefined || mid === undefined || right === undefined) {
    fail("leaf");
  }
  const keepL = await keysOn(pager, left);
  const gone = await keysOn(pager, mid);
  const keepR = await keysOn(pager, right);
  assertEquals(gone.length > 0, true);
  for (const k of gone) assertEquals(await tree.remove(k), Status.Success);
  assertEquals((await leafIds(pager, tree)).includes(mid), false);
  assertEquals(sideOf(await pageOf(pager, left)), right);
  assertEquals(prevOf(await pageOf(pager, right)), left);
  for (const k of gone) {
    const [v, st] = await tree.get(k);
    assertEquals(st, Status.Success);
    assertEquals(v, undefined);
  }
  for (const k of keepL) {
    const [v, st] = await tree.get(k);
    assertEquals(st, Status.Success);
    assertEquals(v, body);
  }
  for (const k of keepR) {
    const [v, st] = await tree.get(k);
    assertEquals(st, Status.Success);
    assertEquals(v, body);
  }
  await checkTree(pager, tree);

  // Every other key leaves a hole. The wider value fits after compact.
  for (let i = 0; i < keepL.length; i += 2) {
    const k = keepL[i];
    if (k === undefined) continue;
    assertEquals(await tree.remove(k), Status.Success);
  }
  const stay = keepL[1];
  if (stay === undefined) fail("stay");
  const wide = new Uint8Array(500);
  assertEquals(await tree.put(stay, wide), Status.Success);
  const [got, gst] = await tree.get(stay);
  assertEquals(gst, Status.Success);
  assertEquals(got, wide);
  await checkTree(pager, tree);
});

Deno.test("btree reuses a leaf after its last key is removed", async () => {
  const io = new MemIO();
  const { pager, tree } = await openTree(io);
  const body = new Uint8Array(200);
  for (let i = 0; i < 60; i++) {
    assertEquals(await tree.put(key(i), body, true), Status.Success);
  }
  const before = pager.count;
  const ids = await leafIds(pager, tree);
  const mid = ids[1];
  if (mid === undefined) fail("leaf");
  for (const k of await keysOn(pager, mid)) {
    assertEquals(await tree.remove(k), Status.Success);
  }
  assertEquals(pager.count, before);
  assertEquals((await leafIds(pager, tree)).includes(mid), false);
  let n = 0;
  let reused = false;
  while (n < 80 && !reused) {
    assertEquals(await tree.put(key(1000 + n), body, true), Status.Success);
    n++;
    reused = (await leafIds(pager, tree)).includes(mid);
  }
  assertEquals(reused, true);
  assertEquals(pager.count, before);
  await checkTree(pager, tree);
  const root = tree.root;
  assertEquals(await pager.flush(), Status.Success);
  pager.close();

  const [re, st] = await Pager.open(io, plain);
  if (st !== Status.Success) fail("open");
  const again = Btree.open(re, root);
  const [got, gst] = await again.get(key(1000 + n - 1));
  assertEquals(gst, Status.Success);
  assertEquals(got, body);
  for (let i = 0; i < 60; i++) {
    assertEquals(await again.remove(key(i)), Status.Success);
  }
  assertEquals(await again.remove(key(1000)), Status.Success);
  const [miss, mst] = await again.get(key(1000));
  assertEquals(mst, Status.Success);
  assertEquals(miss, undefined);
  await checkTree(re, again);
  re.close();
});

Deno.test("btree remove of every key leaves an empty leaf", async () => {
  const { pager, tree } = await openTree(new MemIO());
  const body = new Uint8Array(200);
  for (let i = 0; i < 80; i++) {
    assertEquals(await tree.put(key(i), body, true), Status.Success);
  }
  assertEquals((await pageOf(pager, tree.root))[0], kindBranch);
  const before = pager.count;
  for (let i = 0; i < 80; i++) {
    assertEquals(await tree.remove(key(i)), Status.Success);
  }
  await checkTree(pager, tree);
  assertEquals((await pageOf(pager, tree.root))[0], kindLeaf);
  assertEquals(nOf(await pageOf(pager, tree.root)), 0);
  assertEquals(pager.count, before);
  assertEquals(await tree.put(key(1), val(1)), Status.Success);
  const [got, st] = await tree.get(key(1));
  assertEquals(st, Status.Success);
  assertEquals(got, val(1));
  await checkTree(pager, tree);
});

Deno.test("ents rewrites do not grow the file by a type index", async () => {
  const io = new MemIO();
  const [db, dst] = await Ents.create(io, plain);
  if (dst !== Status.Success || db === undefined) fail("tree");
  const n = 400;
  const eids: EntityID[] = [];
  for (let i = 0; i < n; i++) {
    const [eid, est] = makeEID({
      id: Uint8Array.of(i & 0xff, i >>> 8),
      ts: new Date(0),
    });
    if (est !== Status.Success || eid === undefined) fail("eid");
    eids.push(eid);
    assertEquals(
      await db.put({ eid, crd: 0, upd: i, ctr: 1, typ: "note" }),
      Status.Success,
    );
  }
  assertEquals(await db.flush(), Status.Success);
  const base = readU32(io.buf, 4);
  let prev = base;
  for (let gen = 1; gen <= 3; gen++) {
    for (let i = 0; i < n; i++) {
      const eid = eids[i];
      if (eid === undefined) fail("eid");
      assertEquals(
        await db.put({
          eid,
          crd: 0,
          upd: gen * n + i,
          ctr: 1 + gen,
          typ: "note",
        }),
        Status.Success,
      );
    }
    assertEquals(await db.flush(), Status.Success);
    const pages = readU32(io.buf, 4);
    assertEquals(pages <= prev + 2, true);
    prev = pages;
  }
  assertEquals(prev <= base + 4, true);
  const sampleId = eids[0];
  if (sampleId === undefined) fail("eid");
  const [sample, sst] = await db.get(sampleId);
  if (sst !== Status.Success || sample === undefined) fail("get");
  assertEquals(sample.ctr, 4);
  db.close();
});

Deno.test("btree spill keeps a full leaf and separates on the new key", async () => {
  const { pager, tree } = await openTree(new MemIO());
  for (let i = 0; i < 340; i++) {
    assertEquals(await tree.put(key(i), val(i), true), Status.Success);
  }
  const leaf = tree.root;
  assertEquals(nOf(await pageOf(pager, leaf)), 340);
  assertEquals(await tree.put(key(340), val(340), true), Status.Success);
  assertEquals(tree.root === leaf, false);
  const branch = await pageOf(pager, tree.root);
  assertEquals(branch[0], kindBranch);
  assertEquals(nOf(branch), 1);
  assertEquals(childAt(branch, 0), leaf);
  assertEquals(nOf(await pageOf(pager, leaf)), 340);
  assertEquals(keyAt(await pageOf(pager, leaf), 339), key(339));
  const right = childAt(branch, 1);
  assertEquals(nOf(await pageOf(pager, right)), 1);
  assertEquals(keyAt(await pageOf(pager, right), 0), key(340));
  assertEquals(keyAt(branch, 0), key(340));
  await checkTree(pager, tree);
});

Deno.test("btree pushes two separators through a full parent", async () => {
  const { pager, tree } = await openTree(new MemIO());
  const small = new Uint8Array(10);
  const sepNeed = 6 + 80 + 4;
  let n = 0;
  while (n < 5000) {
    assertEquals(await tree.put(wideKey(n), small, true), Status.Success);
    n++;
    const root = await pageOf(pager, tree.root);
    if ((root[0] ?? 0) !== kindBranch) continue;
    const kid = await pageOf(pager, childAt(root, 0));
    if ((kid[0] ?? 0) !== kindLeaf) fail("height");
    if (freeGap(root) < sepNeed) break;
  }
  if (n >= 5000) fail("fill");
  const before = tree.root;
  const leaf = await pageOf(pager, childAt(await pageOf(pager, before), 0));
  const count = nOf(leaf);
  const slot = count >>> 1;
  if (slot <= 0 || slot >= count - 1) fail("slot");
  const victim = keyAt(leaf, slot).slice();
  const prev = keyAt(leaf, slot - 1).slice();
  const next = keyAt(leaf, slot + 1).slice();
  const huge = new Uint8Array(2200);
  const need = 6 + victim.byteLength + huge.byteLength;
  const usable = pageBytes - headBytes;
  const leftUsed = usedBytes(leaf, 0, slot);
  const rightUsed = usedBytes(leaf, slot + 1, count);
  assertEquals(need <= usable, true);
  assertEquals(leftUsed + need > usable, true);
  assertEquals(rightUsed + need > usable, true);
  assertEquals(await tree.put(victim, huge, true), Status.Success);
  assertEquals(tree.root === before, false);
  const [got, gst] = await tree.get(victim);
  assertEquals(gst, Status.Success);
  assertEquals(got?.byteLength, huge.byteLength);
  const [lp, lst] = await tree.get(prev);
  assertEquals(lst, Status.Success);
  assertEquals(lp, small);
  const [rp, rst] = await tree.get(next);
  assertEquals(rst, Status.Success);
  assertEquals(rp, small);
  await checkTree(pager, tree);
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

// fail throws why. checkTree uses it when an invariant fails.
function fail(why: string): never {
  throw new Error(why);
}

// same reports whether a and b are the same bytes.
function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// wideKey is an 80-byte key whose order matches n.
function wideKey(n: number): Uint8Array {
  const buf = new Uint8Array(80);
  buf[0] = (n >>> 24) & 0xff;
  buf[1] = (n >>> 16) & 0xff;
  buf[2] = (n >>> 8) & 0xff;
  buf[3] = n & 0xff;
  return buf;
}

// pageOf returns the bytes of id.
async function pageOf(pager: Pager, id: number) {
  const [page, st] = await pager.page(id);
  if (st !== Status.Success) fail("page");
  return page;
}

// freeGap is the bytes between the slot directory and the cell region.
function freeGap(page: Uint8Array): number {
  return readU16(page, 4) - (headBytes + 2 * nOf(page));
}

// usedBytes sums the cells in [from, to).
function usedBytes(page: Uint8Array, from: number, to: number): number {
  let n = 0;
  for (let i = from; i < to; i++) {
    n += 6 + keyAt(page, i).byteLength + valAt(page, i).byteLength;
  }
  return n;
}

// keysOn copies the keys stored on a leaf.
async function keysOn(pager: Pager, id: number) {
  const page = await pageOf(pager, id);
  const out: Uint8Array[] = [];
  for (let i = 0; i < nOf(page); i++) out.push(keyAt(page, i).slice());
  return out;
}

// leafIds walks child 0 to the first leaf, then follows next-leaf links.
async function leafIds(pager: Pager, tree: Btree) {
  let id = tree.root;
  const guard = new Set<number>();
  while (true) {
    if (guard.has(id)) fail("cycle");
    guard.add(id);
    const page = await pageOf(pager, id);
    if ((page[0] ?? 0) === kindLeaf) break;
    id = childAt(page, 0);
  }
  const out: number[] = [];
  const seen = new Set<number>();
  while (id !== 0) {
    if (seen.has(id) || out.length > pager.count) fail("cycle");
    seen.add(id);
    out.push(id);
    id = sideOf(await pageOf(pager, id));
  }
  return out;
}

// afterLast is the first key strictly after last.
function afterLast(last: Uint8Array): Uint8Array {
  const end = new Uint8Array(last.byteLength + 1);
  end.set(last, 0);
  return end;
}

// checkTree checks pages, separators, leaf links, and that get matches scan.
async function checkTree(pager: Pager, tree: Btree) {
  const root = tree.root;
  if (root < 1 || root >= pager.count) fail("root");
  const seen = new Set<number>();
  const walked = await checkPage(pager, root, undefined, undefined, seen);
  if (walked.leaves.length === 0) fail("leaves");
  const first = walked.leaves[0];
  if (first === undefined) fail("leaves");

  // The next-leaf chain is the same leaves descent reached, in that order.
  const chain = await leafLinks(pager, first);
  if (chain.length !== walked.leaves.length) fail("chain");
  for (let i = 0; i < chain.length; i++) {
    if (chain[i] !== walked.leaves[i]) fail("chain");
  }

  // scan, rscan, and the leaf chain list the same keys.
  const found = await pairsOf(tree);
  const flat: Uint8Array[] = [];
  for (const id of walked.leaves) {
    for (const k of await keysOn(pager, id)) flat.push(k);
  }
  if (found.length !== flat.length) fail("scan");
  for (let i = 0; i < found.length; i++) {
    const pair = found[i];
    const key = flat[i];
    if (pair === undefined || key === undefined) fail("scan");
    if (same(pair.key, key) === false) fail("scan");
    const [got, st] = await tree.get(pair.key);
    if (
      st !== Status.Success || got === undefined ||
      same(got, pair.val) === false
    ) {
      fail("get");
    }
  }
  const back = await reverseOf(tree, found);
  if (back.length !== found.length) fail("rscan");
  for (let i = 0; i < found.length; i++) {
    const pair = found[found.length - 1 - i];
    const key = back[i];
    if (
      pair === undefined || key === undefined || same(pair.key, key) === false
    ) {
      fail("rscan");
    }
  }
}

// pairsOf copies every key and value scan visits.
async function pairsOf(tree: Btree) {
  const out: { key: Uint8Array; val: Uint8Array }[] = [];
  const st = await tree.scan(new Uint8Array(0), (key, val) => {
    out.push({ key: key.slice(), val: val.slice() });
    if (out.length > 1_000_000) fail("scan");
    return true;
  });
  if (st !== Status.Success) fail("scan");
  return out;
}

// reverseOf copies the keys rscan visits, from past the last key.
async function reverseOf(
  tree: Btree,
  found: { key: Uint8Array }[],
) {
  const last = found[found.length - 1];
  const end = last === undefined ? Uint8Array.of(0) : afterLast(last.key);
  const out: Uint8Array[] = [];
  const st = await tree.rscan(new Uint8Array(0), end, (key) => {
    out.push(key.slice());
    if (out.length > 1_000_000) fail("rscan");
    return true;
  });
  if (st !== Status.Success) fail("rscan");
  return out;
}

// leafLinks follows next-leaf pointers and checks that prev points back.
async function leafLinks(pager: Pager, first: number) {
  const out: number[] = [];
  const seen = new Set<number>();
  let prev = 0;
  let id = first;
  while (id !== 0) {
    if (id < 1 || id >= pager.count || seen.has(id)) fail("cycle");
    seen.add(id);
    const page = await pageOf(pager, id);
    if ((page[0] ?? 0) !== kindLeaf) fail("chain");
    if (prevOf(page) !== prev) fail("prev");
    out.push(id);
    prev = id;
    id = sideOf(page);
  }
  return out;
}

// checkPage checks id and returns the leaves under it, in key order.
async function checkPage(
  pager: Pager,
  id: number,
  lo: Uint8Array | undefined,
  hi: Uint8Array | undefined,
  seen: Set<number>,
) {
  if (seen.has(id)) fail("cycle");
  seen.add(id);
  if (id < 1 || id >= pager.count) fail("id");
  const page = await pageOf(pager, id);
  const kind = page[0] ?? 0;
  checkCells(page);
  if (kind === kindLeaf) {
    const n = nOf(page);

    // Keys are >= lo and < hi. A delete can leave lo with no equal key.
    for (let i = 0; i < n; i++) {
      const key = keyAt(page, i);
      if (lo !== undefined && cmp(key, lo) < 0) fail("low");
      if (hi !== undefined && cmp(key, hi) >= 0) fail("high");
    }
    return { leaves: [id], depth: 0 };
  }
  if (kind !== kindBranch) fail("kind");
  const n = nOf(page);
  for (let s = 0; s < n; s++) {
    if (descend(page, keyAt(page, s)) !== s + 1) fail("descend");
    if (valAt(page, s).byteLength !== 4) fail("child");
  }
  const leaves: number[] = [];
  let depth = -1;
  let childKind = -1;
  for (let c = 0; c <= n; c++) {
    const child = childAt(page, c);
    if (child < 0) fail("child");
    const kid = await pageOf(pager, child);
    const ck = kid[0] ?? 0;
    if (ck !== kindLeaf && ck !== kindBranch) fail("kind");
    if (childKind === -1) childKind = ck;
    else if (ck !== childKind) fail("sibling");
    const childLo = c === 0 ? lo : keyAt(page, c - 1);
    const childHi = c === n ? hi : keyAt(page, c);
    const under = await checkPage(pager, child, childLo, childHi, seen);
    if (depth === -1) depth = under.depth;
    else if (under.depth !== depth) fail("depth");
    for (const leaf of under.leaves) leaves.push(leaf);
  }
  if (depth < 0) fail("depth");
  return { leaves, depth: depth + 1 };
}

// checkCells checks that live cells lie in the cell region and do not overlap.
function checkCells(page: Uint8Array): void {
  const n = nOf(page);
  const slotEnd = headBytes + 2 * n;
  if (slotEnd > pageBytes) fail("slots");
  const lo = readU16(page, 4);
  if (lo < slotEnd || lo > pageBytes) fail("cell start");
  if (n === 0 && lo !== pageBytes) fail("empty");
  const spans: { at: number; end: number }[] = [];
  for (let i = 0; i < n; i++) {
    if (i > 0 && cmp(keyAt(page, i - 1), keyAt(page, i)) >= 0) fail("order");
    const off = readU16(page, headBytes + 2 * i);
    if (off < lo || off + 4 > pageBytes) fail("slot");
    const klen = readU16(page, off);
    const vlen = readU16(page, off + 2);
    const end = off + 4 + klen + vlen;
    if (end > pageBytes) fail("cell");
    spans.push({ at: off, end });
  }
  spans.sort((a, b) => a.at - b.at);
  let prev = lo;
  for (const span of spans) {
    if (span.at < prev) fail("overlap");
    prev = span.end;
  }
}
