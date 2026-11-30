// bytes checks the unsigned integer and word helpers.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  eqAt,
  putU32,
  putU64,
  putWidth,
  readU32,
  readU64,
  readUvar,
  readVarU32,
  readWidth,
  scanWords,
  uvar,
  varU32Bytes,
  varU32MaxBytes,
  word4,
  words4,
  writeVarU32,
} from "../../shared/blockpile/bytes.ts";

Deno.test("u32 varints round-trip and reject a bad encoding", () => {
  assertEquals(varU32MaxBytes, 5);
  const edges = [0, 0x7f, 0x80, 0x3fff, 0x4000, 0x1fffff, 0x200000];
  edges.push(0x0fffffff, 0x10000000, 0xffffffff);
  const sizes = [1, 1, 2, 2, 3, 3, 4, 4, 5, 5];
  for (let i = 0; i < edges.length; i++) {
    const n = edges[i] ?? 0;
    assertEquals(varU32Bytes(n), sizes[i]);
    const buf = new Uint8Array(8);
    buf.fill(0xee);
    const wrote = writeVarU32(buf, 2, n);
    assertEquals(wrote, sizes[i]);
    assertEquals(buf[0], 0xee);
    assertEquals(buf[1], 0xee);
    uvar[0] = 1;
    const next = readVarU32(buf, 2);
    assertEquals(next, 2 + wrote);
    assertEquals(uvar[0], n);
  }

  // A u32 truncation of -1 is the same encoding as 0xffffffff.
  assertEquals(varU32Bytes(-1), 5);
  const neg = new Uint8Array(5);
  const full = new Uint8Array(5);
  writeVarU32(neg, 0, -1);
  writeVarU32(full, 0, 0xffffffff);
  assertEquals(Array.from(neg), Array.from(full));

  // A short continuation, five continuation bytes, and a value past a u32 fail.
  // A failure leaves the last good uvar in place.
  uvar[0] = 7;
  assertEquals(readVarU32(new Uint8Array([0x80]), 0), -1);
  assertEquals(readVarU32(new Uint8Array(0), 0), -1);
  assertEquals(
    readVarU32(new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80]), 0),
    -1,
  );
  assertEquals(
    readVarU32(new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x10]), 0),
    -1,
  );
  assertEquals(uvar[0], 7);
});

Deno.test("readUvar reads a longer varint and stops at eight bytes", () => {
  const buf = new Uint8Array(4);
  writeVarU32(buf, 1, 128);
  uvar[0] = 3;
  assertEquals(readUvar(buf, 1), 3);
  assertEquals(uvar[0], 128);

  // 1 * 128^7 is 2^49, still an exact integer, and it fills eight bytes.
  const wide = new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]);
  assertEquals(readUvar(wide, 0), 8);
  assertEquals(uvar[0], 2 ** 49);

  // A ninth byte is over the limit. The previous value stays.
  const over = new Uint8Array(9);
  over.fill(0x80);
  assertEquals(readUvar(over, 0), -1);
  assertEquals(readUvar(new Uint8Array([0x80]), 0), -1);
  assertEquals(uvar[0], 2 ** 49);
});

Deno.test("fixed-width reads and writes round-trip", () => {
  const buf = new Uint8Array(12);
  putU32(buf, 1, 0x01020304);
  assertEquals(readU32(buf, 1), 0x01020304);
  assertEquals(buf[0], 0);
  putU32(buf, 1, 0xffffffff);
  assertEquals(readU32(buf, 1), 0xffffffff);
  assertEquals(readU32(new Uint8Array([0x34, 0x12]), 0), 0x1234);

  putU64(buf, 2, 0x100000002);
  assertEquals(readU64(buf, 2), 0x100000002);
  assertEquals(buf[1], 0xff);
  putU64(buf, 2, Number.MAX_SAFE_INTEGER);
  assertEquals(readU64(buf, 2), Number.MAX_SAFE_INTEGER);

  const wide = new Uint8Array(4);
  wide.fill(0xaa);
  putWidth(wide, 1, 0x0201, 2);
  assertEquals(Array.from(wide), [0xaa, 0x01, 0x02, 0xaa]);
  assertEquals(readWidth(wide, 1, 2), 0x0201);
  assertEquals(readWidth(wide, 1, 1), 0x01);
  putWidth(wide, 0, 0, 0);
  assertEquals(Array.from(wide), [0xaa, 0x01, 0x02, 0xaa]);
  assertEquals(readWidth(wide, 0, 0), 0);

  // A byte past the buffer counts as 0.
  assertEquals(readWidth(new Uint8Array([0x34]), 0, 2), 0x34);
  assertEquals(readWidth(new Uint8Array([0xff, 0xff]), 0, 2), 0xffff);
});

Deno.test("eqAt, word4, words4, and scanWords compare fixed runs", () => {
  const buf = new Uint8Array([1, 2, 3, 4, 5]);
  assertEquals(eqAt(buf, 1, new Uint8Array([2, 3])), true);
  assertEquals(eqAt(buf, 1, new Uint8Array([2, 4])), false);
  assertEquals(eqAt(buf, 0, new Uint8Array(0)), true);
  assertEquals(eqAt(buf, 4, new Uint8Array([5, 6])), false);

  const four = new Uint8Array([0x78, 0x56, 0x34, 0x12]);
  const loaded = new Uint32Array(four.buffer)[0];
  assertEquals(word4(four), loaded);
  assertEquals(
    word4(new Uint8Array([0x78])),
    word4(new Uint8Array([0x78, 0, 0, 0])),
  );

  const raw = new Uint8Array(16);
  const words = words4(raw, 2);
  if (words === undefined) throw new Error("words");
  assertEquals(words.length, 2);
  words[0] = loaded ?? 0;
  assertEquals(word4(raw.subarray(0, 4)), loaded);
  const shifted = new Uint8Array(raw.buffer, 1, 8);
  assertEquals(words4(shifted, 1), undefined);

  const hits = scanWords(Uint32Array.of(1, 2, 1, 3), 1);
  assertEquals(hits, [0, 2]);
  assertEquals(scanWords(Uint32Array.of(1, 2), 9), []);
});
