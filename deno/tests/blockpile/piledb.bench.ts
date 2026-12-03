// Benchmarks PileDB apply, reads, idxs, checksum, save, load, and saveDirty on 1mm ents.

import { PileDB } from "../../../shared/blockpile/piledb.ts";
import {
  IPileStorage,
  readEach,
  writeEach,
} from "../../../shared/blockpile/storage/block.ts";
import { makeEID } from "../../../shared/codecs/eid.ts";
import { Status } from "../../../shared/consts.ts";
import { EntityID } from "../../../shared/types.ts";
import { err, ok, ValStat } from "../../../shared/valstat.ts";
import { FilePileStorage } from "../../src/storage/pilefile.ts";
import crypto from "../../src/crypto.ts";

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

const listN = 1_000_000;
const list = new PileDB();
let listParent: EntityID | undefined;
let tombList: EntityID | undefined;
const tombAt = 2;
for (let base = 0; base < listN; base += 8192) {
  const ops = [];
  const end = Math.min(listN, base + 8192);
  for (let i = base; i < end; i++) {
    const eid = eidAt(1_000 + i);
    if (i === 0) listParent = eid;
    if (i === tombAt) tombList = eid;
    ops.push({
      eid,
      off: i,
      ctr: 1,
      type: i % 5 === 0 ? "task" : "note",
      body,
      ...(i % 16 === 0 ? { tags: ["hot"] } : {}),
      ...(i % 32 === 1 && listParent !== undefined ? { pid: listParent } : {}),
    });
  }
  const listed = await list.apply(ops);
  if (listed.stats.some((s) => s !== Status.Success)) throw new Error("list");
}
if (listParent === undefined || tombList === undefined) throw new Error("seed");
const listKilled = await list.apply([{ eid: tombList, off: listN, ctr: 2 }]);
if (listKilled.stats[0] !== Status.Success) throw new Error("list tomb");
let noteN = 0;
let hotN = 0;
let kidN = 0;
for (let i = 0; i < listN; i++) {
  if (i % 5 === 0 || i === tombAt) continue;
  noteN++;
  if (i % 16 === 0) hotN++;
  if (i % 32 === 1) kidN++;
}
const when = new Date(created.getTime() + 7);
const heavy = { warmup: 1, n: 3 };

Deno.bench("PileDB.idxs type", heavy, () => {
  const [idxs, st] = list.idxs({ type: "note" });
  if (st !== Status.Success || idxs === undefined || idxs.length !== noteN) {
    throw new Error("type scan");
  }
  keep(idxs.length);
});

Deno.bench("PileDB.getEntities type", heavy, async () => {
  const [ents, st] = await list.getEntities({ type: "note" });
  if (st !== Status.Success || ents === undefined || ents.length !== noteN) {
    throw new Error("type");
  }
  keep(ents[0]?.body[0] ?? 0);
});

Deno.bench("PileDB.idxs tag", heavy, () => {
  const [idxs, st] = list.idxs({ type: "note", tag: "hot" });
  if (st !== Status.Success || idxs === undefined || idxs.length !== hotN) {
    throw new Error("tag scan");
  }
  keep(idxs.length);
});

Deno.bench("PileDB.getEntities tag", heavy, async () => {
  const [ents, st] = await list.getEntities({ type: "note", tag: "hot" });
  if (st !== Status.Success || ents === undefined || ents.length !== hotN) {
    throw new Error("tag");
  }
  keep(ents.length);
});

Deno.bench("PileDB.idxs pid", heavy, () => {
  const [idxs, st] = list.idxs({ type: "note", pid: listParent });
  if (st !== Status.Success || idxs === undefined || idxs.length !== kidN) {
    throw new Error("pid scan");
  }
  keep(idxs.length);
});

Deno.bench("PileDB.getEntities pid", heavy, async () => {
  const [ents, st] = await list.getEntities({ type: "note", pid: listParent });
  if (st !== Status.Success || ents === undefined || ents.length !== kidN) {
    throw new Error("pid");
  }
  keep(ents.length);
});

Deno.bench("PileDB.idxs time", () => {
  const [idxs, st] = list.idxs({ type: "note", updatedAt: when });
  if (st !== Status.Success || idxs === undefined || idxs.length !== 1) {
    throw new Error("time scan");
  }
  keep(idxs.length);
});

Deno.bench("PileDB.getEntities time", async () => {
  const [ents, st] = await list.getEntities({ type: "note", updatedAt: when });
  if (st !== Status.Success || ents === undefined || ents.length !== 1) {
    throw new Error("time");
  }
  keep(ents[0]?.ctr ?? 0);
});

Deno.bench("PileDB.idxs miss", () => {
  const [idxs, st] = list.idxs({ type: "missing" });
  if (st !== Status.Success || idxs === undefined || idxs.length !== 0) {
    throw new Error("miss scan");
  }
  keep(idxs.length);
});

Deno.bench("PileDB.getEntities miss", async () => {
  const [ents, st] = await list.getEntities({ type: "missing" });
  if (st !== Status.Success || ents === undefined || ents.length !== 0) {
    throw new Error("miss");
  }
  keep(st);
});

Deno.bench("PileDB.checksum", heavy, async () => {
  const [sum, st] = await list.checksum(crypto);
  if (st !== Status.Success || sum === undefined || sum.length !== 32) {
    throw new Error("sum");
  }
  keep(sum[0] ?? 0);
});

// MemPileStorage keeps bytes in a map, copying each write.
class MemPileStorage implements IPileStorage {
  files = new Map<string, Uint8Array>();

  // write copies bytes at path so a later edit does not change the file.
  async write(path: string, bytes: Uint8Array): Promise<ValStat<void>> {
    this.files.set(path, bytes.slice());
    return ok(undefined);
  }

  // read returns the bytes at path, or NotFound when path was never written.
  async read(path: string): Promise<ValStat<Uint8Array>> {
    const bytes = this.files.get(path);
    if (bytes === undefined) return err(Status.NotFound);
    return ok(bytes);
  }

  // writeMany stores every file through write.
  writeMany(files: readonly [string, Uint8Array][]): Promise<ValStat<void>> {
    return writeEach(this, files);
  }

  // readMany reads every path through read.
  readMany(paths: readonly string[]): Promise<ValStat<Uint8Array>[]> {
    return readEach(this, paths);
  }
}

// pileStore holds the 1mm pile. Load reads the files this save wrote.
const pileStore = new MemPileStorage();
const wrote = await list.save(pileStore);
if (wrote[1] !== Status.Success) throw new Error("save");

Deno.bench("PileDB.save", heavy, async () => {
  const saved = await list.save(pileStore);
  if (saved[1] !== Status.Success) throw new Error("save");
  keep(pileStore.files.size);
});

Deno.bench("PileDB.load", heavy, async () => {
  const restored = new PileDB();
  const readBack = await restored.load(pileStore);
  if (readBack[1] !== Status.Success) throw new Error("load");
  keep(restored.eids.num);
});

// dirtyStore is a second copy so saveDirty does not replace the files load reads.
const dirtyStore = new MemPileStorage();
const committed = await list.saveDirty(dirtyStore);
if (committed[1] !== Status.Success) throw new Error("saveDirty");

Deno.bench("PileDB.saveDirty quiet", heavy, async () => {
  const saved = await list.saveDirty(dirtyStore);
  if (saved[1] !== Status.Success) throw new Error("saveDirty");
  keep(dirtyStore.files.size);
});

// Ent 0 is a task in block 0. Each pass edits it in place, then writes that dirty set.
let touch = listN;
Deno.bench("PileDB.saveDirty update", heavy, async () => {
  touch++;
  const res = await list.apply([{
    eid: eidAt(1_000),
    off: touch,
    ctr: touch,
    type: "task",
    body: repl,
  }]);
  if (res.stats[0] !== Status.Success) throw new Error("apply");
  const saved = await list.saveDirty(dirtyStore);
  if (saved[1] !== Status.Success) throw new Error("saveDirty");
  keep(touch);
});

// Each pass appends one note past the 1mm, then writes that dirty set.
let added = 0;
Deno.bench("PileDB.saveDirty insert", heavy, async () => {
  const res = await list.apply([{
    eid: eidAt(1_000 + listN + added),
    off: 0,
    ctr: 1,
    type: "note",
    body,
  }]);
  added++;
  if (res.stats[0] !== Status.Success) throw new Error("apply");
  const saved = await list.saveDirty(dirtyStore);
  if (saved[1] !== Status.Success) throw new Error("saveDirty");
  keep(added);
});

// warmIdx is a note past block 0. getEnt faults its block and its head slots.
const warmIdx = 500_001;
const warmEid = eidAt(1_000 + warmIdx);
const warmed = await list.getEnt(warmEid);
if (warmed[1] !== Status.Success || warmed[0] === undefined) {
  throw new Error("warm");
}
keep(list.crds.getNum(warmIdx) ?? 0);
keep(list.upds.getNum(warmIdx) ?? 0);
keep(list.pids.getNum(warmIdx) ?? 0);
keep(list.typs.getNum(warmIdx) ?? 0);
keep(list.ctrs.getNum(warmIdx) ?? 0);
keep(warmed[0].body[0] ?? 0);

// warmDisk holds the 1mm pile, so a later save rewrites the dirty spans in place.
const warmDir = "/home/rdr/.cache/diplomatic-pile-bench/warm-upd";
await Deno.remove(warmDir, { recursive: true }).catch(() => undefined);
await Deno.mkdir(warmDir, { recursive: true });
const warmDisk = new FilePileStorage(warmDir);
const warmStored = await list.save(warmDisk);
if (warmStored[1] !== Status.Success) throw new Error("warm save");

// Each pass updates that one ent and fsyncs the dirty spans.
// Its block and the head columns are already resident.
let warmOff = listN;
Deno.bench("PileDB.apply update warm disk", async () => {
  warmOff++;
  const res = await list.apply([{
    eid: warmEid,
    off: warmOff,
    ctr: warmOff,
    type: "note",
    pid: listParent,
    body: repl,
  }]);
  if (res.stats[0] !== Status.Success) throw new Error("apply");
  const saved = await list.saveDirty(warmDisk);
  if (saved[1] !== Status.Success) throw new Error("saveDirty");
  keep(warmOff);
});
