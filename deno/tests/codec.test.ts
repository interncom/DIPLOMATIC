import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import { concat } from "../../shared/binary.ts";
import {
  Decoder,
  decodeVarInt,
  encodeVarInt,
  encodeVarIntInBuf,
} from "../../shared/codec.ts";
import { Status } from "../../shared/consts.ts";

Deno.test("Decoder readBytes", () => {
  const data = new Uint8Array([1, 2, 3, 4, 5]);
  const dec = new Decoder(data);
  const [bytes, status] = dec.readBytes(3);
  assertEquals(status, Status.Success);
  assertEquals(bytes, new Uint8Array([1, 2, 3]));
  assertEquals(dec.done(), false);
});

Deno.test("Decoder readBigInt", () => {
  const data = new Uint8Array(8);
  const view = new DataView(data.buffer);
  view.setBigUint64(0, 1234567890123456789n, false);
  const dec = new Decoder(data);
  const [bigint, status] = dec.readBigInt();
  assertEquals(status, Status.Success);
  assertEquals(bigint, 1234567890123456789n);
  assertEquals(dec.done(), true);
});

Deno.test("Decoder sequential reads", () => {
  // Create some data: 4 bytes, then 8 bytes bigint, then varint, then 2 bytes
  const bytes4 = new Uint8Array([1, 2, 3, 4]);
  const bigintData = new Uint8Array(8);
  new DataView(bigintData.buffer).setBigUint64(0, 999n, false);
  const [varintData, vs] = encodeVarInt(5);
  assertEquals(vs, Status.Success);
  if (vs !== Status.Success) return;
  const bytes2 = new Uint8Array([7, 8]);
  const all = concat(bytes4, bigintData);
  const temp = concat(all, varintData);
  const data = concat(temp, bytes2);
  const dec = new Decoder(data);
  const [b4, s1] = dec.readBytes(4);
  assertEquals(s1, Status.Success);
  assertEquals(b4, bytes4);
  const [bi, s2] = dec.readBigInt();
  assertEquals(s2, Status.Success);
  assertEquals(bi, 999n);
  const [vi, s3] = dec.readVarInt();
  assertEquals(s3, Status.Success);
  assertEquals(vi, 5);
  const [b2, s4] = dec.readBytes(2);
  assertEquals(s4, Status.Success);
  assertEquals(b2, bytes2);
  assertEquals(dec.done(), true);
});

Deno.test("Decoder readBytes at end", () => {
  const data = new Uint8Array([10, 20]);
  const dec = new Decoder(data);
  const [bytes, status] = dec.readBytes(2);
  assertEquals(status, Status.Success);
  assertEquals(bytes, data);
  assertEquals(dec.done(), true);
});

Deno.test("Decoder consumed", () => {
  const data = new Uint8Array([1, 2, 3, 4]);
  const dec = new Decoder(data);
  dec.readBytes(2);
  assertEquals(dec.consumed(), 2);
  dec.readBytes(2);
  assertEquals(dec.consumed(), 4);
  assertEquals(dec.done(), true);
});

import { Encoder } from "../../shared/codec.ts";

Deno.test("Encoder writeBytes", () => {
  const enc = new Encoder();
  const bytes = new Uint8Array([1, 2, 3]);
  enc.writeBytes(bytes);
  bytes[0] = 9;
  assertEquals(enc.result(), new Uint8Array([1, 2, 3]));
  enc.wipe();
  assertEquals(bytes, new Uint8Array([9, 2, 3]));
});

Deno.test("Encoder writeBytes zeroCopy aliases the input", () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const enc = new Encoder();
  enc.writeBytes(bytes, { zeroCopy: true });
  bytes[0] = 9;
  assertEquals(enc.result(), new Uint8Array([9, 2, 3]));
  enc.wipe();
  assertEquals(bytes, new Uint8Array([0, 0, 0]));
});

Deno.test("Encoder writeBigInt", () => {
  const enc = new Encoder();
  enc.writeBigInt(1234567890123456789n);
  const result = enc.result();
  const expected = new Uint8Array(8);
  new DataView(expected.buffer).setBigUint64(0, 1234567890123456789n, false);
  assertEquals(result, expected);
});

Deno.test("Encoder writeVarInt", () => {
  const enc = new Encoder();
  const status = enc.writeVarInt(42);
  assertEquals(status, Status.Success);
  const result = enc.result();
  const [expected, expStatus] = encodeVarInt(42);
  assertEquals(expStatus, Status.Success);
  assertEquals(result, expected);
});

Deno.test("Encoder sequential writes", () => {
  const enc = new Encoder();
  enc.writeBytes(new Uint8Array([1, 2]));
  enc.writeBigInt(999n);
  const vs2 = enc.writeVarInt(5);
  assertEquals(vs2, Status.Success);
  enc.writeBytes(new Uint8Array([7, 8]));
  const result = enc.result();
  // Expected: [1,2] + 8 bytes big endian 999 + varint 5 + [7,8]
  const bytes4 = new Uint8Array([1, 2]);
  const bigintData = new Uint8Array(8);
  new DataView(bigintData.buffer).setBigUint64(0, 999n, false);
  const [varintData, vs] = encodeVarInt(5);
  assertEquals(vs, Status.Success);
  if (vs !== Status.Success) return;
  const bytes2 = new Uint8Array([7, 8]);
  const expected = concat(
    bytes4,
    concat(bigintData, concat(varintData, bytes2)),
  );
  assertEquals(result, expected);
});

Deno.test("Encoder empty", () => {
  const enc = new Encoder();
  const result = enc.result();
  assertEquals(result.length, 0);
});

Deno.test("Decoder readBytes negative num", () => {
  const data = new Uint8Array([1, 2, 3]);
  const dec = new Decoder(data);
  const [bytes, status] = dec.readBytes(-1);
  assertEquals(status, Status.InvalidParam);
  assertEquals(bytes, undefined);
});

Deno.test("Decoder readBytes more than available", () => {
  const data = new Uint8Array([1, 2, 3]);
  const dec = new Decoder(data);
  const [bytes, status] = dec.readBytes(5);
  assertEquals(status, Status.OutOfBounds);
  assertEquals(bytes, undefined);
});

Deno.test("Decoder readBytes zeroCopy aliases the input", () => {
  const data = new Uint8Array([1, 2, 3, 4, 5]);
  const dec = new Decoder(data);
  const [bytes, status] = dec.readBytes(3, { zeroCopy: true });
  assertEquals(status, Status.Success);
  if (bytes === undefined) return;
  assertEquals(bytes, new Uint8Array([1, 2, 3]));
  assertEquals(bytes.buffer === data.buffer, true);
  assertEquals(bytes.byteOffset, data.byteOffset);
  bytes[0] = 9;
  assertEquals(data[0], 9);
  assertEquals(dec.consumed(), 3);
  const [rest, st] = dec.readBytes(2, { zeroCopy: true });
  assertEquals(st, Status.Success);
  assertEquals(rest, new Uint8Array([4, 5]));

  const [over, ost] = new Decoder(data).readBytes(6, { zeroCopy: true });
  assertEquals(ost, Status.OutOfBounds);
  assertEquals(over, undefined);
  const [neg, nst] = new Decoder(data).readBytes(-1, { zeroCopy: true });
  assertEquals(nst, Status.InvalidParam);
  assertEquals(neg, undefined);
});

Deno.test("Decoder readBytes zero", () => {
  const data = new Uint8Array([1, 2, 3]);
  const dec = new Decoder(data);
  const [bytes, status] = dec.readBytes(0);
  assertEquals(status, Status.Success);
  assertEquals(bytes, new Uint8Array(0));
});

Deno.test("Decoder readBigInt not enough data", () => {
  const data = new Uint8Array([1, 2, 3]);
  const dec = new Decoder(data);
  const [result, status] = dec.readBigInt();
  assertEquals(status, Status.MissingBody);
  assertEquals(result, undefined);
});

Deno.test("Decoder readVarInt no data", () => {
  const data = new Uint8Array([]);
  const dec = new Decoder(data);
  const [result, status] = dec.readVarInt();
  assertEquals(status, Status.InvalidMessage);
  assertEquals(result, undefined);
});

Deno.test("Decoder readVarInt truncated", () => {
  // Varint for a large number but cut off
  const data = new Uint8Array([0x80, 0x80]); // Incomplete varint
  const dec = new Decoder(data);
  const [result, status] = dec.readVarInt();
  assertEquals(status, Status.InvalidMessage);
  assertEquals(result, undefined);
});

Deno.test("Decoder on empty data", () => {
  const data = new Uint8Array([]);
  const dec = new Decoder(data);
  assertEquals(dec.done(), true);
  assertEquals(dec.consumed(), 0);
});

Deno.test("Decoder consumed after partial read", () => {
  const data = new Uint8Array([1, 2, 3, 4, 5]);
  const dec = new Decoder(data);
  dec.readBytes(2);
  assertEquals(dec.consumed(), 2);
  assertEquals(dec.done(), false);
});

Deno.test("Decoder done after full read", () => {
  const data = new Uint8Array([1, 2, 3]);
  const dec = new Decoder(data);
  dec.readBytes(3);
  assertEquals(dec.done(), true);
  assertEquals(dec.consumed(), 3);
});

Deno.test("Encoder writeVarInt negative", () => {
  const enc = new Encoder();
  const status = enc.writeVarInt(-1);
  assertEquals(status, Status.InvalidParam);
});

Deno.test("varint max length is checked on encode and decode", () => {
  const enc = new Encoder();
  assertEquals(enc.writeVarInt(127, 1), Status.Success);
  assertEquals(enc.result(), new Uint8Array([0x7f]));
  const over = new Encoder();
  assertEquals(over.writeVarInt(128, 1), Status.VarLimitExceeded);
  assertEquals(over.result().byteLength, 0);

  const [n, st] = new Decoder(new Uint8Array([0x7f])).readVarInt(1);
  assertEquals(st, Status.Success);
  assertEquals(n, 127);
  const [wide, wst] = new Decoder(new Uint8Array([0x80, 0x01])).readVarInt(1);
  assertEquals(wst, Status.VarLimitExceeded);
  assertEquals(wide, undefined);
  // Overlong encoding of 1 is two bytes.
  const [long, lst] = new Decoder(new Uint8Array([0x81, 0x00])).readVarInt(1);
  assertEquals(lst, Status.VarLimitExceeded);
  assertEquals(long, undefined);
});

Deno.test("varbytes max length is checked on encode and decode", () => {
  const enc = new Encoder();
  const payload = new Uint8Array([1, 2]);
  assertEquals(enc.writeVarBytes(payload, 2), Status.Success);
  const [got, st] = new Decoder(enc.result()).readVarBytes(2);
  assertEquals(st, Status.Success);
  assertEquals(got, payload);
  const over = new Encoder();
  assertEquals(
    over.writeVarBytes(new Uint8Array([1, 2, 3]), 2),
    Status.VarLimitExceeded,
  );
  assertEquals(over.result().byteLength, 0);
  const fat = new Encoder();
  assertEquals(fat.writeVarBytes(new Uint8Array([1, 2, 3])), Status.Success);
  const [wide, wst] = new Decoder(fat.result()).readVarBytes(2);
  assertEquals(wst, Status.VarLimitExceeded);
  assertEquals(wide, undefined);
});

Deno.test("Encoder writeBytes empty", () => {
  const enc = new Encoder();
  enc.writeBytes(new Uint8Array(0));
  const result = enc.result();
  assertEquals(result.length, 0);
});

Deno.test("Encoder writeBigInt max value", () => {
  const enc = new Encoder();
  enc.writeBigInt(2n ** 64n - 1n);
  const result = enc.result();
  assertEquals(result.length, 8);
});

Deno.test("Encoder multiple result calls", () => {
  const enc = new Encoder();
  enc.writeBytes(new Uint8Array([1, 2]));
  const result1 = enc.result();
  const result2 = enc.result();
  assertEquals(result1, result2);
  assertEquals(result1, new Uint8Array([1, 2]));
});

Deno.test("Decoder readBytes at exact end", () => {
  const data = new Uint8Array([10, 20]);
  const dec = new Decoder(data);
  const [bytes, status] = dec.readBytes(2);
  assertEquals(status, Status.Success);
  assertEquals(bytes, data);
  const [bytes2, status2] = dec.readBytes(1);
  assertEquals(status2, Status.OutOfBounds);
  assertEquals(bytes2, undefined);
});

Deno.test("encodeVarIntInBuf returns a view of buf", () => {
  const buf = new Uint8Array(8);
  const [view, st] = encodeVarIntInBuf(buf, 1, 1000);
  assertEquals(st, Status.Success);
  if (view === undefined) return;
  assertEquals(view, new Uint8Array([0xe8, 0x07]));
  assertEquals(buf[1], 0xe8);
  assertEquals(buf[2], 0x07);
  const [again, againSt] = encodeVarInt(1000);
  assertEquals(againSt, Status.Success);
  assertEquals(again, view);
  const [miss, missSt] = encodeVarIntInBuf(new Uint8Array(1), 0, 1000);
  assertEquals(miss, undefined);
  assertEquals(missSt, Status.OutOfBounds);
});

Deno.test("encode_varint 0", () => {
  const [encoded, encStatus] = encodeVarInt(0);
  assertEquals(encStatus, Status.Success);
  if (encStatus !== Status.Success) return;
  assertEquals(encoded, new Uint8Array([0]));
  const [res, decStatus] = decodeVarInt(new Uint8Array([0]));
  assertEquals(decStatus, Status.Success);
  if (decStatus !== Status.Success) return;
  const { value, bytesRead } = res;
  assertEquals(value, 0);
  assertEquals(bytesRead, 1);
});

Deno.test("decode_varint 0", () => {
  const [res, status] = decodeVarInt(new Uint8Array([0]));
  assertEquals(status, Status.Success);
  if (status !== Status.Success) return;
  const { value, bytesRead } = res;
  assertEquals(value, 0);
  assertEquals(bytesRead, 1);
});

Deno.test("roundtrip small numbers", () => {
  for (const i of [0, 1, 42, 127, 128, 16383, 16384, 0x7fffffff]) {
    const [encoded, encStatus] = encodeVarInt(i);
    assertEquals(encStatus, Status.Success);
    if (encStatus !== Status.Success) return;
    const [res, decStatus] = decodeVarInt(encoded);
    assertEquals(decStatus, Status.Success);
    if (decStatus !== Status.Success) return;
    const { value } = res;
    assertEquals(value, i);
  }
});

Deno.test("roundtrip large number", () => {
  const n = (1n << 56n) - 1n; // Max for 8-byte varInt
  const [encoded, encStatus] = encodeVarInt(n);
  assertEquals(encStatus, Status.Success);
  if (encStatus !== Status.Success) return;
  const [res, decStatus] = decodeVarInt(encoded);
  assertEquals(decStatus, Status.Success);
  if (decStatus !== Status.Success) return;
  const { value } = res;
  assertEquals(value, n);
});

Deno.test("encode_varint 32-bit max", () => {
  const [encoded, encStatus] = encodeVarInt(0x7fffffff);
  assertEquals(encStatus, Status.Success);
  if (encStatus !== Status.Success) return;
  const [res, decStatus] = decodeVarInt(encoded);
  assertEquals(decStatus, Status.Success);
  if (decStatus !== Status.Success) return;
  const { value } = res;
  assertEquals(value, 0x7fffffff);
});

Deno.test("decode_varint with offset", () => {
  const data = new Uint8Array([0x00, 0x00, 0x05]);
  const [res, status] = decodeVarInt(data, 2);
  assertEquals(status, Status.Success);
  const { value, bytesRead } = res!;
  assertEquals(value, 5);
  assertEquals(bytesRead, 1);
});

Deno.test("decode_varint incomplete throws error", () => {
  const [res, status] = decodeVarInt(new Uint8Array([0x80]));
  assertEquals(status, Status.InvalidMessage);
  assertEquals(res, undefined);
});

Deno.test("decode_varint too long throws error", () => {
  const longVarint = new Uint8Array(10);
  longVarint.fill(0x80);
  const [res, status] = decodeVarInt(longVarint);
  assertEquals(status, Status.VarLimitExceeded);
  assertEquals(res, undefined);
});

Deno.test("encode_varint oversize throws VarLimitExceeded", () => {
  // A number that requires more than 8 bytes to encode
  const largeNum = 2n ** 60n; // Should need ~9 bytes
  const [res, status] = encodeVarInt(largeNum);
  assertEquals(status, Status.VarLimitExceeded);
  assertEquals(res, undefined);
});

Deno.test("decode_varint oversize throws VarLimitExceeded", () => {
  // Create a varint that is 9 bytes long
  const nineByteVarint = new Uint8Array(9);
  nineByteVarint.fill(0x80);
  nineByteVarint[8] = 0; // Last byte no continuation
  const [res, status] = decodeVarInt(nineByteVarint);
  assertEquals(status, Status.VarLimitExceeded);
  assertEquals(res, undefined);
});

Deno.test("Encoder writeDate", () => {
  const enc = new Encoder();
  const date = new Date("2020-01-02T00:00:00Z");
  enc.writeDate(date);
  const result = enc.result();
  // Date encodes to compact varint (much less than 8 bytes)
  assert(result.length < 8);
  // Decode back to verify
  const dec = new Decoder(result);
  const [decodedDate, status] = dec.readDate();
  assertEquals(status, Status.Success);
  if (status !== Status.Success) return;
  assertEquals(decodedDate.getTime(), date.getTime());
});

Deno.test("Decoder readDate", () => {
  const date = new Date("2020-01-03T00:00:00Z");
  const enc = new Encoder();
  enc.writeDate(date);
  const data = enc.result();
  const dec = new Decoder(data);
  const [decodedDate, status] = dec.readDate();
  assertEquals(status, Status.Success);
  if (status !== Status.Success) return;
  assertEquals(decodedDate.getTime(), date.getTime());
});

Deno.test("Date roundtrip UNIX epoch", () => {
  const date = new Date(0);
  const enc = new Encoder();
  enc.writeDate(date);
  const data = enc.result();
  const dec = new Decoder(data);
  const [decodedDate, s1] = dec.readDate();
  if (s1 !== Status.Success) {
    assertEquals(s1, Status.Success);
    return;
  }
  assertEquals(decodedDate.getTime(), date.getTime());
});

Deno.test("Date roundtrip sequential", () => {
  const date1 = new Date("2020-01-02T00:00:00Z");
  const date2 = new Date("2020-01-03T00:00:00Z");
  const enc = new Encoder();
  enc.writeDate(date1);
  enc.writeDate(date2);
  const data = enc.result();
  const dec = new Decoder(data);
  const [decodedDate1, s1] = dec.readDate();
  assertEquals(s1, Status.Success);
  assert(decodedDate1 !== undefined);
  const [decodedDate2, s2] = dec.readDate();
  assertEquals(s2, Status.Success);
  assert(decodedDate2 !== undefined);
  assertEquals(decodedDate1.getTime(), date1.getTime());
  assertEquals(decodedDate2.getTime(), date2.getTime());
});

Deno.test("Decoder readDate not enough data", () => {
  const data = new Uint8Array(0); // no data
  const dec = new Decoder(data);
  const [date, status] = dec.readDate();
  assertEquals(status, Status.InvalidMessage);
  assertEquals(date, undefined);
});

Deno.test("Decoder fromResponse", async () => {
  const response = new Response(new Uint8Array([1, 2, 3]));
  const decoder = await Decoder.fromResponse(response);
  const [bytes, status] = decoder.readBytes(3);
  assertEquals(status, Status.Success);
  assertEquals(bytes, new Uint8Array([1, 2, 3]));
});

Deno.test("writeVarString basic", () => {
  const enc = new Encoder();
  const status = enc.writeVarString("hello");
  assertEquals(status, Status.Success);
  const result = enc.result();
  // Length 5 encoded as varint 5, then "hello" bytes
  const expectedLen = new Uint8Array([5]);
  const expectedStr = new TextEncoder().encode("hello");
  const expected = concat(expectedLen, expectedStr);
  assertEquals(result, expected);
});

Deno.test("readVarString basic", () => {
  const enc = new Encoder();
  enc.writeVarString("world");
  const data = enc.result();
  const dec = new Decoder(data);
  const [str, status] = dec.readVarString();
  assertEquals(status, Status.Success);
  assertEquals(str, "world");
  assertEquals(dec.done(), true);
});

Deno.test("writeVarString empty string", () => {
  const enc = new Encoder();
  const status = enc.writeVarString("");
  assertEquals(status, Status.Success);
  const result = enc.result();
  assertEquals(result, new Uint8Array([0])); // Length 0 varint
});

Deno.test("readVarString empty string", () => {
  const data = new Uint8Array([0]); // Length 0
  const dec = new Decoder(data);
  const [str, status] = dec.readVarString();
  assertEquals(status, Status.Success);
  assertEquals(str, "");
  assertEquals(dec.done(), true);
});

Deno.test("writeVarString special characters", () => {
  const enc = new Encoder();
  const s = "!\n\t\r\"'";
  const status = enc.writeVarString(s);
  assertEquals(status, Status.Success);
  const result = enc.result();
  const expectedLen = new Uint8Array([s.length]);
  const expectedStr = new TextEncoder().encode(s);
  const expected = concat(expectedLen, expectedStr);
  assertEquals(result, expected);
});

Deno.test("readVarString special characters", () => {
  const s = "!\n\t\r\"'";
  const enc = new Encoder();
  enc.writeVarString(s);
  const data = enc.result();
  const dec = new Decoder(data);
  const [str, status] = dec.readVarString();
  assertEquals(status, Status.Success);
  assertEquals(str, s);
});

Deno.test("writeVarString unicode", () => {
  const enc = new Encoder();
  const s = "🚀🌟";
  const status = enc.writeVarString(s);
  assertEquals(status, Status.Success);
  const result = enc.result();
  const expectedLen = new Uint8Array([new TextEncoder().encode(s).length]);
  const expectedStr = new TextEncoder().encode(s);
  const expected = concat(expectedLen, expectedStr);
  assertEquals(result, expected);
});

Deno.test("readVarString unicode", () => {
  const s = "🚀🌟";
  const enc = new Encoder();
  enc.writeVarString(s);
  const data = enc.result();
  const dec = new Decoder(data);
  const [str, status] = dec.readVarString();
  assertEquals(status, Status.Success);
  assertEquals(str, s);
});

Deno.test("writeVarString long string", () => {
  const enc = new Encoder();
  const s = "a".repeat(1000);
  const status = enc.writeVarString(s);
  assertEquals(status, Status.Success);
  const result = enc.result();
  const lenBytes = new TextEncoder().encode(s).length;
  const [varint, vs] = encodeVarInt(lenBytes);
  assertEquals(vs, Status.Success);
  if (vs !== Status.Success) return;
  const expected = concat(varint, new TextEncoder().encode(s));
  assertEquals(result, expected);
});

Deno.test("readVarString long string", () => {
  const s = "b".repeat(1000);
  const enc = new Encoder();
  enc.writeVarString(s);
  const data = enc.result();
  const dec = new Decoder(data);
  const [str, status] = dec.readVarString();
  assertEquals(status, Status.Success);
  assertEquals(str, s);
});

Deno.test("roundtrip varString", () => {
  const testStrings = [
    "",
    "hello",
    "!\n\t\r\"'",
    "🚀🌟",
    "a".repeat(1000),
    "mixed content with unicode 🚀 and special chars !\n",
  ];
  for (const s of testStrings) {
    const enc = new Encoder();
    const status = enc.writeVarString(s);
    assertEquals(status, Status.Success);
    const data = enc.result();
    const dec = new Decoder(data);
    const [decoded, decStatus] = dec.readVarString();
    assertEquals(decStatus, Status.Success);
    assertEquals(decoded, s);
    assertEquals(dec.done(), true);
  }
});

Deno.test("readVarString insufficient data for length", () => {
  const data = new Uint8Array([0x80]); // Incomplete varint
  const dec = new Decoder(data);
  const [str, status] = dec.readVarString();
  assertEquals(status, Status.InvalidMessage);
  assertEquals(str, undefined);
});

Deno.test("varstring maxLen is the UTF-8 payload cap", () => {
  const enc = new Encoder();
  assertEquals(enc.writeVarString("ab", 2), Status.Success);
  assertEquals(enc.result(), new Uint8Array([2, 0x61, 0x62]));
  const [got, st] = new Decoder(enc.result()).readVarString(2);
  assertEquals(st, Status.Success);
  assertEquals(got, "ab");

  const over = new Encoder();
  assertEquals(over.writeVarString("abc", 2), Status.VarLimitExceeded);
  assertEquals(over.result().byteLength, 0);
  assertEquals(new Encoder().writeVarString("é", 1), Status.VarLimitExceeded);

  const fat = new Encoder();
  assertEquals(fat.writeVarString("abc"), Status.Success);
  const [wide, wst] = new Decoder(fat.result()).readVarString(2);
  assertEquals(wst, Status.VarLimitExceeded);
  assertEquals(wide, undefined);
});

Deno.test("readVarString insufficient data for string", () => {
  const enc = new Encoder();
  enc.writeVarInt(5); // Length 5
  enc.writeBytes(new Uint8Array([1, 2, 3])); // Only 3 bytes
  const data = enc.result();
  const dec = new Decoder(data);
  const [str, status] = dec.readVarString();
  assertEquals(status, Status.OutOfBounds);
  assertEquals(str, undefined);
});

Deno.test("writeVarStrings count then strings", () => {
  const enc = new Encoder();
  const st = enc.writeVarStrings(["a", "bb"]);
  assertEquals(st, Status.Success);
  assertEquals(enc.result(), new Uint8Array([2, 1, 0x61, 2, 0x62, 0x62]));

  const empty = new Encoder();
  assertEquals(empty.writeVarStrings([]), Status.Success);
  assertEquals(empty.result(), new Uint8Array([0]));
});

Deno.test("readVarStrings count then strings", () => {
  const enc = new Encoder();
  enc.writeVarStrings(["a", "bb"]);
  const dec = new Decoder(enc.result());
  const [strs, st] = dec.readVarStrings();
  assertEquals(st, Status.Success);
  assertEquals(strs, ["a", "bb"]);
  assertEquals(dec.done(), true);

  const noneDec = new Decoder(new Uint8Array([0]));
  const [none, s0] = noneDec.readVarStrings();
  assertEquals(s0, Status.Success);
  assertEquals(none, []);

  const over = new Decoder(new Uint8Array([0x05]));
  const [, so] = over.readVarStrings();
  assertEquals(so, Status.InvalidMessage);
});

Deno.test("integration writeVarString with other methods", () => {
  const enc = new Encoder();
  enc.writeBigInt(42n);
  enc.writeVarString("test");
  enc.writeBytes(new Uint8Array([1, 2, 3]));
  const data = enc.result();
  const dec = new Decoder(data);
  const [bi, s1] = dec.readBigInt();
  assertEquals(s1, Status.Success);
  assertEquals(bi, 42n);
  const [str, s2] = dec.readVarString();
  assertEquals(s2, Status.Success);
  assertEquals(str, "test");
  const [bytes, s3] = dec.readBytes(3);
  assertEquals(s3, Status.Success);
  assertEquals(bytes, new Uint8Array([1, 2, 3]));
  assertEquals(dec.done(), true);
});
