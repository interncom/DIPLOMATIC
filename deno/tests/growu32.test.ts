// GrowU32 doubles its storage when a write passes the end.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { GrowU32 } from "../../shared/blockpile/growu32.ts";

Deno.test("GrowU32 doubles to fit a write", () => {
  const buf = new GrowU32();
  assertEquals(buf.length, 0);
  assertEquals(buf.at(0), undefined);

  buf.set(0, 7);
  assertEquals(buf.length, 2);
  assertEquals(buf.at(0), 7);
  assertEquals(buf.at(1), 0);

  buf.set(3, 9);
  assertEquals(buf.length, 4);
  assertEquals(buf.at(3), 9);
  assertEquals(buf.at(4), undefined);

  buf.set(4, 1);
  assertEquals(buf.length, 8);
  assertEquals(buf.at(0), 7);
  assertEquals(buf.at(4), 1);
});
