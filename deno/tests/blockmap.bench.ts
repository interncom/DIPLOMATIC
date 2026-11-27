// Benchmarks BlockMap get and load at 1mm ents.

import { blockEntryMaxNum } from "../../shared/blockpile/block.ts";
import { BlockMap } from "../../shared/blockpile/blockmap.ts";

const million = 1_000_000;
const millionOpts = { n: 5, warmup: 1 };

let sink = 0;

// keep folds n into sink so the coord stays live.
function keep(n: number) {
  sink = (sink + n) | 0;
}

// chunks is one length directory per block, each entry one byte.
const chunks: number[][] = [];
for (let at = 0; at < million;) {
  const count = Math.min(blockEntryMaxNum, million - at);
  chunks.push(new Array<number>(count).fill(1));
  at += count;
}

// fill loads every chunk.
function fill(): BlockMap {
  const map = new BlockMap();
  for (const lengths of chunks) {
    if (map.load(lengths) === undefined) throw new Error("blockmap setup");
  }
  return map;
}

const ones = fill();

Deno.bench(`BlockMap.get ${million}`, millionOpts, () => {
  let n = 0;
  for (let i = 0; i < million; i++) {
    const hit = ones.get(i);
    if (hit !== undefined) n += hit[0];
  }
  keep(n);
});

Deno.bench(`BlockMap.get ${million} miss`, millionOpts, () => {
  let n = 0;
  for (let i = 0; i < million; i++) {
    if (ones.get(million) === undefined) n++;
  }
  keep(n);
});

Deno.bench(`BlockMap.load ${million}`, millionOpts, () => {
  const map = new BlockMap();
  let n = 0;
  for (const lengths of chunks) {
    const block = map.load(lengths);
    if (block !== undefined) n += block;
  }
  keep(n);
});

Deno.bench(`BlockMap.load ${million} sized`, millionOpts, () => {
  const map = new BlockMap(1024 * 1024 * 2);
  let n = 0;
  for (const lengths of chunks) {
    const block = map.load(lengths);
    if (block !== undefined) n += block;
  }
  keep(n);
});
