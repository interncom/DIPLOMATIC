// ByteOrder finds indexes by the bytes they point at, including after a leaf splits.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { putU32 } from "../../shared/blockpile/bytes.ts";
import { ByteOrder, KeyAt } from "../../shared/blockpile/byteorder.ts";
import { Status } from "../../shared/consts.ts";
import { ValStat } from "../../shared/valstat.ts";

// must returns the success value.
// must throws when that value is missing.
function must<T>(pair: ValStat<T>): T {
  const [val, st] = pair;
  assertEquals(st, Status.Success);
  if (val === undefined) throw new Error("empty success");
  return val;
}

// keyAt reads the row at i.
function keyAt(rows: Uint8Array[]): KeyAt {
  return (i) => rows[i];
}

// idxBytes encodes idxs as little-endian u32s.
function idxBytes(idxs: number[]): Uint8Array {
  const raw = new Uint8Array(idxs.length * 4);
  for (let i = 0; i < idxs.length; i++) putU32(raw, i * 4, idxs[i] ?? 0);
  return raw;
}

Deno.test("ByteOrder orders prefixes, high bytes, and misses", () => {
  const rows = [
    new Uint8Array([]),
    new Uint8Array([1]),
    new Uint8Array([1, 0]),
    new Uint8Array([1, 0, 0]),
    new Uint8Array([1, 1]),
    new Uint8Array([2]),
    new Uint8Array([0x7f]),
    new Uint8Array([0x80]),
    new Uint8Array([0xff]),
  ];
  const at = keyAt(rows);
  const order = new ByteOrder(2);
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row === undefined) throw new Error("row");
    assertEquals(must(order.add(i, row, at)), i);
  }
  assertEquals(order.num, rows.length);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row === undefined) throw new Error("row");
    assertEquals(order.find(row, at), i);
  }

  // A shared prefix is not the longer key. Gaps between keys are absent.
  assertEquals(order.find(new Uint8Array([1, 0, 1]), at), undefined);
  assertEquals(order.find(new Uint8Array([0]), at), undefined);
  assertEquals(order.find(new Uint8Array([3]), at), undefined);
  assertEquals(order.find(new Uint8Array([0x81]), at), undefined);

  // The stored index is the sorted position, so the key order is 0, 1, 2, ...
  const expect = new Uint8Array(rows.length * 4);
  for (let i = 0; i < rows.length; i++) expect[i * 4] = i;
  assertEquals(order.indexes(), expect);
  const back = must(ByteOrder.open(order.indexes(), rows.length, 2));
  assertEquals(back.find(new Uint8Array([0x80]), at), 7);
  assertEquals(back.find(new Uint8Array([]), at), 0);
});

Deno.test("ByteOrder keeps a repeat and rejects a bad index", () => {
  const rows = [new Uint8Array([1, 2]), new Uint8Array([3])];
  const at = keyAt(rows);
  const order = new ByteOrder(4);
  assertEquals(
    order.add(-1, rows[0] ?? new Uint8Array(), at)[1],
    Status.InvalidParam,
  );
  assertEquals(
    order.add(0.5, rows[0] ?? new Uint8Array(), at)[1],
    Status.InvalidParam,
  );
  assertEquals(order.num, 0);
  assertEquals(must(order.add(0, rows[0] ?? new Uint8Array(), at)), 0);
  assertEquals(must(order.add(1, rows[1] ?? new Uint8Array(), at)), 1);
  assertEquals(must(order.add(9, new Uint8Array([1, 2]), at)), 0);
  assertEquals(order.num, 2);
  assertEquals(order.find(new Uint8Array([1, 2]), at), 0);

  // A stored index whose bytes disappear is InvalidMessage, and the order stays.
  const [gone, st] = order.add(2, new Uint8Array([4]), () => undefined);
  assertEquals(st, Status.InvalidMessage);
  assertEquals(gone, undefined);
  assertEquals(order.num, 2);
});

Deno.test("ByteOrder finds every key after leaf splits", () => {
  const cap = 4;
  const n = 80;
  const up: number[] = [];
  const down: number[] = [];
  const mix: number[] = [];
  for (let i = 0; i < n; i++) {
    up.push(i);
    down.push(n - 1 - i);
    mix.push(i);
  }
  let s = 1;
  for (let i = n - 1; i > 0; i--) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    const a = mix[i];
    const b = mix[j];
    if (a === undefined || b === undefined) throw new Error("mix");
    mix[i] = b;
    mix[j] = a;
  }

  // check inserts seq as keys and finds each one, then reloads the key order.
  const check = (seq: number[]) => {
    const rows = seq.map((v) => new Uint8Array([v >> 8, v & 0xff]));
    const at = keyAt(rows);
    const order = new ByteOrder(cap);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row === undefined) throw new Error("row");
      assertEquals(must(order.add(i, row, at)), i);
    }
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row === undefined) throw new Error("row");
      assertEquals(order.find(row, at), i);
    }
    const first = rows[0];
    if (first === undefined) throw new Error("row");
    assertEquals(must(order.add(10_000, first, at)), 0);
    assertEquals(order.num, rows.length);
    assertEquals(order.find(new Uint8Array([0xff, 0xff]), at), undefined);

    const back = must(ByteOrder.open(order.indexes(), rows.length, cap));
    assertEquals(back.num, rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row === undefined) throw new Error("row");
      assertEquals(back.find(row, at), i);
    }
  };

  check(up);
  check(down);
  check(mix);
});

Deno.test("ByteOrder open packs a key order and rejects a bad index", () => {
  // Indexes 1, 3, 4, 2, 0 name keys 1, 2, 3, 4, 5.
  const rows = [
    new Uint8Array([5]),
    new Uint8Array([1]),
    new Uint8Array([4]),
    new Uint8Array([2]),
    new Uint8Array([3]),
  ];
  const at = keyAt(rows);
  const idxs = [1, 3, 4, 2, 0];
  const order = must(ByteOrder.open(idxBytes(idxs), idxs.length, 2));
  assertEquals(order.num, 5);
  assertEquals(order.find(new Uint8Array([1]), at), 1);
  assertEquals(order.find(new Uint8Array([5]), at), 0);
  assertEquals(order.find(new Uint8Array([3]), at), 4);
  assertEquals(order.find(new Uint8Array([9]), at), undefined);
  assertEquals(order.indexes(), idxBytes(idxs));

  // A permutation is trusted. Open does not compare the keys.
  const trusted = must(ByteOrder.open(idxBytes([1, 0]), 2, 4));
  assertEquals(trusted.num, 2);

  const [twice, tst] = ByteOrder.open(idxBytes([0, 0]), 2, 4);
  assertEquals(tst, Status.InvalidMessage);
  assertEquals(twice, undefined);

  const [past, pst] = ByteOrder.open(idxBytes([0, 2]), 2, 4);
  assertEquals(pst, Status.InvalidMessage);
  assertEquals(past, undefined);

  const [short, sst] = ByteOrder.open(new Uint8Array([0, 0, 0]), 1, 4);
  assertEquals(sst, Status.InvalidMessage);
  assertEquals(short, undefined);

  const empty = must(ByteOrder.open(new Uint8Array(), 0, 4));
  assertEquals(empty.num, 0);
  assertEquals(empty.find(new Uint8Array([1]), at), undefined);
  assertEquals(empty.indexes(), new Uint8Array());
});

Deno.test("ByteOrder keeps a leaf id and dirties the leaf that changed", () => {
  const rows: Uint8Array[] = [];
  const order = new ByteOrder(4);
  const at = keyAt(rows);
  for (let i = 0; i < 4; i++) {
    const row = new Uint8Array([i]);
    rows.push(row);
    assertEquals(must(order.add(i, row, at)), i);
  }
  assertEquals(order.leafCount, 1);
  assertEquals([...order.leafIds()], [0]);
  assertEquals(order.takeDirty(), [0]);
  assertEquals(order.takeDirty(), []);

  // One more key splits the full leaf. The left half keeps its id.
  const row = new Uint8Array([4]);
  rows.push(row);
  assertEquals(must(order.add(4, row, at)), 4);
  assertEquals(order.leafCount, 2);
  assertEquals(order.leafNext, 2);
  assertEquals([...order.leafIds()], [0, 1]);
  assertEquals(order.takeDirty(), [0, 1]);

  const back = must(
    ByteOrder.openLeaves(order.leavesBetween(0, 4), order.leafIds(), 4),
  );
  assertEquals(back.indexes(), order.indexes());
  assertEquals(back.takeDirty(), []);
  assertEquals(back.find(new Uint8Array([4]), at), 4);

  const [twice, tst] = ByteOrder.openLeaves(
    [{ id: 0, idxs: new Uint32Array([0, 0]) }],
    new Uint32Array([0]),
    4,
  );
  assertEquals(tst, Status.InvalidMessage);
  assertEquals(twice, undefined);

  order.keepDirty([1]);
  assertEquals(order.takeDirty(), [1]);
});
