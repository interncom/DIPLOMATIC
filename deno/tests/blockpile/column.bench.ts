// Benchmarks one Column get and set on 1mm slots, and scans, open, and the codec.

import { Column } from "../../../shared/blockpile/column.ts";
import { Decoder, encodeStruct } from "../../../shared/codec.ts";
import { columnCodec } from "../../../shared/codecs/column.ts";
import { Status } from "../../../shared/consts.ts";

const width = 4;
const codec = columnCodec(width);
const million = 1_000_000;
const bulkOpts = { n: 5, warmup: 1 };
const at = 123_456;

let sink = 0;

// keep folds n into sink so the result stays live.
function keep(n: number) {
  sink = (sink + n) | 0;
}

// packIds fills num distinct width-byte values. Byte 0 is the low byte of i.
function packIds(num: number): Uint8Array {
  const raw = new Uint8Array(num * width);
  for (let i = 0; i < num; i++) {
    const off = i * width;
    raw[off] = i & 0xff;
    raw[off + 1] = (i >>> 8) & 0xff;
    raw[off + 2] = (i >>> 16) & 0xff;
    raw[off + 3] = (i >>> 24) & 0xff;
  }
  return raw;
}

// packGroups fills num slots with i % groups, so one scan hits num/groups rows.
function packGroups(num: number, groups: number): Uint8Array {
  const raw = new Uint8Array(num * width);
  for (let i = 0; i < num; i++) {
    const g = i % groups;
    const off = i * width;
    raw[off] = g & 0xff;
    raw[off + 1] = (g >>> 8) & 0xff;
  }
  return raw;
}

// slotAt returns the width-byte value packIds stored at i.
function slotAt(i: number): Uint8Array {
  return new Uint8Array([
    i & 0xff,
    (i >>> 8) & 0xff,
    (i >>> 16) & 0xff,
    (i >>> 24) & 0xff,
  ]);
}

const packed = packIds(million);
const grouped = packGroups(million, 16);
const [col, cst] = Column.open(width, packed);
if (cst !== Status.Success || col === undefined) {
  throw new Error("column 1mm setup");
}
const [groups, gst] = Column.open(width, grouped);
if (gst !== Status.Success || groups === undefined) {
  throw new Error("column groups setup");
}
const [bytes, bst] = encodeStruct(codec, col);
if (bst !== Status.Success || bytes === undefined) {
  throw new Error("column 1mm encode setup");
}

const one = slotAt(at);
const miss = new Uint8Array([0xff, 0xff, 0xff, 0xff]);
const group = new Uint8Array([3, 0, 0, 0]);

Deno.bench("Column.get 4", () => {
  const b = col.get(at);
  if (b === undefined) throw new Error("get");
  keep(b[0]);
});

Deno.bench("Column.set 4", () => {
  const [i, st] = col.set(at, one);
  if (st !== Status.Success || i === undefined) throw new Error("set");
  keep(i);
});

Deno.bench(`Column.scan 4 ${million} one`, bulkOpts, () => {
  const hits = col.scan(one);
  const first = hits[0];
  keep(hits.length + (first === undefined ? 0 : first));
});

Deno.bench(`Column.scan 4 ${million} miss`, bulkOpts, () => {
  keep(col.scan(miss).length);
});

Deno.bench(`Column.scan 4 ${million} 1/16`, bulkOpts, () => {
  const hits = groups.scan(group);
  const first = hits[0];
  keep(hits.length + (first === undefined ? 0 : first));
});

Deno.bench(`Column.open 4 ${million}`, bulkOpts, () => {
  const [out, ost] = Column.open(width, packed);
  if (ost !== Status.Success || out === undefined) throw new Error("open");
  keep(out.get(0)?.[0] ?? -1);
});

Deno.bench(`columnCodec.encode 4 ${million}`, bulkOpts, () => {
  const [enc, est] = encodeStruct(codec, col);
  if (est !== Status.Success || enc === undefined) throw new Error("encode");
  keep(enc.byteLength);
});

Deno.bench(`columnCodec.decode 4 ${million}`, bulkOpts, () => {
  const [out, ost] = new Decoder(bytes).readStruct(codec);
  if (ost !== Status.Success || out === undefined) throw new Error("decode");
  keep(out.get(0)?.[0] ?? -1);
});

// 1 byte cannot give 1mm distinct values. oneBuf plants a single 1.
// packed1 is i & 0xff. groups1 is i % 16.
const width1 = 1;
const codec1 = columnCodec(width1);
const oneBuf = new Uint8Array(million);
oneBuf[at] = 1;
const packed1 = new Uint8Array(million);
for (let i = 0; i < million; i++) packed1[i] = i & 0xff;
const groups1 = new Uint8Array(million);
for (let i = 0; i < million; i++) groups1[i] = i % 16;

const [col1, c1st] = Column.open(width1, oneBuf);
if (c1st !== Status.Success || col1 === undefined) {
  throw new Error("column 1b one setup");
}
const [plain1, p1st] = Column.open(width1, packed1);
if (p1st !== Status.Success || plain1 === undefined) {
  throw new Error("column 1b setup");
}
const [g1, g1st] = Column.open(width1, groups1);
if (g1st !== Status.Success || g1 === undefined) {
  throw new Error("column 1b groups setup");
}
const [bytes1, b1st] = encodeStruct(codec1, plain1);
if (b1st !== Status.Success || bytes1 === undefined) {
  throw new Error("column 1b encode setup");
}

const one1 = new Uint8Array([1]);
const miss1 = new Uint8Array([2]);
const group1 = new Uint8Array([3]);
const write1 = new Uint8Array([at & 0xff]);
const planted = col1.scan(one1);
const groupedHits = g1.scan(group1);
if (planted.length !== 1 || planted[0] !== at) {
  throw new Error("column 1b one scan");
}
if (col1.scan(miss1).length !== 0 || groupedHits.length !== million / 16) {
  throw new Error("column 1b scan setup");
}

Deno.bench("Column.get 1", () => {
  const b = plain1.get(at);
  if (b === undefined) throw new Error("get");
  keep(b[0]);
});

Deno.bench("Column.set 1", () => {
  const [i, st] = plain1.set(at, write1);
  if (st !== Status.Success || i === undefined) throw new Error("set");
  keep(i);
});

Deno.bench(`Column.scan 1 ${million} one`, bulkOpts, () => {
  const hits = col1.scan(one1);
  const first = hits[0];
  keep(hits.length + (first === undefined ? 0 : first));
});

Deno.bench(`Column.scan 1 ${million} miss`, bulkOpts, () => {
  keep(col1.scan(miss1).length);
});

Deno.bench(`Column.scan 1 ${million} 1/16`, bulkOpts, () => {
  const hits = g1.scan(group1);
  const first = hits[0];
  keep(hits.length + (first === undefined ? 0 : first));
});

Deno.bench(`Column.open 1 ${million}`, bulkOpts, () => {
  const [out, ost] = Column.open(width1, packed1);
  if (ost !== Status.Success || out === undefined) throw new Error("open");
  keep(out.get(0)?.[0] ?? -1);
});

Deno.bench(`columnCodec.encode 1 ${million}`, bulkOpts, () => {
  const [enc, est] = encodeStruct(codec1, plain1);
  if (est !== Status.Success || enc === undefined) throw new Error("encode");
  keep(enc.byteLength);
});

Deno.bench(`columnCodec.decode 1 ${million}`, bulkOpts, () => {
  const [out, ost] = new Decoder(bytes1).readStruct(codec1);
  if (ost !== Status.Success || out === undefined) throw new Error("decode");
  keep(out.get(0)?.[0] ?? -1);
});
