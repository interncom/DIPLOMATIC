// BytesDict indexes byte strings of any length, and its codec stores a directory.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { putU32 } from "../../shared/blockpile/bytes.ts";
import { BytesDict, eidChunkBytes } from "../../shared/blockpile/bytesdict.ts";
import { Decoder, encodeStruct } from "../../shared/codec.ts";
import { bytesDictCodec } from "../../shared/codecs/bytesdict.ts";
import { Status } from "../../shared/consts.ts";
import { ValStat } from "../../shared/valstat.ts";

// orderOf encodes idxs as little-endian u32s.
function orderOf(idxs: number[]): Uint8Array {
  const raw = new Uint8Array(idxs.length * 4);
  for (let i = 0; i < idxs.length; i++) putU32(raw, i * 4, idxs[i] ?? 0);
  return raw;
}

// must returns the success value.
// must throws when that value is missing.
function must<T>(pair: ValStat<T>): T {
  const [val, st] = pair;
  assertEquals(st, Status.Success);
  if (val === undefined) throw new Error("empty success");
  return val;
}

Deno.test("BytesDict add assigns the next index and keeps a repeat", () => {
  const dict = new BytesDict();
  const ab = new Uint8Array([0x0a, 0x0b]);
  const c = new Uint8Array([0x0c]);
  const empty = new Uint8Array(0);
  assertEquals(must(dict.add(ab)), 0);
  assertEquals(must(dict.add(c)), 1);
  assertEquals(must(dict.add(empty)), 2);
  assertEquals(must(dict.add(new Uint8Array([0x0a, 0x0b]))), 0);
  assertEquals(must(dict.add(new Uint8Array(0))), 2);
  assertEquals(dict.idx(c), 1);
  assertEquals(dict.idx(new Uint8Array([0x0a])), undefined);
  assertEquals(dict.idx(new Uint8Array([0x01, 0x02])), undefined);
  assertEquals(dict.num, 3);
  assertEquals(dict.len(0), 2);
  assertEquals(dict.len(1), 1);
  assertEquals(dict.len(2), 0);
  assertEquals(dict.len(3), undefined);
  assertEquals(dict.get(0), ab);
  assertEquals(dict.get(1), c);
  assertEquals(dict.get(2), empty);
  assertEquals(dict.get(-1), undefined);
  assertEquals(dict.get(0.5), undefined);
  assertEquals([...dict].map((b) => [...b]), [[0x0a, 0x0b], [0x0c], []]);
  assertEquals(dict.bytes(), new Uint8Array([0x0a, 0x0b, 0x0c]));

  // A later write to the input does not change the stored entry.
  ab[0] = 0xff;
  assertEquals(dict.get(0), new Uint8Array([0x0a, 0x0b]));
  assertEquals(dict.idx(new Uint8Array([0x0a, 0x0b])), 0);
});

Deno.test("BytesDict add copies a view out of a larger buffer", () => {
  const dict = new BytesDict();
  const blob = new Uint8Array([9, 9, 1, 2, 9]);
  assertEquals(must(dict.add(blob.subarray(2, 4))), 0);
  assertEquals(dict.idx(new Uint8Array([1, 2])), 0);
  assertEquals(dict.get(0), new Uint8Array([1, 2]));
  assertEquals(dict.len(0), 2);
});

Deno.test("BytesDict open indexes each span, including high bytes", () => {
  const raw = new Uint8Array([0x00, 0x80, 0x81, 0xff]);
  const dict = must(BytesDict.open([1, 2, 1], raw, orderOf([0, 1, 2])));
  assertEquals(dict.idx(new Uint8Array([0x00])), 0);
  assertEquals(dict.idx(new Uint8Array([0x80, 0x81])), 1);
  assertEquals(dict.idx(new Uint8Array([0xff])), 2);
  assertEquals(dict.get(1), new Uint8Array([0x80, 0x81]));
  assertEquals(dict.bytes(), raw);

  const [twice, tst] = BytesDict.open(
    [1, 1],
    new Uint8Array([0x0a, 0x0a]),
    orderOf([0, 0]),
  );
  assertEquals(tst, Status.InvalidMessage);
  assertEquals(twice, undefined);
  const noneOrder = new Uint8Array();
  const [short, sst] = BytesDict.open([2], new Uint8Array([0x0a]), noneOrder);
  assertEquals(sst, Status.InvalidMessage);
  assertEquals(short, undefined);
  const [extra, est] = BytesDict.open(
    [1],
    new Uint8Array([0x0a, 0x0b]),
    noneOrder,
  );
  assertEquals(est, Status.InvalidMessage);
  assertEquals(extra, undefined);
  const [neg, nst] = BytesDict.open([-1], new Uint8Array(), noneOrder);
  assertEquals(nst, Status.InvalidMessage);
  assertEquals(neg, undefined);
  const hole: number[] = [];
  hole.length = 1;
  const [gap, gst] = BytesDict.open(hole, new Uint8Array(0), noneOrder);
  assertEquals(gst, Status.InvalidMessage);
  assertEquals(gap, undefined);
  const none = must(BytesDict.open([], new Uint8Array(), noneOrder));
  assertEquals(none.get(0), undefined);
  assertEquals(none.num, 0);
});

Deno.test("bytesDictCodec is a directory, the entries, then the key order", () => {
  const dict = new BytesDict();
  dict.add(new Uint8Array([0x0a, 0x0b]));
  dict.add(new Uint8Array([0x0c]));
  const codec = bytesDictCodec();
  const bytes = must(encodeStruct(codec, dict));
  assertEquals(
    bytes,
    new Uint8Array([
      0x02,
      0x02,
      0x01,
      0x0a,
      0x0b,
      0x0c,
      0x00,
      0x00,
      0x00,
      0x00,
      0x01,
      0x00,
      0x00,
      0x00,
    ]),
  );
  const out = must(new Decoder(bytes).readStruct(codec));
  assertEquals(out.idx(new Uint8Array([0x0c])), 1);
  assertEquals(out.get(0), new Uint8Array([0x0a, 0x0b]));
  assertEquals(out.len(1), 1);
  assertEquals(out.bytes(), new Uint8Array([0x0a, 0x0b, 0x0c]));
  assertEquals(out.bytes().buffer === bytes.buffer, true);
  assertEquals(out.keyOrder(), dict.keyOrder());
});

Deno.test("bytesDictCodec round-trips an empty dict and a 16-byte id", () => {
  const codec = bytesDictCodec();
  const none = must(encodeStruct(codec, new BytesDict()));
  assertEquals(none, new Uint8Array([0x00]));
  const back = must(new Decoder(none).readStruct(codec));
  assertEquals(back.get(0), undefined);
  assertEquals(back.num, 0);

  const id = new Uint8Array(16);
  for (let i = 0; i < 16; i++) id[i] = i + 1;
  const dict = new BytesDict();
  assertEquals(must(dict.add(id)), 0);
  const bytes = must(encodeStruct(codec, dict));
  assertEquals(bytes[0], 1);
  assertEquals(bytes[1], 16);
  assertEquals(bytes.subarray(2, 18), id);
  assertEquals(bytes.subarray(18), new Uint8Array(4));
  const out = must(new Decoder(bytes).readStruct(codec));
  assertEquals(out.idx(id), 0);
  assertEquals(out.get(0), id);
  assertEquals(out.len(0), 16);
});

Deno.test("bytesDictCodec rejects a broken directory", () => {
  const codec = bytesDictCodec();
  const [cut, cst] = new Decoder(new Uint8Array([0x01])).readStruct(codec);
  assertEquals(cst, Status.InvalidMessage);
  assertEquals(cut, undefined);

  const [short, sst] = new Decoder(new Uint8Array([0x01, 0x02, 0x0a]))
    .readStruct(codec);
  assertEquals(sst, Status.OutOfBounds);
  assertEquals(short, undefined);

  // One entry whose key order is cut off after two of its four bytes.
  const [ord, ost] = new Decoder(new Uint8Array([0x01, 0x01, 0x0a, 0x00, 0x00]))
    .readStruct(codec);
  assertEquals(ost, Status.OutOfBounds);
  assertEquals(ord, undefined);
});

Deno.test("bytesDictCodec trusts a saved key order", () => {
  // Index 0 is 0x02 and index 1 is 0x01, listed in that order.
  const raw = new Uint8Array([
    0x02,
    0x01,
    0x01,
    0x02,
    0x01,
    0x00,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
  ]);
  const out = must(new Decoder(raw).readStruct(bytesDictCodec()));
  assertEquals(out.num, 2);
  assertEquals(out.get(0), new Uint8Array([0x02]));
  assertEquals(out.get(1), new Uint8Array([0x01]));

  // Two identical keys with one index each also load.
  const dup = new Uint8Array([
    0x02,
    0x01,
    0x01,
    0x0a,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    0x00,
    0x00,
  ]);
  const same = must(new Decoder(dup).readStruct(bytesDictCodec()));
  assertEquals(same.num, 2);
});

Deno.test("BytesDict open installs the key order from add", () => {
  const rows = [
    new Uint8Array([2]),
    new Uint8Array([1, 0]),
    new Uint8Array([1]),
    new Uint8Array([]),
    new Uint8Array([1, 0, 0xff]),
  ];
  const added = new BytesDict();
  for (const row of rows) assertEquals(must(added.add(row)) >= 0, true);
  let raw = new Uint8Array();
  const lengths: number[] = [];
  for (const row of rows) {
    const next = new Uint8Array(raw.length + row.length);
    next.set(raw);
    next.set(row, raw.length);
    raw = next;
    lengths.push(row.length);
  }
  const opened = must(BytesDict.open(lengths, raw, added.keyOrder()));
  assertEquals(opened.keyOrder(), added.keyOrder());
  for (const row of rows) assertEquals(opened.idx(row), added.idx(row));
});

Deno.test("bytesDictCodec writes an index past 255 as a little-endian u32", () => {
  const dict = new BytesDict();
  const n = 301;
  for (let i = 0; i < n; i++) {
    assertEquals(must(dict.add(new Uint8Array([i >> 8, i & 0xff]))), i);
  }
  const ord = dict.keyOrder();
  assertEquals(ord[300 * 4], 0x2c);
  assertEquals(ord[300 * 4 + 1], 0x01);
  assertEquals(ord[300 * 4 + 2], 0);
  assertEquals(ord[300 * 4 + 3], 0);

  const bytes = must(encodeStruct(bytesDictCodec(), dict));
  const out = must(new Decoder(bytes).readStruct(bytesDictCodec()));
  assertEquals(out.idx(new Uint8Array([0x01, 0x2c])), 300);
  assertEquals(out.idx(new Uint8Array([0x00, 0x00])), 0);
});

Deno.test("bytesDictCodec round-trips keys across a leaf split", () => {
  const dict = new BytesDict();
  const n = 1500;
  for (let i = 0; i < n; i++) {
    const k = n - 1 - i;
    assertEquals(must(dict.add(new Uint8Array([k >> 8, k & 0xff]))), i);
  }
  const bytes = must(encodeStruct(bytesDictCodec(), dict));
  const out = must(new Decoder(bytes).readStruct(bytesDictCodec()));
  assertEquals(out.num, n);
  assertEquals(out.keyOrder().byteLength, n * 4);
  assertEquals(out.idx(new Uint8Array([0, 0])), n - 1);
  assertEquals(out.idx(new Uint8Array([(n - 1) >> 8, (n - 1) & 0xff])), 0);
  assertEquals(out.idx(new Uint8Array([0xff, 0xff])), undefined);
});

Deno.test("BytesDict add grows without dropping earlier entries", () => {
  const dict = new BytesDict();
  for (let i = 0; i < 5; i++) {
    const n = (i % 3) + 1;
    const b = new Uint8Array(n);
    b[0] = i;
    assertEquals(must(dict.add(b)), i);
  }
  assertEquals(dict.num, 5);
  assertEquals(dict.get(0), new Uint8Array([0]));
  assertEquals(dict.len(4), 2);
  assertEquals(dict.get(4), new Uint8Array([4, 0]));
  assertEquals(dict.idx(new Uint8Array([2, 0, 0])), 2);
});

Deno.test("BytesDict chunks packed bytes at the chunk size", () => {
  const dict = new BytesDict();
  const key = new Uint8Array(16);
  const n = eidChunkBytes / 16 + 1;
  for (let i = 0; i < n; i++) {
    key[0] = i & 0xff;
    key[1] = (i >>> 8) & 0xff;
    key[2] = (i >>> 16) & 0xff;
    assertEquals(dict.add(key)[1], Status.Success);
  }
  const full = eidChunkBytes / 16;
  const head = dict.chunkBytes(0);
  const tail = dict.chunkBytes(1);
  if (head === undefined || tail === undefined) throw new Error("chunk");
  assertEquals(dict.chunkCount, 2);
  assertEquals(dict.chunkAt(0), 0);
  assertEquals(dict.chunkAt(1), full);
  assertEquals(head.byteLength, eidChunkBytes);
  assertEquals(tail.byteLength, 16);
  assertEquals(dict.chunkOf(0), 0);
  assertEquals(dict.chunkOf(full - 1), 0);
  assertEquals(dict.chunkOf(full), 1);
  assertEquals(dict.chunkOf(n), undefined);

  // One entry longer than the cap stays in a single chunk.
  const big = new BytesDict();
  assertEquals(big.add(new Uint8Array(eidChunkBytes + 1))[1], Status.Success);
  assertEquals(big.chunkCount, 1);
  assertEquals(big.chunkBytes(0)?.byteLength, eidChunkBytes + 1);

  // Empty entries do not open a chunk, so a following long entry stays with them.
  const holes = new BytesDict();
  assertEquals(holes.add(new Uint8Array(0))[1], Status.Success);
  assertEquals(holes.add(new Uint8Array(eidChunkBytes + 1))[1], Status.Success);
  assertEquals(holes.chunkCount, 1);
});
