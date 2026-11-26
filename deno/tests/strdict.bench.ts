// Benchmarks StrDict lookups and the varstring codec.

import { StrDict } from "../../shared/blockpile/strdict.ts";
import { Decoder, encodeStruct } from "../../shared/codec.ts";
import { strDictCodec } from "../../shared/codecs/strdict.ts";
import { Status } from "../../shared/consts.ts";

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

const sizes = [32, 256];

for (const num of sizes) {
  const present = strings(num, "s");
  const absent = strings(num, "m");
  const dict = fill(present);
  const [bytes, st] = encodeStruct(strDictCodec, dict);
  if (st !== Status.Success || bytes === undefined) {
    throw new Error("strdict bench setup");
  }

  Deno.bench(`StrDict.add ${num} new`, () => {
    const d = new StrDict();
    let n = 0;
    for (let i = 0; i < num; i++) n += d.add(present[i]);
    keep(n);
  });

  Deno.bench(`StrDict.add ${num} hit`, () => {
    let n = 0;
    for (let i = 0; i < num; i++) n += dict.add(present[i]);
    keep(n);
  });

  Deno.bench(`StrDict.idx ${num} hit`, () => {
    let n = 0;
    for (let i = 0; i < num; i++) {
      const x = dict.idx(present[i]);
      if (x !== undefined) n += x;
    }
    keep(n);
  });

  Deno.bench(`StrDict.idx ${num} miss`, () => {
    let n = 0;
    for (let i = 0; i < num; i++) {
      const x = dict.idx(absent[i]);
      if (x !== undefined) n += x;
    }
    keep(n);
  });

  Deno.bench(`StrDict.get ${num}`, () => {
    let n = 0;
    for (let i = 0; i < num; i++) {
      const s = dict.get(i);
      if (s !== undefined) n += s.length;
    }
    keep(n);
  });

  Deno.bench(`strDictCodec.encode ${num}`, () => {
    const [enc, est] = encodeStruct(strDictCodec, dict);
    if (est !== Status.Success || enc === undefined) {
      throw new Error("encode");
    }
    keep(enc.byteLength);
  });

  Deno.bench(`strDictCodec.decode ${num}`, () => {
    const [out, ost] = new Decoder(bytes).readStruct(strDictCodec);
    if (ost !== Status.Success || out === undefined) {
      throw new Error("decode");
    }
    keep(out.idx(present[0]) ?? -1);
  });
}
