// Benchmarks one BlockMap get on a 1mm map, and a load of all 1mm entries.

import { blockEntryMaxNum } from "../../../shared/blockpile/block.ts";
import { BlockMap } from "../../../shared/blockpile/blockmap.ts";
import { Status } from "../../../shared/consts.ts";

const million = 1_000_000;
const bulkOpts = { n: 5, warmup: 1 };
const at = 123_456;

let sink = 0;

// keep folds n into sink so the coord stays live.
function keep(n: number) {
  sink = (sink + n) | 0;
}

// chunks is one length directory per block, each entry one byte.
const chunks: number[][] = [];
for (let i = 0; i < million;) {
  const count = Math.min(blockEntryMaxNum, million - i);
  chunks.push(new Array<number>(count).fill(1));
  i += count;
}

// fill loads every chunk.
function fill(): BlockMap {
  const map = new BlockMap();
  for (const lengths of chunks) {
    const [block, st] = map.load(lengths);
    if (st !== Status.Success || block === undefined) {
      throw new Error("blockmap setup");
    }
  }
  return map;
}

const ones = fill();
const saved = ones.bytes();

Deno.bench("BlockMap.get", () => {
  const hit = ones.get(at);
  if (hit === undefined) throw new Error("get");
  keep(hit[0]);
});

Deno.bench("BlockMap.get miss", () => {
  if (ones.get(million) !== undefined) throw new Error("miss");
  keep(1);
});

Deno.bench(`BlockMap.load ${million}`, bulkOpts, () => {
  const map = new BlockMap();
  let n = 0;
  for (const lengths of chunks) {
    const [block, st] = map.load(lengths);
    if (st === Status.Success && block !== undefined) n += block;
  }
  keep(n);
});

Deno.bench("BlockMap.bytes", bulkOpts, () => {
  keep(ones.bytes().byteLength);
});

Deno.bench("BlockMap.open", bulkOpts, () => {
  const [map, st] = BlockMap.open(saved);
  if (st !== Status.Success || map === undefined) throw new Error("open");
  keep(map.blockHi() ?? -1);
});

Deno.bench(`BlockMap.load ${million} sized`, bulkOpts, () => {
  const map = new BlockMap(1024 * 1024 * 2);
  let n = 0;
  for (const lengths of chunks) {
    const [block, st] = map.load(lengths);
    if (st === Status.Success && block !== undefined) n += block;
  }
  keep(n);
});
