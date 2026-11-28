// Benchmarks one TagMap getTags, getEnts, and setTags on 1mm ents, plus open and the codec.
// Each tagged ent carries 4 codes drawn from 256 shared tags.
// The 20% set tags every fifth ent and leaves the rest empty.

import { varU32Bytes, writeVarU32 } from "../../../shared/blockpile/bytes.ts";
import { TagMap } from "../../../shared/blockpile/tagmap.ts";
import { Decoder, encodeStruct } from "../../../shared/codec.ts";
import { tagMapCodec } from "../../../shared/codecs/tagmap.ts";
import { Status } from "../../../shared/consts.ts";

const million = 1_000_000;
const per = 4;
const groups = 64;
const codec = tagMapCodec();
const bulkOpts = { n: 5, warmup: 1 };
const at = 123_456;

let sink = 0;

// keep folds n into sink so the result stays live.
function keep(n: number) {
  sink = (sink + n) | 0;
}

// quad is four shared tag codes for bucket.
function quad(bucket: number): number[] {
  return [bucket, bucket + groups, bucket + groups * 2, bucket + groups * 3];
}

// pack fills num ents with unsigned-varint tag codes.
// has(i) reports whether ent i carries four codes.
function pack(
  num: number,
  has: (i: number) => boolean,
): { counts: Uint32Array; raw: Uint8Array } {
  const counts = new Uint32Array(num);
  let bytes = 0;
  for (let i = 0; i < num; i++) {
    if (!has(i)) continue;
    counts[i] = per;
    const base = i % groups;
    bytes += varU32Bytes(base);
    bytes += varU32Bytes(base + groups);
    bytes += varU32Bytes(base + groups * 2);
    bytes += varU32Bytes(base + groups * 3);
  }
  const raw = new Uint8Array(bytes);
  let off = 0;
  for (let i = 0; i < num; i++) {
    if (counts[i] === 0) continue;
    const base = i % groups;
    off += writeVarU32(raw, off, base);
    off += writeVarU32(raw, off, base + groups);
    off += writeVarU32(raw, off, base + groups * 2);
    off += writeVarU32(raw, off, base + groups * 3);
  }
  if (off !== raw.length) throw new Error("pack");
  return { counts, raw };
}

// benches times getTags, getEnts, setTags, open, and the codec on one packed map.
// label is the bench-name suffix. ent is the ent those point ops use.
// hitLen is how many ents carry tag code 0.
function benches(
  label: string,
  counts: Uint32Array,
  raw: Uint8Array,
  ent: number,
  hitLen: number,
) {
  const [map, mst] = TagMap.open(counts, raw);
  if (mst !== Status.Success || map === undefined) {
    throw new Error("tagmap setup");
  }
  const hit = map.getEnts(0);
  const head = hit?.values().next().value;
  if (hit === undefined || hit.length !== hitLen || head !== 0) {
    throw new Error("tagmap ents setup");
  }
  const codes = map.getTags(ent);
  const first = codes?.values().next().value;
  if (codes === undefined || first !== ent % groups) {
    throw new Error("tagmap get setup");
  }
  const [bytes, bst] = encodeStruct(codec, map);
  if (bst !== Status.Success || bytes === undefined) {
    throw new Error("tagmap encode setup");
  }

  const here = quad(ent % groups);
  const there = quad((ent % groups + 1) % groups);
  let phase = 0;

  // addMap has room for the timed appends past the loaded ents.
  const [addMap, ast] = TagMap.open(counts, raw, 20_000_000);
  if (ast !== Status.Success || addMap === undefined) {
    throw new Error("tagmap append setup");
  }
  const [, padSt] = addMap.setTags(addMap.num, [0, 1]);
  if (padSt !== Status.Success) throw new Error("tagmap append pad");
  let fresh = 0;

  Deno.bench(`TagMap.getTags${label}`, () => {
    const tags = map.getTags(ent);
    const t = tags?.values().next().value;
    if (t === undefined) throw new Error("get");
    keep(t);
  });

  Deno.bench(`TagMap.getEnts hit${label}`, () => {
    const list = map.getEnts(0);
    if (list === undefined) throw new Error("ents");
    keep(list.length);
  });

  Deno.bench(`TagMap.getEnts miss${label}`, () => {
    if (map.getEnts(1000) !== undefined) throw new Error("miss");
    keep(1);
  });

  Deno.bench(`tagMapCodec.encode ${million}x${per}${label}`, bulkOpts, () => {
    const [enc, est] = encodeStruct(codec, map);
    if (est !== Status.Success || enc === undefined) throw new Error("encode");
    keep(enc.byteLength);
  });

  Deno.bench(`tagMapCodec.decode ${million}x${per}${label}`, bulkOpts, () => {
    const [out, ost] = new Decoder(bytes).readStruct(codec);
    if (ost !== Status.Success || out === undefined) throw new Error("decode");
    keep(out.num);
  });

  Deno.bench(`TagMap.open ${million}x${per}${label}`, bulkOpts, () => {
    const [out, ost] = TagMap.open(counts, raw);
    if (ost !== Status.Success || out === undefined) throw new Error("open");
    keep(out.num);
  });

  Deno.bench(`TagMap.setTags${label}`, () => {
    const next = phase === 0 ? there : here;
    phase ^= 1;
    const [i, st] = map.setTags(ent, next);
    if (st !== Status.Success) throw new Error("setTags");
    keep(i);
  });

  Deno.bench(`TagMap.setTags append${label}`, () => {
    const [i, st] = addMap.setTags(addMap.num, [
      fresh % groups,
      (fresh % groups) + groups,
    ]);
    if (st !== Status.Success) throw new Error("append");
    keep(i);
    fresh++;
  });
}

const full = pack(million, () => true);
benches("", full.counts, full.raw, at, million / groups);

// 123455 is the tagged ent at or below `at`. Tag 0 hits every 320th ent.
const sparseAt = at - (at % 5);
const sparse = pack(million, (i) => i % 5 === 0);
benches(" 20%", sparse.counts, sparse.raw, sparseAt, million / (groups * 5));
