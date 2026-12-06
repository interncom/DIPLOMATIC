// bytes checks the integer helpers a page and an order key use.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  putBE,
  putTime,
  putU16,
  putU32,
  readBE,
  readU16,
  readU32,
} from "../../shared/blockpile/btree/bytes.ts";

Deno.test("little-endian and big-endian integers round-trip", () => {
  const buf = new Uint8Array(16);
  putU16(buf, 1, 0x0102);
  assertEquals(readU16(buf, 1), 0x0102);
  assertEquals(buf[0], 0);
  assertEquals(Array.from(buf.subarray(1, 3)), [0x02, 0x01]);
  putU16(buf, 1, 0xffff);
  assertEquals(readU16(buf, 1), 0xffff);

  putU32(buf, 2, 0x01020304);
  assertEquals(readU32(buf, 2), 0x01020304);
  assertEquals(Array.from(buf.subarray(2, 6)), [0x04, 0x03, 0x02, 0x01]);
  putU32(buf, 2, 0xffffffff);
  assertEquals(readU32(buf, 2), 0xffffffff);

  // A byte past the buffer counts as 0.
  assertEquals(readU16(new Uint8Array([0x34]), 0), 0x34);
  assertEquals(readU32(new Uint8Array([0x34, 0x12]), 0), 0x1234);

  putBE(buf, 4, 0x01020304);
  assertEquals(readBE(buf, 4), 0x01020304);
  assertEquals(Array.from(buf.subarray(4, 8)), [0x01, 0x02, 0x03, 0x04]);
  putBE(buf, 4, 0xffffffff);
  assertEquals(readBE(buf, 4), 0xffffffff);
});

Deno.test("putTime writes milliseconds so a later time sorts after", () => {
  const buf = new Uint8Array(8);
  putTime(buf, 0, 0);
  assertEquals(Array.from(buf), [0, 0, 0, 0, 0, 0, 0, 0]);
  putTime(buf, 0, 1);
  assertEquals(Array.from(buf), [0, 0, 0, 0, 0, 0, 0, 1]);
  putTime(buf, 0, 256);
  assertEquals(Array.from(buf), [0, 0, 0, 0, 0, 0, 1, 0]);
  putTime(buf, 0, 0x010203040506);
  assertEquals(Array.from(buf), [0, 0, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
});
