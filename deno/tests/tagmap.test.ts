// TagMap stores each tag as run lengths, and its codec stores those runs.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { blockSoftMaxLen } from "../../shared/blockpile/block.ts";
import {
  putU32,
  varU32Bytes,
  writeVarU32,
} from "../../shared/blockpile/bytes.ts";
import {
  tagMapEntMaxNum,
  tagMapTagsMaxNum,
} from "../../shared/blockpile/consts.ts";
import { StrDict } from "../../shared/blockpile/strdict.ts";
import { TagMap } from "../../shared/blockpile/tagmap.ts";
import { Decoder, encodeStruct } from "../../shared/codec.ts";
import { tagMapCodec } from "../../shared/codecs/tagmap.ts";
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

// codesOf reads the tag codes on ent i.
function codesOf(map: TagMap, i: number): number[] | undefined {
  const codes = map.getTags(i);
  if (codes === undefined) return undefined;
  return Array.from(codes);
}

// entsOf reads the ent indexes that carry tag code t.
function entsOf(map: TagMap, t: number): number[] | undefined {
  const ents = map.getEnts(t);
  if (ents === undefined) return undefined;
  return Array.from(ents);
}

// u32s writes each number as a little-endian u32.
function u32s(xs: number[]): Uint8Array {
  const raw = new Uint8Array(xs.length * 4);
  for (let i = 0; i < xs.length; i++) putU32(raw, i * 4, xs[i] ?? 0);
  return raw;
}

// packCodes writes codes as unsigned varints.
function packCodes(codes: number[]): Uint8Array {
  let n = 0;
  for (const c of codes) n += varU32Bytes(c);
  const raw = new Uint8Array(n);
  let off = 0;
  for (const c of codes) off += writeVarU32(raw, off, c);
  return raw;
}

Deno.test("TagMap setTags updates both sets", () => {
  const map = new TagMap();
  assertEquals(map.maxEnts, tagMapEntMaxNum);
  assertEquals(map.maxTags, tagMapTagsMaxNum);
  assertEquals(map.num, 0);
  assertEquals(must(map.setTags(0, [1, 2])), 0);
  assertEquals(must(map.setTags(1, [])), 1);
  assertEquals(must(map.setTags(2, [2, 0xffffffff])), 2);
  assertEquals(must(map.setTags(3, [1, 2])), 3);
  assertEquals(map.num, 4);
  assertEquals(codesOf(map, 0), [1, 2]);
  assertEquals(codesOf(map, 1), undefined);
  assertEquals(map.count(1), 0);
  assertEquals(codesOf(map, 2), [2, 0xffffffff]);
  assertEquals(map.getTags(4), undefined);
  assertEquals(map.getTags(-1), undefined);
  assertEquals(map.getTags(0.5), undefined);
  assertEquals(map.count(-1), undefined);
  assertEquals(map.count(0.5), undefined);
  assertEquals(entsOf(map, 1), [0, 3]);
  assertEquals(entsOf(map, 2), [0, 2, 3]);
  assertEquals(entsOf(map, 0xffffffff), [2]);
  assertEquals(map.getEnts(9), undefined);
  assertEquals(map.getEnts(-1), undefined);
  assertEquals(map.getEnts(1.5), undefined);

  // A repeated code is stored once.
  assertEquals(must(map.setTags(4, [4, 4, 5])), 4);
  assertEquals(codesOf(map, 4), [4, 5]);
  assertEquals(entsOf(map, 4), [4]);
  assertEquals(entsOf(map, 5), [4]);

  // A code has to be a u32. open is what turns a disk varint into a number.
  assertEquals(map.setTags(5, [-1, 1.5]), [undefined, Status.InvalidParam]);
  assertEquals(map.num, 5);
  assertEquals(map.getTags(5), undefined);
  assertEquals(map.getEnts(-1), undefined);
  assertEquals(map.getEnts(1.5), undefined);

  // Too many codes do not append. A full map does not either.
  const small = new TagMap(2, 2);
  assertEquals(small.setTags(0, [1, 2, 3]), [
    undefined,
    Status.VarLimitExceeded,
  ]);
  assertEquals(small.num, 0);
  assertEquals(must(small.setTags(0, [1])), 0);
  assertEquals(must(small.setTags(1, [2])), 1);
  assertEquals(small.setTags(2, [3]), [undefined, Status.VarLimitExceeded]);
  assertEquals(small.num, 2);
  assertEquals(small.getEnts(3), undefined);
  assertEquals(codesOf(small, 0), [1]);

  // setTags drops the ent from its old tags and records the new ones.
  assertEquals(must(map.setTags(3, [9])), 3);
  assertEquals(entsOf(map, 1), [0]);
  assertEquals(entsOf(map, 2), [0, 2]);
  assertEquals(entsOf(map, 9), [3]);
  assertEquals(codesOf(map, 3), [9]);
  assertEquals(must(map.setTags(3, [1])), 3);
  assertEquals(entsOf(map, 1), [0, 3]);
  assertEquals(map.getEnts(9), undefined);
  assertEquals(must(map.setTags(0, [])), 0);
  assertEquals(codesOf(map, 0), undefined);
  assertEquals(entsOf(map, 1), [3]);
  assertEquals(entsOf(map, 2), [2]);
  assertEquals(must(map.setTags(2, [2, 7, 7])), 2);
  assertEquals(codesOf(map, 2), [2, 7]);
  assertEquals(entsOf(map, 2), [2]);
  assertEquals(entsOf(map, 7), [2]);
  assertEquals(codesOf(map, 4), [4, 5]);

  assertEquals(map.setTags(-1, [1]), [undefined, Status.OutOfBounds]);
  assertEquals(map.setTags(0.5, [1]), [undefined, Status.OutOfBounds]);
  assertEquals(codesOf(map, 4), [4, 5]);
  assertEquals(entsOf(map, 4), [4]);

  // The default cap is one byte of tags. One more does not store.
  const wide = new TagMap();
  const many = new Array<number>(tagMapTagsMaxNum + 1);
  for (let i = 0; i < many.length; i++) many[i] = i;
  assertEquals(wide.setTags(0, many), [undefined, Status.VarLimitExceeded]);
  assertEquals(wide.num, 0);
  assertEquals(must(wide.setTags(0, many.slice(0, tagMapTagsMaxNum))), 0);
  assertEquals(wide.count(0), tagMapTagsMaxNum);
});

Deno.test("TagMap internTags drops blanks and maps names to codes", () => {
  const map = new TagMap(4, 2);
  const dict = new StrDict();
  assertEquals(must(map.internTags(["a", "", "b", "a", 1], dict)), [
    [0, 1],
    true,
  ]);
  assertEquals(dict.get(0), "a");
  assertEquals(dict.get(1), "b");
  assertEquals(must(map.internTags(["b", "a"], dict)), [[1, 0], false]);
  assertEquals(must(map.internTags("nope", dict)), [[], false]);
  assertEquals(map.internTags(["c", "d", "e"], dict), [
    undefined,
    Status.VarLimitExceeded,
  ]);
  assertEquals(dict.get(2), undefined);

  const full = new StrDict(blockSoftMaxLen, 1);
  assertEquals(must(full.add("a")), 0);
  assertEquals(map.internTags(["b"], full), [
    undefined,
    Status.VarLimitExceeded,
  ]);
  assertEquals(full.idx("b"), undefined);
});

Deno.test("TagMap setTags extends through a gap that has no tags", () => {
  const map = new TagMap();
  assertEquals(must(map.setTags(2, [3])), 2);
  assertEquals(map.num, 3);
  assertEquals(map.count(0), 0);
  assertEquals(map.count(1), 0);
  assertEquals(map.getTags(0), undefined);
  assertEquals(codesOf(map, 2), [3]);

  // A lower ent inserts into the packed codes. The higher ent stays.
  assertEquals(must(map.setTags(0, [1])), 0);
  assertEquals(codesOf(map, 0), [1]);
  assertEquals(codesOf(map, 2), [3]);
  assertEquals(entsOf(map, 1), [0]);
  assertEquals(entsOf(map, 3), [2]);
  const gap = must(TagMap.openBytes(map.bytes()));
  assertEquals(codesOf(gap, 0), [1]);
  assertEquals(gap.getTags(1), undefined);
  assertEquals(codesOf(gap, 2), [3]);
  assertEquals(must(map.setTags(1, [4])), 1);
  assertEquals(codesOf(map, 1), [4]);
  const mid = must(TagMap.openBytes(map.bytes()));
  assertEquals(codesOf(mid, 0), [1]);
  assertEquals(codesOf(mid, 1), [4]);
  assertEquals(codesOf(mid, 2), [3]);

  assertEquals(map.setTags(-1, [1]), [undefined, Status.OutOfBounds]);
  assertEquals(map.setTags(map.maxEnts, [1]), [
    undefined,
    Status.VarLimitExceeded,
  ]);
  assertEquals(map.num, 3);
});

Deno.test("TagMap open decodes varints and indexes a shared tag once per ent", () => {
  const raw = packCodes([5, 7, 5, 7, 5]);
  const map = must(TagMap.open([2, 0, 1, 2], raw));
  assertEquals(map.num, 4);
  assertEquals(map.count(0), 2);
  assertEquals(map.count(1), 0);
  assertEquals(codesOf(map, 0), [5, 7]);
  assertEquals(map.getTags(1), undefined);
  assertEquals(codesOf(map, 2), [5]);
  assertEquals(codesOf(map, 3), [5, 7]);
  assertEquals(entsOf(map, 5), [0, 2, 3]);
  assertEquals(entsOf(map, 7), [0, 3]);
  assertEquals(map.getEnts(1), undefined);
  const back = must(TagMap.openBytes(map.bytes()));
  assertEquals(codesOf(back, 0), [5, 7]);
  assertEquals(codesOf(back, 3), [5, 7]);
  assertEquals(entsOf(back, 5), [0, 2, 3]);

  // open copies the codes out, so a later write to raw leaves the maps alone.
  raw[0] = 9;
  assertEquals(codesOf(map, 0), [5, 7]);
  assertEquals(entsOf(map, 5), [0, 2, 3]);

  // A view that does not start at offset 0 still decodes.
  const body = packCodes([0x01020304, 0x800000ff]);
  const blob = new Uint8Array(body.byteLength + 1);
  blob[0] = 0xaa;
  blob.set(body, 1);
  const odd = must(TagMap.open([2], blob.subarray(1)));
  assertEquals(codesOf(odd, 0), [0x01020304, 0x800000ff]);
  assertEquals(entsOf(odd, 0x01020304), [0]);
  assertEquals(entsOf(odd, 0x800000ff), [0]);

  const [empty, est] = TagMap.open([], new Uint8Array(0));
  assertEquals(est, Status.Success);
  assertEquals(empty?.num, 0);
  assertEquals(empty?.getTags(0), undefined);

  const [short, sst] = TagMap.open([2], packCodes([1]));
  assertEquals(sst, Status.InvalidMessage);
  assertEquals(short, undefined);
  const [extra, xst] = TagMap.open([1], packCodes([1, 2]));
  assertEquals(xst, Status.InvalidMessage);
  assertEquals(extra, undefined);
  const [cut, cst0] = TagMap.open([1], new Uint8Array([0x80]));
  assertEquals(cst0, Status.InvalidMessage);
  assertEquals(cut, undefined);
  const [neg, nst] = TagMap.open([-1], new Uint8Array(0));
  assertEquals(nst, Status.InvalidMessage);
  assertEquals(neg, undefined);
  const [frac, fst] = TagMap.open([1.5], new Uint8Array(0));
  assertEquals(fst, Status.InvalidMessage);
  assertEquals(frac, undefined);
  const hole: number[] = [];
  hole[1] = 0;
  const [gap, gst] = TagMap.open(hole, new Uint8Array(0));
  assertEquals(gst, Status.InvalidMessage);
  assertEquals(gap, undefined);

  const [cap, cst] = TagMap.open([0, 0, 0], new Uint8Array(0), 2, 4);
  assertEquals(cst, Status.VarLimitExceeded);
  assertEquals(cap, undefined);
  const [wide, wst] = TagMap.open([3], packCodes([1, 2, 3]), 4, 2);
  assertEquals(wst, Status.VarLimitExceeded);
  assertEquals(wide, undefined);
  const none = must(TagMap.open([0], new Uint8Array(0), 4, 0));
  assertEquals(none.count(0), 0);
  const [over, ost] = TagMap.open([1], packCodes([1]), 4, 0);
  assertEquals(ost, Status.VarLimitExceeded);
  assertEquals(over, undefined);
});

Deno.test("TagMap setTags copies codes and a later setTags keeps the other ents", () => {
  const map = new TagMap();
  const codes = [3, 4];
  assertEquals(must(map.setTags(0, codes)), 0);
  codes[0] = 9;
  assertEquals(codesOf(map, 0), [3, 4]);
  assertEquals(must(map.setTags(1, [3])), 1);
  assertEquals(must(map.setTags(2, [8])), 2);

  assertEquals(must(map.setTags(0, [5, 5, 6])), 0);
  assertEquals(codesOf(map, 0), [5, 6]);
  assertEquals(codesOf(map, 1), [3]);
  assertEquals(codesOf(map, 2), [8]);
  assertEquals(entsOf(map, 3), [1]);
  assertEquals(map.getEnts(4), undefined);
  assertEquals(entsOf(map, 5), [0]);
  assertEquals(entsOf(map, 6), [0]);

  // Clearing the middle ent leaves the others.
  assertEquals(must(map.setTags(1, [])), 1);
  assertEquals(map.getTags(1), undefined);
  assertEquals(codesOf(map, 2), [8]);
  assertEquals(map.getEnts(3), undefined);
  assertEquals(entsOf(map, 8), [2]);
  const kept = must(TagMap.openBytes(map.bytes()));
  assertEquals(codesOf(kept, 0), [5, 6]);
  assertEquals(kept.getTags(1), undefined);
  assertEquals(codesOf(kept, 2), [8]);

  // A get set taken before setTags keeps the old codes.
  const held = map.getTags(2);
  if (held === undefined) throw new Error("missing");
  assertEquals(Array.from(held), [8]);
  assertEquals(must(map.setTags(2, [1])), 2);
  assertEquals(Array.from(held), [8]);
  assertEquals(codesOf(map, 2), [1]);
  assertEquals(map.getEnts(8), undefined);
  assertEquals(entsOf(map, 1), [2]);
});

Deno.test("tagMapCodec stores one run-length bitmap per tag", () => {
  const map = new TagMap();
  must(map.setTags(0, [1, 2]));
  must(map.setTags(1, []));
  must(map.setTags(2, [0x01020304]));
  const codec = tagMapCodec();
  const bytes = must(encodeStruct(codec, map));
  assertEquals(
    bytes,
    u32s([
      3,
      3,
      1,
      1,
      1,
      1,
      2,
      1,
      1,
      1,
      0x01020304,
      0,
      2,
      2,
      1,
    ]),
  );

  const out = must(new Decoder(bytes).readStruct(codec));
  assertEquals(out.num, 3);
  assertEquals(out.maxEnts, tagMapEntMaxNum);
  assertEquals(codesOf(out, 0), [1, 2]);
  assertEquals(out.getTags(1), undefined);
  assertEquals(codesOf(out, 2), [0x01020304]);
  assertEquals(entsOf(out, 1), [0]);
  assertEquals(entsOf(out, 2), [0]);
  assertEquals(entsOf(out, 0x01020304), [2]);
  assertEquals(
    TagMap.openBytes(bytes, tagMapEntMaxNum, tagMapTagsMaxNum, 4)[1],
    Status.InvalidMessage,
  );

  const empty = must(encodeStruct(codec, new TagMap()));
  assertEquals(empty, u32s([0, 0]));
  const back = must(new Decoder(empty).readStruct(codec));
  assertEquals(back.num, 0);
  assertEquals(back.getTags(0), undefined);

  // Each code is its own bitmap: code, phase, one run, length 1.
  const wide = new TagMap();
  const span = new Array<number>(128);
  for (let i = 0; i < span.length; i++) span[i] = i;
  must(wide.setTags(0, span));
  const packed = must(encodeStruct(codec, wide));
  assertEquals(packed.byteLength, 8 + 128 * 16);
  const again = must(new Decoder(packed).readStruct(codec));
  assertEquals(again.count(0), 128);
  assertEquals(entsOf(again, 0), [0]);
  assertEquals(entsOf(again, 127), [0]);
  assertEquals(again.getEnts(128), undefined);

  const [len, lenSt] = new Decoder(new Uint8Array(7)).readStruct(codec);
  assertEquals(lenSt, Status.InvalidMessage);
  assertEquals(len, undefined);
  const [cut, cutSt] = new Decoder(u32s([1, 1, 1])).readStruct(codec);
  assertEquals(cutSt, Status.InvalidMessage);
  assertEquals(cut, undefined);
  const extra = new Uint8Array(empty.byteLength + 1);
  extra.set(empty);
  const [tail, tailSt] = new Decoder(extra).readStruct(codec);
  assertEquals(tailSt, Status.ExtraBodyContent);
  assertEquals(tail, undefined);
  const [many, manySt] = new Decoder(u32s([3, 0])).readStruct(
    tagMapCodec(2, 4),
  );
  assertEquals(manySt, Status.VarLimitExceeded);
  assertEquals(many, undefined);
  const [tags, tagsSt] = new Decoder(u32s([
    1,
    3,
    1,
    1,
    1,
    1,
    2,
    1,
    1,
    1,
    3,
    1,
    1,
    1,
  ])).readStruct(tagMapCodec(4, 2));
  assertEquals(tagsSt, Status.VarLimitExceeded);
  assertEquals(tags, undefined);

  const grown = new TagMap(4, 4);
  must(grown.setTags(0, [1, 2, 3]));
  const [enc, est] = encodeStruct(tagMapCodec(4, 2), grown);
  assertEquals(est, Status.VarLimitExceeded);
  assertEquals(enc, undefined);
  const [ents, entsSt] = encodeStruct(tagMapCodec(0, 4), grown);
  assertEquals(entsSt, Status.VarLimitExceeded);
  assertEquals(ents, undefined);
});

Deno.test("TagMap writes one bitmap and skips an unchanged setTags", () => {
  const map = new TagMap();
  assertEquals(map.chunkCount, 0);
  assertEquals(map.takeDirty(), []);
  assertEquals(must(map.setTags(2, [2])), 2);
  assertEquals(map.num, 3);
  assertEquals(map.chunkCount, 1);
  assertEquals(map.chunkOf(0), 0);
  assertEquals(map.chunkOf(2), 0);
  assertEquals(map.chunkOf(3), undefined);
  assertEquals(map.takeDirty(), [0]);
  assertEquals(map.takeDirty(), []);

  // The same codes stay in place and leave the file clean.
  assertEquals(must(map.setTags(0, [1])), 0);
  assertEquals(map.takeDirty(), [0]);
  assertEquals(must(map.setTags(2, [1, 2])), 2);
  assertEquals(entsOf(map, 1), [0, 2]);
  assertEquals(map.takeDirty(), [0]);
  assertEquals(must(map.setTags(2, [2, 1])), 2);
  assertEquals(entsOf(map, 1), [0, 2]);
  assertEquals(map.takeDirty(), []);

  const file = must(map.writeChunk(0));
  const back = must(TagMap.openBytes(file));
  assertEquals(codesOf(back, 0), [1]);
  assertEquals(back.getTags(1), undefined);
  assertEquals(codesOf(back, 2), [1, 2]);
  assertEquals(map.writeChunk(1), [undefined, Status.InvalidParam]);
  assertEquals(map.writeChunk(-1), [undefined, Status.InvalidParam]);

  // Growing the map dirties the one file.
  const exact = new TagMap();
  assertEquals(must(exact.setTags(1, [])), 1);
  assertEquals(exact.chunkCount, 1);
  assertEquals(exact.takeDirty(), [0]);
  assertEquals(must(exact.writeChunk(0)).byteLength, 8);
  assertEquals(must(exact.setTags(2, [2])), 2);
  assertEquals(exact.takeDirty(), [0]);
  assertEquals(exact.writeChunk(1), [undefined, Status.InvalidParam]);
});
