// BlockMap records eid indexes from each block's length directory.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { BlockMap } from "../../shared/blockpile/blockmap.ts";

Deno.test("BlockMap load records each block's entries in order", () => {
  const map = new BlockMap();
  assertEquals(map.load([6, 4]), 0);
  assertEquals(map.load([0, 1]), 1);
  assertEquals(map.load([]), 2);
  assertEquals(map.load([9]), 3);
  assertEquals(map.get(0), [0, 0]);
  assertEquals(map.get(1), [0, 1]);
  assertEquals(map.get(2), [1, 0]);
  assertEquals(map.get(3), [1, 1]);
  assertEquals(map.get(4), [3, 0]);
  assertEquals(map.get(5), undefined);
  assertEquals(map.get(-1), undefined);
  assertEquals(map.get(0.5), undefined);

  // A bad directory does not advance the block.
  assertEquals(map.load([1, -1]), undefined);
  assertEquals(map.load([1.5]), undefined);
  const hole: number[] = [];
  hole.length = 1;
  assertEquals(map.load(hole), undefined);
  assertEquals(map.get(4), [3, 0]);
  assertEquals(map.get(5), undefined);
  assertEquals(map.load([8]), 4);
  assertEquals(map.get(5), [4, 0]);
});
