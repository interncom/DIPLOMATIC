// Benchmarks one PileDB apply, getEnt, and getRow.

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

const read = new PileDB();
const parent = eidAt(10);
const child = eidAt(11);
const tombEid = eidAt(12);
const miss = eidAt(13);
const bare = eidAt(14);
const link = eidAt(15);
const seededRead = await read.apply([
  { eid: parent, off: 0, ctr: 1, type: "note", body },
  {
    eid: child,
    off: 4,
    ctr: 2,
    type: "note",
    pid: parent,
    tags: ["a", "b"],
    body,
  },
  { eid: tombEid, off: 0, ctr: 1, type: "note", body },
  { eid: link, off: 0, ctr: 1, type: "note", pid: bare, body },
]);
if (seededRead.stats.some((s) => s !== Status.Success)) {
  throw new Error("seed");
}
const killed = await read.apply([{ eid: tombEid, off: 3, ctr: 2 }]);
if (killed.stats[0] !== Status.Success) throw new Error("tomb");

Deno.bench("PileDB.getEnt hit", async () => {
  const [ent, st] = await read.getEnt(child);
  if (st !== Status.Success || ent === undefined) throw new Error("getEnt");
  keep(ent.body[0] + ent.ctr + ent.type.length + (ent.tags?.length ?? 0));
});

Deno.bench("PileDB.getEnt plain", async () => {
  const [ent, st] = await read.getEnt(parent);
  if (st !== Status.Success || ent === undefined) throw new Error("getEnt");
  keep(ent.body[0] + ent.ctr);
});

Deno.bench("PileDB.getEnt miss", async () => {
  const [ent, st] = await read.getEnt(miss);
  if (st !== Status.Success || ent !== undefined) throw new Error("miss");
  keep(st);
});

Deno.bench("PileDB.getEnt tomb", async () => {
  const [ent, st] = await read.getEnt(tombEid);
  if (st !== Status.Success || ent !== undefined) throw new Error("tomb ent");
  keep(st);
});

Deno.bench("PileDB.getRow tomb", async () => {
  const [row, st] = await read.getRow(tombEid);
  if (st !== Status.Success || row === undefined || "type" in row) {
    throw new Error("tomb");
  }
  keep(row.ctr);
});

Deno.bench("PileDB.getRow bare", async () => {
  const [row, st] = await read.getRow(bare);
  if (st !== Status.Success || row !== undefined) throw new Error("bare");
  keep(st);
});
