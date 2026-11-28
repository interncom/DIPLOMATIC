// Benchmarks one StrDict op on a 1mm dict, and open plus the block codec for all 1mm.

import { blockSoftMaxLen } from "../../../shared/blockpile/block.ts";
import { StrDict, strDictMaxNum } from "../../../shared/blockpile/strdict.ts";
import { Decoder, encodeStruct } from "../../../shared/codec.ts";
import { blockCodec } from "../../../shared/codecs/block.ts";
import { Status } from "../../../shared/consts.ts";

const million = 1_000_000;
const bulkOpts = { n: 5, warmup: 1 };
const at = 123_456;

let sink = 0;

// keep folds n into sink so the lookup result stays live.
function keep(n: number) {
  sink = (sink + n) | 0;
}

// strings returns num prefixed strings.
function strings(num: number, prefix: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < num; i++) out.push(prefix + i);
  return out;
}

// fill inserts each string and returns the dict.
function fill(strs: string[], maxEntries: number): StrDict {
  const dict = new StrDict(blockSoftMaxLen, maxEntries);
  for (const s of strs) {
    const [, st] = dict.add(s);
    if (st !== Status.Success) throw new Error("fill");
  }
  return dict;
}

// pack joins block entries into the lengths and raw that open takes.
function pack(src: StrDict): { lengths: number[]; raw: Uint8Array } {
  const lengths: number[] = [];
  const parts: Uint8Array[] = [];
  let sum = 0;
  for (let i = 0; i < src.block.num; i++) {
    const n = src.block.len(i);
    if (n === undefined) throw new Error("pack");
    lengths.push(n);
    const entry = src.block.get(i);
    if (entry === undefined) continue;
    parts.push(entry);
    sum += n;
  }
  const raw = new Uint8Array(sum);
  let off = 0;
  for (const part of parts) {
    raw.set(part, off);
    off += part.byteLength;
  }
  return { lengths, raw };
}

const codec = blockCodec(blockSoftMaxLen, strDictMaxNum);
const present = strings(million, "s");
// add new repeats for about 500ms, so the block needs room past the loaded strings.
const dict = fill(present, million * 4);
const hit = present[at];
if (hit === undefined) throw new Error("strdict setup");
const miss = "missing";
const [bytes, st] = encodeStruct(codec, dict.block);
if (st !== Status.Success || bytes === undefined) {
  throw new Error("strdict bench setup");
}
const packed = pack(dict);

Deno.bench("StrDict.get", () => {
  const s = dict.get(at);
  if (s === undefined) throw new Error("get");
  keep(s.length);
});

Deno.bench("StrDict.idx hit", () => {
  const i = dict.idx(hit);
  if (i === undefined) throw new Error("idx");
  keep(i);
});

Deno.bench("StrDict.idx miss", () => {
  if (dict.idx(miss) !== undefined) throw new Error("miss");
  keep(1);
});

Deno.bench("StrDict.add hit", () => {
  const [i, st] = dict.add(hit);
  if (st !== Status.Success) throw new Error("add");
  keep(i);
});

Deno.bench(`blockCodec.encode ${million} strs`, bulkOpts, () => {
  const [enc, est] = encodeStruct(codec, dict.block);
  if (est !== Status.Success || enc === undefined) throw new Error("encode");
  keep(enc.byteLength);
});

Deno.bench(`blockCodec.decode ${million} strs`, bulkOpts, () => {
  const [out, ost] = new Decoder(bytes).readStruct(codec);
  if (ost !== Status.Success || out === undefined) throw new Error("decode");
  keep(out.num);
});

Deno.bench(`StrDict.open ${million}`, bulkOpts, () => {
  const [out, ost] = StrDict.open(packed.lengths, packed.raw);
  if (ost !== Status.Success || out === undefined) throw new Error("open");
  const i = out.idx(hit);
  if (i === undefined) throw new Error("open idx");
  keep(i);
});

// add new runs last. Each call builds one string and inserts it.
let freshN = 0;
Deno.bench("StrDict.add new", () => {
  const [i, st] = dict.add("n" + freshN);
  if (st !== Status.Success) throw new Error("add");
  keep(i);
  freshN++;
});
