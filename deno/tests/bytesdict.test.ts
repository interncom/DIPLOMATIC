// BytesDict indexes byte strings of any length, and its codec stores a directory.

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
  const dict = new BytesDict();
  const ab = new Uint8Array([0x0a, 0x0b]);
  const c = new Uint8Array([0x0c]);
  const empty = new Uint8Array(0);
  assertEquals(must(dict.add(ab)), 0);
  assertEquals(must(dict.add(c)), 1);
  assertEquals(must(dict.add(empty)), 2);
  assertEquals(must(dict.add(new Uint8Array([0x0a, 0x0b]))), 0);
  assertEquals(must(dict.add(new Uint8Array(0))), 2);
  assertEquals(dict.idx(c), 1);
  assertEquals(dict.idx(new Uint8Array([0x0a])), undefined);
  assertEquals(dict.idx(new Uint8Array([0x01, 0x02])), undefined);
  assertEquals(dict.num, 3);
  assertEquals(dict.len(0), 2);
  assertEquals(dict.len(1), 1);
  assertEquals(dict.len(2), 0);
  assertEquals(dict.len(3), undefined);
  assertEquals(dict.get(0), ab);
  assertEquals(dict.get(1), c);
  assertEquals(dict.get(2), empty);
  assertEquals(dict.get(-1), undefined);
  assertEquals(dict.get(0.5), undefined);
  assertEquals([...dict].map((b) => [...b]), [[0x0a, 0x0b], [0x0c], []]);
  assertEquals(dict.bytes(), new Uint8Array([0x0a, 0x0b, 0x0c]));

  // A later write to the input does not change the stored entry.
  ab[0] = 0xff;
  assertEquals(dict.get(0), new Uint8Array([0x0a, 0x0b]));
  assertEquals(dict.idx(new Uint8Array([0x0a, 0x0b])), 0);
});

Deno.test("BytesDict add copies a view out of a larger buffer", () => {
  const dict = new BytesDict();
  const blob = new Uint8Array([9, 9, 1, 2, 9]);
  assertEquals(must(dict.add(blob.subarray(2, 4))), 0);
  assertEquals(dict.idx(new Uint8Array([1, 2])), 0);
  assertEquals(dict.get(0), new Uint8Array([1, 2]));
  assertEquals(dict.len(0), 2);
});

Deno.test("BytesDict open indexes each span, including high bytes", () => {
  const raw = new Uint8Array([0x00, 0x80, 0x81, 0xff]);
  const dict = must(BytesDict.open([1, 2, 1], raw));
  assertEquals(dict.idx(new Uint8Array([0x00])), 0);
  assertEquals(dict.idx(new Uint8Array([0x80, 0x81])), 1);
  assertEquals(dict.idx(new Uint8Array([0xff])), 2);
  assertEquals(dict.get(1), new Uint8Array([0x80, 0x81]));
  assertEquals(dict.bytes(), raw);

  const [dup, dst] = BytesDict.open([1, 1], new Uint8Array([0x0a, 0x0a]));
  assertEquals(dst, Status.InvalidMessage);
  assertEquals(dup, undefined);
  const [short, sst] = BytesDict.open([2], new Uint8Array([0x0a]));
  assertEquals(sst, Status.InvalidMessage);
  assertEquals(short, undefined);
  const [extra, est] = BytesDict.open([1], new Uint8Array([0x0a, 0x0b]));
  assertEquals(est, Status.InvalidMessage);
  assertEquals(extra, undefined);
  const [neg, nst] = BytesDict.open([-1], new Uint8Array());
  assertEquals(nst, Status.InvalidMessage);
  assertEquals(neg, undefined);
  const hole: number[] = [];
  hole.length = 1;
  const [gap, gst] = BytesDict.open(hole, new Uint8Array(0));
  assertEquals(gst, Status.InvalidMessage);
  assertEquals(gap, undefined);
  const none = must(BytesDict.open([], new Uint8Array()));
  assertEquals(none.get(0), undefined);
  assertEquals(none.num, 0);
});

Deno.test("bytesDictCodec is a length directory then the entries", () => {
  const dict = new BytesDict();
  dict.add(new Uint8Array([0x0a, 0x0b]));
  dict.add(new Uint8Array([0x0c]));
  const codec = bytesDictCodec();
  const bytes = must(encodeStruct(codec, dict));
  assertEquals(bytes, new Uint8Array([0x02, 0x02, 0x01, 0x0a, 0x0b, 0x0c]));
  const out = must(new Decoder(bytes).readStruct(codec));
  assertEquals(out.idx(new Uint8Array([0x0c])), 1);
  assertEquals(out.get(0), new Uint8Array([0x0a, 0x0b]));
  assertEquals(out.len(1), 1);
  assertEquals(out.bytes(), new Uint8Array([0x0a, 0x0b, 0x0c]));
  assertEquals(out.bytes().buffer === bytes.buffer, true);
});

Deno.test("bytesDictCodec round-trips an empty dict and a 16-byte id", () => {
  const codec = bytesDictCodec();
  const none = must(encodeStruct(codec, new BytesDict()));
  assertEquals(none, new Uint8Array([0x00]));
  const back = must(new Decoder(none).readStruct(codec));
  assertEquals(back.get(0), undefined);
  assertEquals(back.num, 0);

  const id = new Uint8Array(16);
  for (let i = 0; i < 16; i++) id[i] = i + 1;
  const dict = new BytesDict();
  assertEquals(must(dict.add(id)), 0);
  const bytes = must(encodeStruct(codec, dict));
  assertEquals(bytes[0], 1);
  assertEquals(bytes[1], 16);
  assertEquals(bytes.subarray(2), id);
  const out = must(new Decoder(bytes).readStruct(codec));
  assertEquals(out.idx(id), 0);
  assertEquals(out.get(0), id);
  assertEquals(out.len(0), 16);
});

Deno.test("bytesDictCodec rejects a broken directory", () => {
  const codec = bytesDictCodec();
  const [cut, cst] = new Decoder(new Uint8Array([0x01])).readStruct(codec);
  assertEquals(cst, Status.InvalidMessage);
  assertEquals(cut, undefined);

  const [short, sst] = new Decoder(new Uint8Array([0x01, 0x02, 0x0a]))
    .readStruct(codec);
  assertEquals(sst, Status.OutOfBounds);
  assertEquals(short, undefined);

  const dup = new Uint8Array([0x02, 0x01, 0x01, 0x0a, 0x0a]);
  const [d, dst] = new Decoder(dup).readStruct(codec);
  assertEquals(dst, Status.InvalidMessage);
  assertEquals(d, undefined);
});

Deno.test("BytesDict add grows without dropping earlier entries", () => {
  const dict = new BytesDict();
  for (let i = 0; i < 5; i++) {
    const n = (i % 3) + 1;
    const b = new Uint8Array(n);
    b[0] = i;
    assertEquals(must(dict.add(b)), i);
  }
  assertEquals(dict.num, 5);
  assertEquals(dict.get(0), new Uint8Array([0]));
  assertEquals(dict.len(4), 2);
  assertEquals(dict.get(4), new Uint8Array([4, 0]));
  assertEquals(dict.idx(new Uint8Array([2, 0, 0])), 2);
});
