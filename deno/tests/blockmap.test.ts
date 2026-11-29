// BlockMap records eid indexes from each block's length directory.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { BlockMap } from "../../shared/blockpile/blockmap.ts";
import { Status } from "../../shared/consts.ts";

Deno.test("BlockMap load records each block's entries in order", () => {
  const map = new BlockMap();
  assertEquals(map.load([6, 4]), [0, Status.Success]);
  assertEquals(map.load([0, 1]), [1, Status.Success]);
  assertEquals(map.load([]), [2, Status.Success]);
  assertEquals(map.load([9]), [3, Status.Success]);
  assertEquals(map.get(0), [0, 0]);
  assertEquals(map.get(1), [0, 1]);
  assertEquals(map.get(2), [1, 0]);
  assertEquals(map.get(3), [1, 1]);
  assertEquals(map.get(4), [3, 0]);
  assertEquals(map.get(5), undefined);
  assertEquals(map.get(-1), undefined);
  assertEquals(map.get(0.5), undefined);

  // A bad directory does not advance the block.
  assertEquals(map.load([1, -1]), [undefined, Status.InvalidMessage]);
  assertEquals(map.load([1.5]), [undefined, Status.InvalidMessage]);
  const hole: number[] = [];
  hole.length = 1;
  assertEquals(map.load(hole), [undefined, Status.InvalidMessage]);
  assertEquals(map.get(4), [3, 0]);
  assertEquals(map.get(5), undefined);
  assertEquals(map.load([8]), [4, Status.Success]);
  assertEquals(map.get(5), [4, 0]);
});

Deno.test("BlockMap place records one index and leaves a hole unset", () => {
  const map = new BlockMap();
  assertEquals(map.blockHi(), undefined);
  assertEquals(map.place(0, 0, 0), [0, Status.Success]);
  assertEquals(map.blockHi(), 0);
  assertEquals(map.place(2, 1, 4), [2, Status.Success]);
  assertEquals(map.blockHi(), 1);
  assertEquals(map.get(0), [0, 0]);
  assertEquals(map.get(1), undefined);
  assertEquals(map.get(2), [1, 4]);
  assertEquals(map.place(2, 0, 1), [undefined, Status.InvalidParam]);
  assertEquals(map.place(1, 3, 0), [1, Status.Success]);
  assertEquals(map.get(1), [3, 0]);
  assertEquals(map.place(-1, 0, 0), [undefined, Status.InvalidParam]);
  assertEquals(map.place(0.5, 0, 0), [undefined, Status.InvalidParam]);
  assertEquals(map.place(3, 0xffffffff, 0), [undefined, Status.InvalidParam]);
  assertEquals(map.place(3, 0, -1), [undefined, Status.InvalidParam]);
  assertEquals(map.get(3), undefined);
});
