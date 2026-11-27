// Benchmarks one StrDict op on a 1mm dict, and the directory codec for all 1mm.

import { StrDict } from "../../../shared/blockpile/strdict.ts";
import { Decoder, encodeStruct } from "../../../shared/codec.ts";
import { strDictCodec } from "../../../shared/codecs/strdict.ts";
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
function fill(strs: string[]): StrDict {
  const dict = new StrDict();
  for (const s of strs) dict.add(s);
  return dict;
}

const present = strings(million, "s");
const dict = fill(present);
const hit = present[at];
if (hit === undefined) throw new Error("strdict setup");
const miss = "missing";
const [bytes, st] = encodeStruct(strDictCodec, dict);
if (st !== Status.Success || bytes === undefined) {
  throw new Error("strdict bench setup");
}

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
  keep(dict.add(hit));
});

Deno.bench(`strDictCodec.encode ${million}`, bulkOpts, () => {
  const [enc, est] = encodeStruct(strDictCodec, dict);
  if (est !== Status.Success || enc === undefined) throw new Error("encode");
  keep(enc.byteLength);
});

Deno.bench(`strDictCodec.decode ${million}`, bulkOpts, () => {
  const [out, ost] = new Decoder(bytes).readStruct(strDictCodec);
  if (ost !== Status.Success || out === undefined) throw new Error("decode");
  keep(out.idx(hit) ?? -1);
});

// add new runs last. Each call builds one string and inserts it.
let freshN = 0;
Deno.bench("StrDict.add new", () => {
  keep(dict.add("n" + freshN));
  freshN++;
});
