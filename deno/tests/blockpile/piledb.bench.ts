// Benchmarks one PileDB apply of a new ent, and one apply that updates it.

import { PileDB } from "../../../shared/blockpile/piledb.ts";
import { makeEID } from "../../../shared/codecs/eid.ts";
import { Status } from "../../../shared/consts.ts";
import { EntityID } from "../../../shared/types.ts";

let sink = 0;

// keep folds n into sink so the result stays live.
function keep(n: number) {
  sink = (sink + n) | 0;
}

const created = new Date(1_700_000_000_000);
const body = new Uint8Array(64);
body[0] = 1;
const repl = new Uint8Array(64);
repl[0] = 2;
const id = new Uint8Array(8);

// eidAt mints eid number n. The apply bench includes this encode.
function eidAt(n: number): EntityID {
  id[0] = n & 0xff;
  id[1] = (n >>> 8) & 0xff;
  id[2] = (n >>> 16) & 0xff;
  id[3] = (n >>> 24) & 0xff;
  const [eid, st] = makeEID({ id, ts: created });
  if (st !== Status.Success || eid === undefined) throw new Error("eid");
  return eid;
}

const fresh = new PileDB();
let n = 0;

const updated = new PileDB();
const one = eidAt(1);
const seeded = await updated.apply([{
  eid: one,
  off: 0,
  ctr: 1,
  type: "note",
  body,
}]);
if (seeded.stats[0] !== Status.Success) throw new Error("seed");
let off = 0;

Deno.bench("PileDB.apply new", async () => {
  n++;
  const res = await fresh.apply([{
    eid: eidAt(n),
    off: 0,
    ctr: 1,
    type: "note",
    body,
  }]);
  const st = res.stats[0];
  if (st !== Status.Success) throw new Error("apply");
  keep(res.eids.length);
});

Deno.bench("PileDB.apply update", async () => {
  off++;
  const res = await updated.apply([{
    eid: one,
    off,
    ctr: off,
    type: "note",
    body: repl,
  }]);
  const st = res.stats[0];
  if (st !== Status.Success) throw new Error("apply");
  keep(off);
});
