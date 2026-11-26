// Benchmarks BytesDict lookups and the packed codec.

import { BytesDict } from "../../shared/blockpile/bytesdict.ts";
import { Decoder, encodeStruct } from "../../shared/codec.ts";
import { bytesDictCodec } from "../../shared/codecs/bytesdict.ts";
import { Status } from "../../shared/consts.ts";

const width = 16;
const codec = bytesDictCodec(width);

let sink = 0;

// keep folds n into sink so the lookup result stays live.
function keep(n: number) {
  sink = (sink + n) | 0;
}

// idAt returns one width-byte id.
function idAt(n: number, mark: number): Uint8Array {
  const b = new Uint8Array(width);
  b[0] = mark;
  b[12] = n & 0xff;
  b[13] = (n >>> 8) & 0xff;
  b[14] = (n >>> 16) & 0xff;
  b[15] = (n >>> 24) & 0xff;
  return b;
}

// ids returns num distinct ids.
function ids(num: number, mark: number): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < num; i++) out.push(idAt(i, mark));
  return out;
}

// fill inserts each id and returns the dict.
function fill(rows: Uint8Array[]): BytesDict {
  const dict = new BytesDict(width);
  for (const b of rows) dict.add(b);
  return dict;
}

// pack concatenates rows into one buffer.
function pack(rows: Uint8Array[]): Uint8Array {
  const raw = new Uint8Array(rows.length * width);
  for (let i = 0; i < rows.length; i++) raw.set(rows[i], i * width);
  return raw;
}

// packIds fills one buffer with num distinct width-byte ids.
function packIds(num: number, mark: number): Uint8Array {
  const raw = new Uint8Array(num * width);
  for (let i = 0; i < num; i++) {
    const off = i * width;
    raw[off] = mark;
    raw[off + 12] = i & 0xff;
    raw[off + 13] = (i >>> 8) & 0xff;
    raw[off + 14] = (i >>> 16) & 0xff;
    raw[off + 15] = (i >>> 24) & 0xff;
  }
  return raw;
}

// views returns one view per entry in raw.
function views(raw: Uint8Array): Uint8Array[] {
  const num = raw.length / width;
  const out: Uint8Array[] = new Array(num);
  for (let i = 0; i < num; i++) {
    const off = i * width;
    out[i] = raw.subarray(off, off + width);
  }
  return out;
}

const sizes = [32, 256];

for (const num of sizes) {
  const present = ids(num, 1);
  const absent = ids(num, 2);
  const dict = fill(present);
  const packed = pack(present);
  const [bytes, st] = encodeStruct(codec, dict);
  if (st !== Status.Success || bytes === undefined) {
    throw new Error("bytesdict bench setup");
  }

  Deno.bench(`BytesDict.add ${num} new`, () => {
    const d = new BytesDict(width);
    let n = 0;
    for (let i = 0; i < num; i++) n += d.add(present[i]) ?? 0;
    keep(n);
  });

  Deno.bench(`BytesDict.add ${num} hit`, () => {
    let n = 0;
    for (let i = 0; i < num; i++) n += dict.add(present[i]) ?? 0;
    keep(n);
  });

  Deno.bench(`BytesDict.idx ${num} hit`, () => {
    let n = 0;
    for (let i = 0; i < num; i++) {
      const x = dict.idx(present[i]);
      if (x !== undefined) n += x;
    }
    keep(n);
  });

  Deno.bench(`BytesDict.idx ${num} miss`, () => {
    let n = 0;
    for (let i = 0; i < num; i++) {
      const x = dict.idx(absent[i]);
      if (x !== undefined) n += x;
    }
    keep(n);
  });

  Deno.bench(`BytesDict.get ${num}`, () => {
    let n = 0;
    for (let i = 0; i < num; i++) {
      const b = dict.get(i);
      if (b !== undefined) n += b[0];
    }
    keep(n);
  });

  Deno.bench(`BytesDict.open ${num}`, () => {
    const [out, ost] = BytesDict.open(width, packed);
    if (ost !== Status.Success || out === undefined) throw new Error("open");
    keep(out.idx(present[0]) ?? -1);
  });

  Deno.bench(`bytesDictCodec.encode ${num}`, () => {
    const [enc, est] = encodeStruct(codec, dict);
    if (est !== Status.Success || enc === undefined) throw new Error("encode");
    keep(enc.byteLength);
  });

  Deno.bench(`bytesDictCodec.decode ${num}`, () => {
    const [out, ost] = new Decoder(bytes).readStruct(codec);
    if (ost !== Status.Success || out === undefined) throw new Error("decode");
    keep(out.idx(present[0]) ?? -1);
  });
}

// 1mm entries, 16 bytes each. A handful of samples: each one builds a large map.
const million = 1_000_000;
const millionOpts = { n: 5, warmup: 1 };
const presentM = views(packIds(million, 1));
const absentM = views(packIds(million, 2));
const packedM = packIds(million, 1);
const [dictM, dst] = BytesDict.open(width, packedM);
if (dst !== Status.Success || dictM === undefined) {
  throw new Error("bytesdict 1mm setup");
}
const [bytesM, bst] = encodeStruct(codec, dictM);
if (bst !== Status.Success || bytesM === undefined) {
  throw new Error("bytesdict 1mm encode setup");
}

Deno.bench(`BytesDict.add ${million} new`, millionOpts, () => {
  const d = new BytesDict(width);
  let n = 0;
  for (let i = 0; i < million; i++) n += d.add(presentM[i]) ?? 0;
  keep(n);
});

Deno.bench(`BytesDict.add ${million} hit`, millionOpts, () => {
  let n = 0;
  for (let i = 0; i < million; i++) n += dictM.add(presentM[i]) ?? 0;
  keep(n);
});

Deno.bench(`BytesDict.idx ${million} hit`, millionOpts, () => {
  let n = 0;
  for (let i = 0; i < million; i++) {
    const x = dictM.idx(presentM[i]);
    if (x !== undefined) n += x;
  }
  keep(n);
});

Deno.bench(`BytesDict.idx ${million} miss`, millionOpts, () => {
  let n = 0;
  for (let i = 0; i < million; i++) {
    const x = dictM.idx(absentM[i]);
    if (x !== undefined) n += x;
  }
  keep(n);
});

Deno.bench(`BytesDict.get ${million}`, millionOpts, () => {
  let n = 0;
  for (let i = 0; i < million; i++) {
    const b = dictM.get(i);
    if (b !== undefined) n += b[0];
  }
  keep(n);
});

Deno.bench(`BytesDict.open ${million}`, millionOpts, () => {
  const [out, ost] = BytesDict.open(width, packedM);
  if (ost !== Status.Success || out === undefined) throw new Error("open");
  keep(out.idx(presentM[0]) ?? -1);
});

Deno.bench(`bytesDictCodec.encode ${million}`, millionOpts, () => {
  const [enc, est] = encodeStruct(codec, dictM);
  if (est !== Status.Success || enc === undefined) throw new Error("encode");
  keep(enc.byteLength);
});

Deno.bench(`bytesDictCodec.decode ${million}`, millionOpts, () => {
  const [out, ost] = new Decoder(bytesM).readStruct(codec);
  if (ost !== Status.Success || out === undefined) throw new Error("decode");
  keep(out.idx(presentM[0]) ?? -1);
});
