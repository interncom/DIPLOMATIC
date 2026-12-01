// Column stores fixed-width slots, and its codec stores them packed.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { colChunkBytes, Column } from "../../shared/blockpile/column.ts";
import { Decoder, encodeStruct } from "../../shared/codec.ts";
import { columnCodec } from "../../shared/codecs/column.ts";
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

Deno.test("Column add appends and set overwrites", () => {
  const col = new Column(2);
  const ab = new Uint8Array([0x0a, 0x0b]);
  const cd = new Uint8Array([0x0c, 0x0d]);
  assertEquals(must(col.add(ab)), 0);
  assertEquals(must(col.add(cd)), 1);
  assertEquals(must(col.add(new Uint8Array([0x0a, 0x0b]))), 2);
  assertEquals(col.add(new Uint8Array([0x0a])), [
    undefined,
    Status.InvalidParam,
  ]);
  assertEquals(must(col.set(1, new Uint8Array([0x01, 0x02]))), 1);
  assertEquals(col.set(3, cd), [undefined, Status.OutOfBounds]);
  assertEquals(col.set(1, new Uint8Array([0x01])), [
    undefined,
    Status.InvalidParam,
  ]);
  assertEquals(col.get(0), ab);
  assertEquals(col.get(1), new Uint8Array([0x01, 0x02]));
  assertEquals(col.get(2), new Uint8Array([0x0a, 0x0b]));
  assertEquals(col.get(3), undefined);
  assertEquals(col.get(-1), undefined);
  assertEquals(col.get(0.5), undefined);
  assertEquals(col.scan(new Uint8Array([0x0a, 0x0b])), [0, 2]);
  assertEquals(col.scan(new Uint8Array([0x01, 0x02])), [1]);
  assertEquals(col.scan(new Uint8Array([0x0a])), []);
  assertEquals(col.scan(new Uint8Array([0xff, 0xff])), []);
  assertEquals(
    col.bytes(),
    new Uint8Array([0x0a, 0x0b, 0x01, 0x02, 0x0a, 0x0b]),
  );

  // A later write to the input does not change the stored slot.
  ab[0] = 0xff;
  assertEquals(col.get(0), new Uint8Array([0x0a, 0x0b]));
});

Deno.test("Column add copies a view out of a larger buffer", () => {
  const col = new Column(2);
  const blob = new Uint8Array([9, 9, 1, 2, 9]);
  assertEquals(must(col.add(blob.subarray(2, 4))), 0);
  assertEquals(col.get(0), new Uint8Array([1, 2]));
  assertEquals(col.scan(new Uint8Array([1, 2])), [0]);
});

Deno.test("Column open keeps packed bytes, including high bytes", () => {
  const raw = new Uint8Array([
    0xff,
    0xff,
    0xff,
    0xff,
    0x00,
    0x00,
    0x00,
    0x80,
    0x01,
    0x00,
    0x00,
    0x00,
  ]);
  const col = must(Column.open(4, raw));
  assertEquals(col.scan(new Uint8Array([0xff, 0xff, 0xff, 0xff])), [0]);
  assertEquals(col.scan(new Uint8Array([0x00, 0x00, 0x00, 0x80])), [1]);
  assertEquals(col.scan(new Uint8Array([0x01, 0x00, 0x00, 0x00])), [2]);
  assertEquals(col.get(1), new Uint8Array([0x00, 0x00, 0x00, 0x80]));
  assertEquals(col.bytes(), raw);

  // A write through the open buffer shows up in the column.
  raw[0] = 0x10;
  assertEquals(col.get(0)?.[0], 0x10);
  assertEquals(must(col.set(2, new Uint8Array([9, 9, 9, 9]))), 2);
  assertEquals(raw[8], 9);

  const [odd, ost] = Column.open(2, new Uint8Array([0x0a]));
  assertEquals(ost, Status.InvalidMessage);
  assertEquals(odd, undefined);
  const [bad, bst] = Column.open(0, new Uint8Array());
  assertEquals(bst, Status.InvalidParam);
  assertEquals(bad, undefined);
});

Deno.test("Column scan finds a 1-byte value in every lane", () => {
  const aligned = must(Column.open(1, new Uint8Array([7, 0, 7, 0, 0xff])));
  assertEquals(aligned.scan(new Uint8Array([7])), [0, 2]);
  assertEquals(aligned.scan(new Uint8Array([0])), [1, 3]);
  assertEquals(aligned.scan(new Uint8Array([0xff])), [4]);
  assertEquals(aligned.scan(new Uint8Array([2])), []);

  const raw = new Uint8Array([0xaa, 1, 2, 3, 1, 0, 1, 4]);
  const col = must(Column.open(1, raw.subarray(1)));
  assertEquals(col.scan(new Uint8Array([1])), [0, 3, 5]);
  assertEquals(col.scan(new Uint8Array([4])), [6]);
  assertEquals(col.scan(new Uint8Array([9])), []);
});

Deno.test("Column scan walks an unaligned width-4 view", () => {
  const raw = new Uint8Array(9);
  raw.set([0xaa, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);
  const col = must(Column.open(4, raw.subarray(1)));
  assertEquals(col.scan(new Uint8Array([0x01, 0x02, 0x03, 0x04])), [0]);
  assertEquals(col.scan(new Uint8Array([0x05, 0x06, 0x07, 0x08])), [1]);
});

Deno.test("columnCodec is the packed slots", () => {
  const col = new Column(2);
  col.add(new Uint8Array([0x0a, 0x0b]));
  col.add(new Uint8Array([0x0c, 0x0d]));
  const codec = columnCodec(2);
  const bytes = must(encodeStruct(codec, col));
  assertEquals(bytes, new Uint8Array([0x0a, 0x0b, 0x0c, 0x0d]));
  const out = must(new Decoder(bytes).readStruct(codec));
  assertEquals(out.get(1), new Uint8Array([0x0c, 0x0d]));
  assertEquals(out.scan(new Uint8Array([0x0a, 0x0b])), [0]);
  assertEquals(out.bytes(), bytes);
  assertEquals(out.bytes().buffer === bytes.buffer, true);
});

Deno.test("columnCodec round-trips an empty column and a 4-byte slot", () => {
  const codec = columnCodec(4);
  const none = must(encodeStruct(codec, new Column(4)));
  assertEquals(none, new Uint8Array(0));
  const back = must(new Decoder(none).readStruct(codec));
  assertEquals(back.get(0), undefined);
  assertEquals(back.scan(new Uint8Array(4)), []);

  const slot = new Uint8Array([1, 2, 3, 4]);
  const col = new Column(4);
  assertEquals(must(col.add(slot)), 0);
  const bytes = must(encodeStruct(codec, col));
  assertEquals(bytes, slot);
  const out = must(new Decoder(bytes).readStruct(codec));
  assertEquals(out.get(0), slot);
  assertEquals(out.scan(slot), [0]);
});

Deno.test("columnCodec rejects a broken packing", () => {
  const codec = columnCodec(2);
  const [odd, ost] = new Decoder(new Uint8Array([0x0a])).readStruct(codec);
  assertEquals(ost, Status.InvalidMessage);
  assertEquals(odd, undefined);

  const [bad, bst] = new Decoder(new Uint8Array()).readStruct(columnCodec(0));
  assertEquals(bst, Status.InvalidParam);
  assertEquals(bad, undefined);

  const wide = new Column(4);
  const [w, wst] = encodeStruct(codec, wide);
  assertEquals(wst, Status.InvalidParam);
  assertEquals(w, undefined);
});

Deno.test("Column setNum extends through i and leaves the gap blank", () => {
  const col = new Column(4, 0xffffffff);
  assertEquals(must(col.setNum(1, 7)), 1);
  assertEquals(col.num, 2);
  assertEquals(col.getNum(0), 0xffffffff);
  assertEquals(col.get(0), new Uint8Array([0xff, 0xff, 0xff, 0xff]));
  assertEquals(col.getNum(1), 7);
  assertEquals(col.setNum(-1, 1), [undefined, Status.OutOfBounds]);
  assertEquals(col.setNum(0.5, 1), [undefined, Status.OutOfBounds]);
  assertEquals(col.setNum(0, -1), [undefined, Status.InvalidParam]);
  assertEquals(col.setNum(0, 0.5), [undefined, Status.InvalidParam]);
  assertEquals(col.getNum(0), 0xffffffff);
  assertEquals(new Column(2).setNum(0, 1), [undefined, Status.InvalidParam]);

  const times = new Column(8);
  assertEquals(must(times.setNum(0, 1_700_000_000_000)), 0);
  assertEquals(times.getNum(0), 1_700_000_000_000);
  assertEquals(must(times.setNum(0, Number.MAX_SAFE_INTEGER)), 0);
  assertEquals(times.getNum(0), Number.MAX_SAFE_INTEGER);
  assertEquals(must(times.setNum(2, 5)), 2);
  assertEquals(times.num, 3);
  assertEquals(times.getNum(1), 0);
  assertEquals(times.setNum(0, -1), [undefined, Status.InvalidParam]);
  assertEquals(times.setNum(4, Number.MAX_SAFE_INTEGER + 1), [
    undefined,
    Status.InvalidParam,
  ]);
  assertEquals(times.num, 3);
  assertEquals(times.getNum(3), undefined);

  const bytes = new Column(2);
  assertEquals(must(bytes.add(new Uint8Array([1, 2]))), 0);
  assertEquals(bytes.setNum(0, 1), [undefined, Status.InvalidParam]);
  assertEquals(bytes.getNum(0), undefined);
});

Deno.test("Column add grows without dropping earlier slots", () => {
  const col = new Column(2);
  for (let i = 0; i < 5; i++) {
    assertEquals(must(col.add(new Uint8Array([i, i + 1]))), i);
  }
  assertEquals(col.bytes().byteLength, 10);
  assertEquals(col.get(0), new Uint8Array([0, 1]));
  assertEquals(col.get(4), new Uint8Array([4, 5]));
  assertEquals(col.scan(new Uint8Array([2, 3])), [2]);
});

Deno.test("Column chunks packed slots at the chunk size", () => {
  const per = colChunkBytes / 8;
  const col = new Column(8);
  assertEquals(col.cover(per + 1), Status.Success);
  assertEquals(col.chunkCount, 2);
  assertEquals(col.chunkBytes(0)?.byteLength, colChunkBytes);
  assertEquals(col.chunkBytes(1)?.byteLength, 8);
  assertEquals(col.chunkOf(0), 0);
  assertEquals(col.chunkOf(per - 1), 0);
  assertEquals(col.chunkOf(per), 1);
  assertEquals(col.takeDirty(), [0, 1]);
  assertEquals(col.takeDirty(), []);
  assertEquals(col.setNum(0, 1), [0, Status.Success]);
  assertEquals(col.takeDirty(), [0]);
  assertEquals(col.setNum(0, 1), [0, Status.Success]);
  assertEquals(col.takeDirty(), []);
  const held = col.get(0);
  if (held === undefined) throw new Error("slot");
  assertEquals(col.set(0, new Uint8Array(held)), [0, Status.Success]);
  assertEquals(col.takeDirty(), []);

  // A chunk that already ends at num is left clean when the column grows past it.
  const exact = new Column(8);
  assertEquals(exact.cover(per), Status.Success);
  assertEquals(exact.takeDirty(), [0]);
  assertEquals(exact.cover(per + 1), Status.Success);
  assertEquals(exact.takeDirty(), [1]);
});
