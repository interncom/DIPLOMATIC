// BytesDict indexes fixed-width bytes, and its codec stores them packed.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { BytesDict } from "../../shared/blockpile/bytesdict.ts";
import { Decoder, encodeStruct } from "../../shared/codec.ts";
import { bytesDictCodec } from "../../shared/codecs/bytesdict.ts";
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

Deno.test("BytesDict add assigns the next index and keeps a repeat", () => {
  const dict = new BytesDict(2);
  const ab = new Uint8Array([0x0a, 0x0b]);
  const cd = new Uint8Array([0x0c, 0x0d]);
  assertEquals(dict.add(ab), 0);
  assertEquals(dict.add(cd), 1);
  assertEquals(dict.add(new Uint8Array([0x0a, 0x0b])), 0);
  assertEquals(dict.add(new Uint8Array([0x0a])), undefined);
  assertEquals(dict.idx(cd), 1);
  assertEquals(dict.idx(new Uint8Array([0x01, 0x02])), undefined);
  assertEquals(dict.idx(new Uint8Array([0x0a])), undefined);
  assertEquals(dict.get(0), ab);
  assertEquals(dict.get(1), cd);
  assertEquals(dict.get(2), undefined);
  assertEquals(dict.get(-1), undefined);
  assertEquals([...dict].map((b) => [...b]), [[0x0a, 0x0b], [0x0c, 0x0d]]);
  assertEquals(dict.bytes(), new Uint8Array([0x0a, 0x0b, 0x0c, 0x0d]));

  // A later write to the input does not change the stored entry.
  ab[0] = 0xff;
  assertEquals(dict.get(0), new Uint8Array([0x0a, 0x0b]));
  assertEquals(dict.idx(new Uint8Array([0x0a, 0x0b])), 0);
});

Deno.test("BytesDict add copies a view out of a larger buffer", () => {
  const dict = new BytesDict(2);
  const blob = new Uint8Array([9, 9, 1, 2, 9]);
  assertEquals(dict.add(blob.subarray(2, 4)), 0);
  assertEquals(dict.idx(new Uint8Array([1, 2])), 0);
  assertEquals(dict.get(0), new Uint8Array([1, 2]));
});

Deno.test("BytesDict open indexes packed bytes, including high bytes", () => {
  const raw = new Uint8Array([0x00, 0x80, 0x81, 0xff]);
  const dict = must(BytesDict.open(1, raw));
  assertEquals(dict.idx(new Uint8Array([0x00])), 0);
  assertEquals(dict.idx(new Uint8Array([0x80])), 1);
  assertEquals(dict.idx(new Uint8Array([0x81])), 2);
  assertEquals(dict.idx(new Uint8Array([0xff])), 3);
  assertEquals(dict.get(1), new Uint8Array([0x80]));
  assertEquals(dict.bytes(), raw);

  const [dup, dst] = BytesDict.open(1, new Uint8Array([0x0a, 0x0a]));
  assertEquals(dst, Status.InvalidMessage);
  assertEquals(dup, undefined);
  const [odd, ost] = BytesDict.open(2, new Uint8Array([0x0a]));
  assertEquals(ost, Status.InvalidMessage);
  assertEquals(odd, undefined);
  const [bad, bst] = BytesDict.open(0, new Uint8Array());
  assertEquals(bst, Status.InvalidParam);
  assertEquals(bad, undefined);
});

Deno.test("bytesDictCodec is the packed entries", () => {
  const dict = new BytesDict(2);
  dict.add(new Uint8Array([0x0a, 0x0b]));
  dict.add(new Uint8Array([0x0c, 0x0d]));
  const codec = bytesDictCodec(2);
  const bytes = must(encodeStruct(codec, dict));
  assertEquals(bytes, new Uint8Array([0x0a, 0x0b, 0x0c, 0x0d]));
  const out = must(new Decoder(bytes).readStruct(codec));
  assertEquals(out.idx(new Uint8Array([0x0c, 0x0d])), 1);
  assertEquals(out.get(0), new Uint8Array([0x0a, 0x0b]));
  assertEquals(out.bytes(), bytes);
  assertEquals(out.bytes().buffer === bytes.buffer, true);
});

Deno.test("bytesDictCodec round-trips an empty dict and a 16-byte id", () => {
  const codec = bytesDictCodec(16);
  const none = must(encodeStruct(codec, new BytesDict(16)));
  assertEquals(none, new Uint8Array(0));
  const back = must(new Decoder(none).readStruct(codec));
  assertEquals(back.get(0), undefined);

  const id = new Uint8Array(16);
  for (let i = 0; i < 16; i++) id[i] = i + 1;
  const dict = new BytesDict(16);
  assertEquals(dict.add(id), 0);
  const bytes = must(encodeStruct(codec, dict));
  assertEquals(bytes, id);
  const out = must(new Decoder(bytes).readStruct(codec));
  assertEquals(out.idx(id), 0);
  assertEquals(out.get(0), id);
});

Deno.test("bytesDictCodec rejects a broken packing", () => {
  const codec = bytesDictCodec(2);
  const [odd, ost] = new Decoder(new Uint8Array([0x0a])).readStruct(codec);
  assertEquals(ost, Status.InvalidMessage);
  assertEquals(odd, undefined);

  const dup = new Uint8Array([0x0a, 0x0b, 0x0a, 0x0b]);
  const [d, dst] = new Decoder(dup).readStruct(codec);
  assertEquals(dst, Status.InvalidMessage);
  assertEquals(d, undefined);

  const [bad, bst] = new Decoder(new Uint8Array()).readStruct(
    bytesDictCodec(0),
  );
  assertEquals(bst, Status.InvalidParam);
  assertEquals(bad, undefined);

  const wide = new BytesDict(16);
  const [w, wst] = encodeStruct(codec, wide);
  assertEquals(wst, Status.InvalidParam);
  assertEquals(w, undefined);
});

Deno.test("BytesDict add grows without dropping earlier entries", () => {
  const dict = new BytesDict(2);
  for (let i = 0; i < 5; i++) {
    assertEquals(dict.add(new Uint8Array([i, i + 1])), i);
  }
  assertEquals(dict.bytes().byteLength, 10);
  assertEquals(dict.get(0), new Uint8Array([0, 1]));
  assertEquals(dict.get(4), new Uint8Array([4, 5]));
  assertEquals(dict.idx(new Uint8Array([2, 3])), 2);
});
