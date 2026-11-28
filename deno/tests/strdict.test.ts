// StrDict indexes strings. The block codec writes a length directory then the bytes.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { blockSoftMaxLen } from "../../shared/blockpile/block.ts";
import {
  StrDict,
  strDictMaxNum,
  strDictStrMaxLen,
} from "../../shared/blockpile/strdict.ts";
import { Decoder, encodeStruct } from "../../shared/codec.ts";
import { blockCodec } from "../../shared/codecs/block.ts";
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

const codec = blockCodec(blockSoftMaxLen, strDictMaxNum);

// reload decodes a block encoding and indexes those strings.
function reload(bytes: Uint8Array): StrDict {
  const block = must(new Decoder(bytes).readStruct(codec));
  const lengths: number[] = [];
  const parts: Uint8Array[] = [];
  let sum = 0;
  for (let i = 0; i < block.num; i++) {
    const n = block.len(i);
    if (n === undefined) throw new Error("reload");
    lengths.push(n);
    const entry = block.get(i);
    if (entry === undefined) continue;
    parts.push(entry);
    sum += n;
  }
  const raw = new Uint8Array(sum);
  let off = 0;
  for (const entry of parts) {
    raw.set(entry, off);
    off += entry.byteLength;
  }
  return must(StrDict.open(lengths, raw, block.soft, block.maxEntries));
}

Deno.test("StrDict add assigns the next index and keeps a repeat", () => {
  const dict = new StrDict();
  assertEquals(dict.block.maxEntries, strDictMaxNum);
  assertEquals(must(dict.add("note")), 0);
  assertEquals(must(dict.add("task")), 1);
  assertEquals(must(dict.add("note")), 0);
  assertEquals(must(dict.add("")), 2);
  assertEquals(must(dict.add("list")), 3);
  assertEquals(dict.idx("task"), 1);
  assertEquals(dict.idx("missing"), undefined);
  assertEquals(dict.get(0), "note");
  assertEquals(dict.get(2), "");
  assertEquals(dict.get(3), "list");
  assertEquals(dict.get(4), undefined);
  assertEquals(dict.get(-1), undefined);
  assertEquals([...dict], ["note", "task", "", "list"]);
  assertEquals([...new StrDict()], []);
});

Deno.test("blockCodec writes a StrDict block as lengths then bytes", () => {
  const dict = new StrDict();
  dict.add("note");
  dict.add("task");
  const bytes = must(encodeStruct(codec, dict.block));
  assertEquals(
    bytes,
    new Uint8Array([
      0x02,
      0x04,
      0x04,
      0x6e,
      0x6f,
      0x74,
      0x65,
      0x74,
      0x61,
      0x73,
      0x6b,
    ]),
  );
  const out = reload(bytes);
  assertEquals(out.idx("note"), 0);
  assertEquals(out.idx("task"), 1);
  assertEquals(out.get(0), "note");
  assertEquals(out.get(1), "task");
  assertEquals(out.get(2), undefined);
});

Deno.test("blockCodec round-trips an empty block and an empty string", () => {
  const none = must(encodeStruct(codec, new StrDict().block));
  assertEquals(none, new Uint8Array([0x00]));
  const back = reload(none);
  assertEquals(back.get(0), undefined);

  const dict = new StrDict();
  dict.add("");
  dict.add("a");
  const bytes = must(encodeStruct(codec, dict.block));
  assertEquals(bytes, new Uint8Array([0x02, 0x00, 0x01, 0x61]));
  const out = reload(bytes);
  assertEquals(out.get(0), "");
  assertEquals(out.get(1), "a");
});

Deno.test("blockCodec pins a multibyte string", () => {
  const dict = new StrDict();
  dict.add("笔记");
  const bytes = must(encodeStruct(codec, dict.block));
  assertEquals(
    bytes,
    new Uint8Array([0x01, 0x06, 0xe7, 0xac, 0x94, 0xe8, 0xae, 0xb0]),
  );
  const out = reload(bytes);
  assertEquals(out.get(0), "笔记");
});

Deno.test("StrDict measures the cap in UTF-8 bytes", () => {
  const mid = new StrDict();
  mid.add("a".repeat(128));
  const midBytes = must(encodeStruct(codec, mid.block));
  assertEquals(midBytes.subarray(0, 3), new Uint8Array([0x01, 0x80, 0x01]));
  assertEquals(midBytes.byteLength, 131);

  const fit = new StrDict();
  fit.add("a".repeat(strDictStrMaxLen));
  const bytes = must(encodeStruct(codec, fit.block));
  // Count 1, then strDictStrMaxLen as 90 4e.
  assertEquals(bytes.subarray(0, 3), new Uint8Array([0x01, 0x90, 0x4e]));
  assertEquals(bytes.byteLength, strDictStrMaxLen + 3);
  const out = reload(bytes);
  assertEquals(out.get(0), "a".repeat(strDictStrMaxLen));

  // é is two UTF-8 bytes, so this passes a code-unit check and fails the byte cap.
  const wide = new StrDict();
  const tooWide = "é".repeat(Math.floor(strDictStrMaxLen / 2) + 1);
  assertEquals(wide.add(tooWide), [undefined, Status.VarLimitExceeded]);
  assertEquals(wide.idx(tooWide), undefined);

  const ascii = new StrDict();
  assertEquals(ascii.add("a".repeat(strDictStrMaxLen + 1)), [
    undefined,
    Status.VarLimitExceeded,
  ]);

  const past = new Uint8Array(strDictStrMaxLen + 1);
  const [p, pst] = StrDict.open([strDictStrMaxLen + 1], past);
  assertEquals(pst, Status.VarLimitExceeded);
  assertEquals(p, undefined);
});

Deno.test("StrDict.open rejects a duplicate and a short body", () => {
  const [d, dst] = StrDict.open([1, 1], new Uint8Array([0x61, 0x61]));
  assertEquals(dst, Status.InvalidMessage);
  assertEquals(d, undefined);

  const trunc = new Uint8Array([0x01, 0x02, 0x61]);
  const [t, tst] = new Decoder(trunc).readStruct(codec);
  assertEquals(tst, Status.OutOfBounds);
  assertEquals(t, undefined);
});
