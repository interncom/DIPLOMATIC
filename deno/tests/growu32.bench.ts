// Benchmarks GrowU32 set at 1mm entries.

import { GrowU32 } from "../../shared/blockpile/growu32.ts";

const million = 1_000_000;
const millionOpts = { n: 5, warmup: 1 };

let sink = 0;

// keep folds n into sink so the last write stays live.
function keep(n: number) {
  sink = (sink + n) | 0;
}

Deno.bench(`GrowU32.set ${million} default`, millionOpts, () => {
  const buf = new GrowU32();
  for (let i = 0; i < million; i++) buf.set(i, i);
  const last = buf.at(million - 1);
  if (last !== undefined) keep(last);
});

Deno.bench(`GrowU32.set ${million} sized`, millionOpts, () => {
  const buf = new GrowU32(million);
  for (let i = 0; i < million; i++) buf.set(i, i);
  const last = buf.at(million - 1);
  if (last !== undefined) keep(last);
});
