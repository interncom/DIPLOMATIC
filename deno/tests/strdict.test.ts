// StrDict indexes strings, and its codec round-trips that order.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { StrDict } from "../../shared/blockpile/strdict.ts";
import { Decoder, encodeStruct } from "../../shared/codec.ts";
import { strDictCodec, strDictStrMaxLen } from "../../shared/codecs/strdict.ts";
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

Deno.test("StrDict add assigns the next index and keeps a repeat", () => {
  const dict = new StrDict();
  assertEquals(dict.add("note"), 0);
  assertEquals(dict.add("task"), 1);
  assertEquals(dict.add("note"), 0);
  assertEquals(dict.add(""), 2);
  assertEquals(dict.add("list"), 3);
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

Deno.test("strDictCodec is a length directory then the string bytes", () => {
  const dict = new StrDict();
  dict.add("note");
  dict.add("task");
  const bytes = must(encodeStruct(strDictCodec, dict));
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
  const out = must(new Decoder(bytes).readStruct(strDictCodec));
  assertEquals(out.idx("note"), 0);
  assertEquals(out.idx("task"), 1);
  assertEquals(out.get(0), "note");
  assertEquals(out.get(1), "task");
  assertEquals(out.get(2), undefined);
});

Deno.test("strDictCodec round-trips an empty dict and an empty string", () => {
  const none = must(encodeStruct(strDictCodec, new StrDict()));
  assertEquals(none, new Uint8Array([0x00]));
  const back = must(new Decoder(none).readStruct(strDictCodec));
  assertEquals(back.get(0), undefined);

  const dict = new StrDict();
  dict.add("");
  dict.add("a");
  const bytes = must(encodeStruct(strDictCodec, dict));
  assertEquals(bytes, new Uint8Array([0x02, 0x00, 0x01, 0x61]));
  const out = must(new Decoder(bytes).readStruct(strDictCodec));
  assertEquals(out.get(0), "");
  assertEquals(out.get(1), "a");
});

Deno.test("strDictCodec pins a multibyte string", () => {
  const dict = new StrDict();
  dict.add("笔记");
  const bytes = must(encodeStruct(strDictCodec, dict));
  assertEquals(
    bytes,
    new Uint8Array([0x01, 0x06, 0xe7, 0xac, 0x94, 0xe8, 0xae, 0xb0]),
  );
  const out = must(new Decoder(bytes).readStruct(strDictCodec));
  assertEquals(out.get(0), "笔记");
});

Deno.test("strDictCodec measures the cap in UTF-8 bytes", () => {
  const mid = new StrDict();
  mid.add("a".repeat(128));
  const midBytes = must(encodeStruct(strDictCodec, mid));
  assertEquals(midBytes.subarray(0, 3), new Uint8Array([0x01, 0x80, 0x01]));
  assertEquals(midBytes.byteLength, 131);

  const fit = new StrDict();
  fit.add("a".repeat(strDictStrMaxLen));
  const bytes = must(encodeStruct(strDictCodec, fit));
  // Count 1, then strDictStrMaxLen as 90 4e.
  assertEquals(bytes.subarray(0, 3), new Uint8Array([0x01, 0x90, 0x4e]));
  assertEquals(bytes.byteLength, strDictStrMaxLen + 3);
  const out = must(new Decoder(bytes).readStruct(strDictCodec));
  assertEquals(out.get(0), "a".repeat(strDictStrMaxLen));

  // é is two UTF-8 bytes, so this passes a code-unit check and fails the byte cap.
  const wide = new StrDict();
  wide.add("é".repeat(Math.floor(strDictStrMaxLen / 2) + 1));
  const [over, ost] = encodeStruct(strDictCodec, wide);
  assertEquals(ost, Status.VarLimitExceeded);
  assertEquals(over, undefined);

  const ascii = new StrDict();
  ascii.add("a".repeat(strDictStrMaxLen + 1));
  const [long, lst] = encodeStruct(strDictCodec, ascii);
  assertEquals(lst, Status.VarLimitExceeded);
  assertEquals(long, undefined);

  // Count 1, length 10001 (91 4e), then that many bytes. Past the string cap.
  const past = new Uint8Array(strDictStrMaxLen + 4);
  past[0] = 0x01;
  past[1] = 0x91;
  past[2] = 0x4e;
  const [p, pst] = new Decoder(past).readStruct(strDictCodec);
  assertEquals(pst, Status.VarLimitExceeded);
  assertEquals(p, undefined);
});

Deno.test("strDictCodec rejects a broken directory", () => {
  const dup = new Uint8Array([0x02, 0x01, 0x01, 0x61, 0x61]);
  const [d, dst] = new Decoder(dup).readStruct(strDictCodec);
  assertEquals(dst, Status.InvalidMessage);
  assertEquals(d, undefined);

  const trunc = new Uint8Array([0x01, 0x02, 0x61]);
  const [t, tst] = new Decoder(trunc).readStruct(strDictCodec);
  assertEquals(tst, Status.OutOfBounds);
  assertEquals(t, undefined);
});
