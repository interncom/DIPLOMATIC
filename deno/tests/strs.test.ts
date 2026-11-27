// decodeFast matches TextDecoder, including on a view into a larger buffer.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { strDictStrMaxLen } from "../../shared/blockpile/strdict.ts";
import { decodeFast } from "../../shared/blockpile/strs.ts";

Deno.test("decodeFast matches TextDecoder", () => {
  const text = new TextDecoder();
  const utf8 = new TextEncoder();
  const samples = [
    new Uint8Array(),
    utf8.encode("note"),
    new Uint8Array([0x00, 0x7f]),
    utf8.encode("笔记"),
    utf8.encode("a笔记b"),
    new Uint8Array([0xff, 0xfe]),
    utf8.encode("a".repeat(128)),
    utf8.encode("a".repeat(strDictStrMaxLen)),
  ];
  for (const bytes of samples) {
    assertEquals(decodeFast(bytes), text.decode(bytes));
  }

  // A view must not include bytes outside its range.
  const raw = new Uint8Array([0x61, 0x62, 0x63, 0xe7, 0xac, 0x94]);
  assertEquals(decodeFast(raw.subarray(1, 3)), text.decode(raw.subarray(1, 3)));
  assertEquals(decodeFast(raw.subarray(3)), "笔");
});
