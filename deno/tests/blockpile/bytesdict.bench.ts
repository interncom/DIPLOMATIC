// Benchmarks one BytesDict op on a 1mm dict, and open plus the codec for all 1mm.

import { BytesDict } from "../../../shared/blockpile/bytesdict.ts";
import { Decoder, encodeStruct } from "../../../shared/codec.ts";
import { bytesDictCodec } from "../../../shared/codecs/bytesdict.ts";
import { Status } from "../../../shared/consts.ts";

const width = 16;
const codec = bytesDictCodec();
const million = 1_000_000;
const bulkOpts = { n: 5, warmup: 1 };
const at = 123_456;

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

const packed = packIds(million, 1);
const lengths = new Array<number>(million).fill(width);
const hit = packed.subarray(at * width, at * width + width);
const miss = idAt(0, 2);
const [dict, dst] = BytesDict.open(lengths, packed);
if (dst !== Status.Success || dict === undefined) {
  throw new Error("bytesdict 1mm setup");
}
const [bytes, bst] = encodeStruct(codec, dict);
if (bst !== Status.Success || bytes === undefined) {
  throw new Error("bytesdict 1mm encode setup");
}

// fresh is the next new id. add copies it, so the buffer is reused.
let freshN = 0;
const fresh = new Uint8Array(width);
fresh[0] = 3;

Deno.bench("BytesDict.get", () => {
  const b = dict.get(at);
  if (b === undefined) throw new Error("get");
  keep(b[0]);
});

Deno.bench("BytesDict.idx hit", () => {
  const i = dict.idx(hit);
  if (i === undefined) throw new Error("idx");
  keep(i);
});

Deno.bench("BytesDict.idx miss", () => {
  if (dict.idx(miss) !== undefined) throw new Error("miss");
  keep(1);
});

Deno.bench("BytesDict.add hit", () => {
  const [i, st] = dict.add(hit);
  if (st !== Status.Success) throw new Error("add");
  keep(i);
});

Deno.bench(`BytesDict.open ${million}`, bulkOpts, () => {
  const [out, ost] = BytesDict.open(lengths, packed);
  if (ost !== Status.Success || out === undefined) throw new Error("open");
  keep(out.idx(hit) ?? -1);
});

Deno.bench(`bytesDictCodec.encode ${million}`, bulkOpts, () => {
  const [enc, est] = encodeStruct(codec, dict);
  if (est !== Status.Success || enc === undefined) throw new Error("encode");
  keep(enc.byteLength);
});

Deno.bench(`bytesDictCodec.decode ${million}`, bulkOpts, () => {
  const [out, ost] = new Decoder(bytes).readStruct(codec);
  if (ost !== Status.Success || out === undefined) throw new Error("decode");
  keep(out.idx(hit) ?? -1);
});

// add new runs last. Each call inserts one id, so the dict grows past 1mm.
Deno.bench("BytesDict.add new", () => {
  fresh[12] = freshN & 0xff;
  fresh[13] = (freshN >>> 8) & 0xff;
  fresh[14] = (freshN >>> 16) & 0xff;
  fresh[15] = (freshN >>> 24) & 0xff;
  freshN++;
  const [i, st] = dict.add(fresh);
  if (st !== Status.Success) throw new Error("add");
  keep(i);
});
