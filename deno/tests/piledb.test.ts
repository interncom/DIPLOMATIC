// PileDB apply stores heads in columns and ent records in blocks. save writes that pile.

import {
  assertEquals,
  assertStrictEquals,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import { bytesEqual } from "../../shared/binary.ts";
import { Decoder } from "../../shared/codec.ts";
import { entRowCodec } from "../../shared/codecs/ent.ts";
import { blockSoftMaxLen } from "../../shared/blockpile/block.ts";
import { readU32 } from "../../shared/blockpile/bytes.ts";
import { colChunkBytes, unsetClk } from "../../shared/blockpile/column.ts";
import { noneIdx, PileDB } from "../../shared/blockpile/piledb.ts";
import {
  IPileStorage,
  readEach,
  writeEach,
} from "../../shared/blockpile/storage/block.ts";
import { makeEID } from "../../shared/codecs/eid.ts";
import { checksumEntRevs } from "../../shared/checksum.ts";
import { clkBytes, Status } from "../../shared/consts.ts";
import { EntityID, IOp } from "../../shared/types.ts";
import { err, ok, ValStat } from "../../shared/valstat.ts";
import crypto from "../src/crypto.ts";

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

// eidAt builds an eid whose id ends with n and whose created time is ms.
function eidAt(n: number, ms: number): EntityID {
  const id = new Uint8Array(8);
  id[0] = n & 0xff;
  id[1] = (n >>> 8) & 0xff;
  const [eid, st] = makeEID({ id, ts: new Date(ms) });
  if (st !== Status.Success || eid === undefined) throw new Error("eid");
  return eid;
}

// bodyAt returns the application body stored for eid index i.
function bodyAt(db: PileDB, i: number): Uint8Array | undefined {
  const coords = db.blockMap.get(i);
  if (coords === undefined) return undefined;
  const raw = db.blocks[coords[0]]?.get(coords[1]);
  if (raw === undefined || raw.byteLength === 0) return undefined;
  const [row, st] = new Decoder(raw).readStruct(entRowCodec);
  if (st !== Status.Success || row === undefined) throw new Error("ent");
  return row.body;
}

Deno.test("PileDB starts with empty heads, dicts, and body blocks", () => {
  const db = new PileDB();
  assertEquals(db.crds.width, clkBytes);
  assertEquals(db.upds.width, clkBytes);
  assertEquals(db.pids.width, 4);
  assertEquals(db.typs.width, 4);
  assertEquals(db.ctrs.width, 4);
  assertEquals(db.crds.bytes().byteLength, 0);
  assertEquals(db.upds.bytes().byteLength, 0);
  assertEquals(db.eids.num, 0);
  assertEquals(db.blocks.length, 0);
  assertEquals(db.blockMap.get(0), undefined);
});

Deno.test("PileDB apply stores a head, then updates it in place", async () => {
  const db = new PileDB();
  const eid = eidAt(1, 1_000);
  const body = new Uint8Array([1, 2, 3]);
  const next = new Uint8Array([9]);
  const op: IOp = {
    eid,
    off: 5,
    ctr: 1,
    type: "note",
    tags: ["a", "", "b", "a"],
    body,
  };
  const applied = await db.apply([op]);
  assertEquals(applied.stats, [Status.Success]);
  assertEquals(applied.eids.length, 1);
  assertEquals([...applied.types], ["note"]);
  assertEquals(db.eids.idx(eid), 0);
  assertEquals(db.crds.getNum(0), 1_000);
  assertEquals(db.upds.getNum(0), 1_005);
  assertEquals(db.pids.numAt(0), noneIdx);
  assertEquals(db.typDict.get(db.typs.getNum(0) ?? -1), "note");
  assertEquals(db.ctrs.getNum(0), 1);
  assertEquals(db.tags.getTags(0)?.map((c) => db.tagDict.get(c)), ["a", "b"]);
  assertEquals(db.blockMap.get(0), [0, 0]);
  assertEquals(bodyAt(db, 0), body);

  // The stored body is a copy.
  body[0] = 7;
  assertEquals(bodyAt(db, 0)?.[0], 1);

  const again = await db.apply([{
    eid,
    off: 5,
    ctr: 1,
    type: "note",
    body: next,
  }]);
  assertEquals(again.stats, [Status.NoChange]);
  assertEquals(again.eids, []);
  assertEquals(db.ctrs.getNum(0), 1);
  assertEquals(bodyAt(db, 0)?.[0], 1);

  // The same time with a greater counter wins.
  const tied = await db.apply([{
    eid,
    off: 5,
    ctr: 2,
    type: "note",
    body: next,
  }]);
  assertEquals(tied.stats, [Status.Success]);
  assertEquals(db.upds.getNum(0), 1_005);
  assertEquals(db.ctrs.getNum(0), 2);
  assertEquals(bodyAt(db, 0), next);

  const updated = await db.apply([{
    eid,
    off: 6,
    ctr: 3,
    type: "task",
    body: next,
  }]);
  assertEquals(updated.stats, [Status.Success]);
  assertEquals([...updated.types].sort(), ["note", "task"]);
  assertEquals(db.upds.getNum(0), 1_006);
  assertEquals(db.ctrs.getNum(0), 3);
  assertEquals(db.typDict.get(db.typs.getNum(0) ?? -1), "task");
  assertEquals(db.tags.getTags(0), undefined);
  assertEquals(db.blocks.length, 1);
  assertEquals(db.blocks[0]?.num, 1);
  assertEquals(bodyAt(db, 0), next);
});

Deno.test("PileDB apply keeps a tombstone and drops a stale mutate", async () => {
  const db = new PileDB();
  const eid = eidAt(2, 2_000);
  const body = new Uint8Array([4]);
  await db.apply([{ eid, off: 0, ctr: 1, type: "note", body }]);
  const deleted = await db.apply([{ eid, off: 10, ctr: 2 }]);
  assertEquals(deleted.stats, [Status.Success]);
  assertEquals([...deleted.types], ["note"]);
  assertEquals(db.typs.getNum(0), noneIdx);
  assertEquals(db.pids.numAt(0), noneIdx);
  assertEquals(db.crds.getNum(0), 2_000);
  assertEquals(db.upds.getNum(0), 2_010);
  assertEquals(db.ctrs.getNum(0), 2);
  assertEquals(bodyAt(db, 0), undefined);
  assertEquals(db.blocks[0]?.len(0), 0);
  assertEquals(db.blocks[0]?.num, 1);

  const stale = await db.apply([{
    eid,
    off: 10,
    ctr: 2,
    type: "note",
    body,
  }]);
  assertEquals(stale.stats, [Status.NoChange]);
  assertEquals(db.typs.getNum(0), noneIdx);

  // A greater counter at that time revives the ent.
  const tied = await db.apply([{
    eid,
    off: 10,
    ctr: 3,
    type: "note",
    body,
  }]);
  assertEquals(tied.stats, [Status.Success]);
  assertEquals(db.upds.getNum(0), 2_010);
  assertEquals(db.ctrs.getNum(0), 3);
  assertEquals(db.typDict.get(db.typs.getNum(0) ?? -1), "note");
  assertEquals(bodyAt(db, 0), body);

  const back = new Uint8Array([5]);
  const revived = await db.apply([{
    eid,
    off: 11,
    ctr: 4,
    type: "note",
    body: back,
  }]);
  assertEquals(revived.stats, [Status.Success]);
  assertEquals(db.typDict.get(db.typs.getNum(0) ?? -1), "note");
  assertEquals(bodyAt(db, 0), back);

  // A live body of length 0 keeps the type. The entry holds the ent record.
  const cleared = await db.apply([{
    eid,
    off: 12,
    ctr: 5,
    type: "note",
    body: new Uint8Array(0),
  }]);
  assertEquals(cleared.stats, [Status.Success]);
  assertEquals(db.typDict.get(db.typs.getNum(0) ?? -1), "note");
  assertEquals(bodyAt(db, 0), undefined);
  const clearedLen = db.blocks[0]?.len(0);
  assertEquals(clearedLen !== undefined && clearedLen > 0, true);
  assertEquals(db.blocks[0]?.num, 1);
});

Deno.test("PileDB apply interns a new pid and spills a full block", async () => {
  const db = new PileDB();
  const child = eidAt(3, 3_000);
  const parent = eidAt(4, 4_000);
  const body = new Uint8Array([8]);
  const first = await db.apply([{
    eid: child,
    off: 0,
    ctr: 1,
    type: "note",
    pid: parent,
    body,
  }]);
  assertEquals(first.stats, [Status.Success]);
  assertEquals(db.eids.idx(child), 0);
  assertEquals(db.eids.idx(parent), 1);
  assertEquals(db.pids.getNum(0), 1);
  assertEquals(db.blockMap.get(1), [0, 1]);
  assertEquals(db.typs.getNum(1), noneIdx);
  assertEquals(db.crds.getNum(1), unsetClk);
  assertEquals(db.upds.getNum(1), unsetClk);
  assertEquals(db.ctrs.getNum(1), 0);
  assertEquals(db.tags.getTags(1), undefined);
  assertEquals(db.blocks[0]?.num, 2);
  assertEquals(db.crds.num, 2);

  const parentBody = new Uint8Array([9]);
  const second = await db.apply([{
    eid: parent,
    off: 0,
    ctr: 1,
    type: "note",
    body: parentBody,
  }]);
  assertEquals(second.stats, [Status.Success]);
  assertEquals(db.crds.num, 2);
  assertEquals(db.blockMap.get(1), [0, 1]);
  assertEquals(bodyAt(db, 1), parentBody);

  const big = new Uint8Array(blockSoftMaxLen);
  const wide = eidAt(5, 5_000);
  const last = eidAt(6, 6_000);
  const spilled = await db.apply([
    { eid: wide, off: 0, ctr: 1, type: "note", body: big },
    { eid: last, off: 0, ctr: 1, type: "note", body },
  ]);
  assertEquals(spilled.stats, [Status.Success, Status.Success]);
  assertEquals(db.blocks.length, 2);
  assertEquals(db.blockMap.get(db.eids.idx(wide) ?? -1), [0, 2]);
  assertEquals(db.blockMap.get(db.eids.idx(last) ?? -1), [1, 0]);
});

Deno.test("PileDB apply rejects a bad time and a counter past u32", async () => {
  const db = new PileDB();
  const eid = eidAt(7, 7_000);
  const body = new Uint8Array([1]);
  const bad = await db.apply([
    { eid, off: -1, ctr: 1, type: "note", body },
    { eid, off: 1.5, ctr: 1, type: "note", body },
    { eid, off: 0, ctr: 0x100000000, type: "note", body },
  ]);
  assertEquals(bad.stats, [
    Status.InvalidParam,
    Status.InvalidParam,
    Status.InvalidParam,
  ]);
  assertEquals(bad.eids, []);
  assertEquals(db.eids.num, 0);
  assertEquals(db.blocks.length, 0);
});

Deno.test("PileDB getEnt returns a live ent and getRow keeps a tombstone", async () => {
  const db = new PileDB();
  const missing = eidAt(8, 8_000);
  const [none, noneSt] = await db.getEnt(missing);
  const [noneRow, noneRowSt] = await db.getRow(missing);
  assertEquals(noneSt, Status.Success);
  assertEquals(none, undefined);
  assertEquals(noneRowSt, Status.Success);
  assertEquals(noneRow, undefined);

  const child = eidAt(3, 3_000);
  const parent = eidAt(4, 4_000);
  const extra = eidAt(5, 5_000);
  const body = new Uint8Array([8, 9]);
  const stored = await db.apply([
    {
      eid: child,
      off: 1,
      ctr: 1,
      type: "note",
      pid: parent,
      tags: ["a", "", "b", "a"],
      body,
    },
    { eid: extra, off: 0, ctr: 1, type: "task", body },
  ]);
  assertEquals(stored.stats, [Status.Success, Status.Success]);

  // The parent index is reserved. Its times stay unset, so it has no row.
  const [bare, bareSt] = await db.getRow(parent);
  const [bareEnt, bareEntSt] = await db.getEnt(parent);
  assertEquals(bareSt, Status.Success);
  assertEquals(bare, undefined);
  assertEquals(bareEntSt, Status.Success);
  assertEquals(bareEnt, undefined);

  const [ent, entSt] = await db.getEnt(child);
  const [row, rowSt] = await db.getRow(child);
  assertEquals(entSt, Status.Success);
  assertEquals(rowSt, Status.Success);
  if (ent === undefined || row === undefined || !("type" in row)) {
    throw new Error("ent");
  }
  assertEquals(ent, row);
  assertEquals(bytesEqual(ent.eid, child), true);
  assertEquals(bytesEqual(ent.pid ?? new Uint8Array(), parent), true);
  assertStrictEquals(ent.pid?.buffer, db.eids.bytes().buffer);
  assertEquals(ent.tags, ["a", "b"]);
  assertEquals(ent.type, "note");
  assertEquals(ent.createdAt, new Date(3_000));
  assertEquals(ent.updatedAt, new Date(3_001));
  assertEquals(ent.ctr, 1);
  assertEquals(ent.body, bodyAt(db, 0));
  assertEquals(ent.body, body);

  const cleared = await db.apply([{
    eid: child,
    off: 2,
    ctr: 2,
    type: "note",
    body: new Uint8Array(0),
  }]);
  assertEquals(cleared.stats, [Status.Success]);
  const [empty, emptySt] = await db.getEnt(child);
  assertEquals(emptySt, Status.Success);
  if (empty === undefined) throw new Error("empty");
  assertEquals(empty.type, "note");
  assertEquals(empty.tags, undefined);
  assertEquals(empty.pid, undefined);
  assertEquals(empty.body.byteLength, 0);
  assertEquals(empty.updatedAt, new Date(3_002));
  assertEquals(empty.ctr, 2);

  const deleted = await db.apply([{ eid: child, off: 3, ctr: 3 }]);
  assertEquals(deleted.stats, [Status.Success]);
  const [gone, goneSt] = await db.getEnt(child);
  const [tomb, tombSt] = await db.getRow(child);
  assertEquals(goneSt, Status.Success);
  assertEquals(gone, undefined);
  assertEquals(tombSt, Status.Success);
  assertEquals(tomb, {
    eid: child,
    updatedAt: new Date(3_003),
    ctr: 3,
  });

  db.blocks.pop();
  const [bad, badSt] = await db.getEnt(extra);
  const [badRow, badRowSt] = await db.getRow(extra);
  assertEquals(bad, undefined);
  assertEquals(badSt, Status.DatabaseError);
  assertEquals(badRow, undefined);
  assertEquals(badRowSt, Status.DatabaseError);
});

Deno.test("PileDB getEntities lists live ents by type, pid, tag, and time", async () => {
  const db = new PileDB();
  const [empty, emptySt] = await db.getEntities({ type: "note" });
  assertEquals(emptySt, Status.Success);
  assertEquals(empty, []);
  const [emptyN, emptyNSt] = await db.countEntities({ type: "note" });
  assertEquals(emptyNSt, Status.Success);
  assertEquals(emptyN, 0);

  const parent = eidAt(5, 5_000);
  const a = eidAt(1, 1_000);
  const b = eidAt(2, 2_000);
  const c = eidAt(3, 3_000);
  const d = eidAt(4, 4_000);
  const body = new Uint8Array([1]);
  const stored = await db.apply([
    { eid: parent, off: 0, ctr: 1, type: "note", body },
    {
      eid: a,
      off: 0,
      ctr: 1,
      type: "note",
      pid: parent,
      tags: ["hot", "hat"],
      body,
    },
    { eid: b, off: 0, ctr: 1, type: "note", tags: ["hot"], body },
    { eid: c, off: 0, ctr: 1, type: "task", pid: parent, tags: ["hot"], body },
    { eid: d, off: 0, ctr: 1, type: "note", tags: ["cup"], body },
  ]);
  assertEquals(stored.stats, [
    Status.Success,
    Status.Success,
    Status.Success,
    Status.Success,
    Status.Success,
  ]);

  const ids = (ents: { eid: EntityID }[] | undefined) =>
    ents?.map((ent) => ent.eid);

  const [notes, noteSt] = await db.getEntities({ type: "note" });
  assertEquals(noteSt, Status.Success);
  assertEquals(ids(notes), [parent, a, b, d]);
  const [noteN, noteNSt] = await db.countEntities({ type: "note" });
  assertEquals(noteNSt, Status.Success);
  assertEquals(noteN, 4);
  const [taskN, taskNSt] = await db.countEntities({ type: "task" });
  assertEquals(taskNSt, Status.Success);
  assertEquals(taskN, 1);
  assertEquals(notes?.[1]?.tags, ["hot", "hat"]);
  assertEquals(bytesEqual(notes?.[1]?.pid ?? new Uint8Array(), parent), true);
  assertEquals(notes?.[1]?.body, bodyAt(db, db.eids.idx(a) ?? -1));

  const deleted = await db.apply([{ eid: d, off: 1, ctr: 2 }]);
  assertEquals(deleted.stats, [Status.Success]);
  const [live, liveSt] = await db.getEntities({ type: "note" });
  assertEquals(liveSt, Status.Success);
  assertEquals(ids(live), [parent, a, b]);
  const [liveN, liveNSt] = await db.countEntities({ type: "note" });
  assertEquals(liveNSt, Status.Success);
  assertEquals(liveN, 3);
  const [missN, missNSt] = await db.countEntities({ type: "missing" });
  assertEquals(missNSt, Status.Success);
  assertEquals(missN, 0);

  const [kids, kidSt] = await db.getEntities({ type: "note", pid: parent });
  assertEquals(kidSt, Status.Success);
  assertEquals(ids(kids), [a]);
  const [tasks, taskSt] = await db.getEntities({ type: "task", pid: parent });
  assertEquals(taskSt, Status.Success);
  assertEquals(ids(tasks), [c]);
  const [noPid, noPidSt] = await db.getEntities({
    type: "note",
    pid: eidAt(9, 9_000),
  });
  assertEquals(noPidSt, Status.Success);
  assertEquals(noPid, []);

  const [hot, hotSt] = await db.getEntities({ type: "note", tag: "hot" });
  assertEquals(hotSt, Status.Success);
  assertEquals(ids(hot), [a, b]);
  const [pref, prefSt] = await db.getEntities({
    type: "note",
    tag: { prefix: "h" },
  });
  assertEquals(prefSt, Status.Success);
  assertEquals(ids(pref), [a, b]);
  const [span, spanSt] = await db.getEntities({
    type: "note",
    tag: { range: { start: "hat", end: "hot", excludeEnd: true } },
  });
  assertEquals(spanSt, Status.Success);
  assertEquals(ids(span), [a]);
  const [badTag, badTagSt] = await db.getEntities({
    type: "missing",
    tag: { range: { start: "z", end: "a" } },
  });
  assertEquals(badTag, undefined);
  assertEquals(badTagSt, Status.InvalidParam);
  const [blank, blankSt] = await db.getEntities({ type: "note", tag: "" });
  assertEquals(blankSt, Status.Success);
  assertEquals(blank, []);
  const [blankPre, blankPreSt] = await db.getEntities({
    type: "note",
    tag: { prefix: "" },
  });
  assertEquals(blankPreSt, Status.Success);
  assertEquals(blankPre, []);

  const [at, atSt] = await db.getEntities({
    type: "note",
    updatedAt: new Date(2_000),
  });
  assertEquals(atSt, Status.Success);
  assertEquals(ids(at), [b]);
  const [times, timeSt] = await db.getEntities({
    type: "note",
    updatedAt: {
      range: {
        start: new Date(1_000),
        end: new Date(2_000),
        excludeStart: true,
      },
    },
  });
  assertEquals(timeSt, Status.Success);
  assertEquals(ids(times), [b]);
  const [badTime, badTimeSt] = await db.getEntities({
    type: "note",
    updatedAt: { range: { start: new Date(3), end: new Date(1) } },
  });
  assertEquals(badTime, undefined);
  assertEquals(badTimeSt, Status.InvalidParam);
  const [miss, missSt] = await db.getEntities({ type: "missing" });
  assertEquals(missSt, Status.Success);
  assertEquals(miss, []);

  db.blocks.pop();
  const [broke, brokeSt] = await db.getEntities({ type: "note" });
  assertEquals(broke, undefined);
  assertEquals(brokeSt, Status.DatabaseError);
  const [stillN, stillNSt] = await db.countEntities({ type: "note" });
  assertEquals(stillNSt, Status.Success);
  assertEquals(stillN, 3);
});

Deno.test("PileDB checksum covers live rows and tombstones", async () => {
  const db = new PileDB();
  const [empty, emptySt] = await db.checksum(crypto);
  assertEquals(emptySt, Status.Success);
  const blank = await crypto.blake3(new Uint8Array(0));
  if (empty === undefined) throw new Error("empty");
  assertEquals(bytesEqual(empty, blank), true);

  const note = eidAt(1, 1_000);
  const task = eidAt(2, 2_000);
  const bare = eidAt(3, 3_000);
  const body = new Uint8Array([7]);
  const stored = await db.apply([
    { eid: note, off: 10, ctr: 1, type: "note", body },
    {
      eid: task,
      off: 20,
      ctr: 4,
      type: "task",
      pid: bare,
      tags: ["hot"],
      body,
    },
  ]);
  assertEquals(stored.stats, [Status.Success, Status.Success]);
  const bareIdx = db.eids.idx(bare);
  assertEquals(bareIdx !== undefined, true);
  assertEquals(db.blockMap.get(bareIdx ?? -1), [0, 2]);

  // Expected revs are reversed, so the digest does not depend on row order.
  const [live, liveSt] = await db.checksum(crypto);
  const [expectLive, liveEx] = await checksumEntRevs([
    { eid: task, updatedAt: new Date(2_020), ctr: 4 },
    { eid: note, updatedAt: new Date(1_010), ctr: 1 },
  ], crypto);
  assertEquals(liveSt, Status.Success);
  assertEquals(liveEx, Status.Success);
  if (live === undefined || expectLive === undefined) throw new Error("live");
  assertEquals(bytesEqual(live, expectLive), true);

  const killed = await db.apply([{ eid: note, off: 30, ctr: 2 }]);
  assertEquals(killed.stats, [Status.Success]);
  const [tomb, tombSt] = await db.checksum(crypto);
  const [expectTomb, tombEx] = await checksumEntRevs([
    { eid: note, updatedAt: new Date(1_030), ctr: 2 },
    { eid: task, updatedAt: new Date(2_020), ctr: 4 },
  ], crypto);
  assertEquals(tombSt, Status.Success);
  assertEquals(tombEx, Status.Success);
  if (tomb === undefined || expectTomb === undefined) throw new Error("tomb");
  assertEquals(bytesEqual(tomb, expectTomb), true);
  assertEquals(bytesEqual(tomb, live), false);

  // A missing body does not change the digest. Checksum reads heads only.
  db.blocks.pop();
  const [headOnly, headSt] = await db.checksum(crypto);
  assertEquals(headSt, Status.Success);
  if (headOnly === undefined) throw new Error("head");
  assertEquals(bytesEqual(headOnly, tomb), true);
});

Deno.test("PileDB clear drops live rows, tombstones, and bare pids", async () => {
  const db = new PileDB();
  const note = eidAt(1, 1_000);
  const task = eidAt(2, 2_000);
  const bare = eidAt(3, 3_000);
  const stored = await db.apply([
    {
      eid: note,
      off: 10,
      ctr: 1,
      type: "note",
      tags: ["a"],
      body: new Uint8Array([1]),
    },
    {
      eid: task,
      off: 20,
      ctr: 1,
      type: "task",
      pid: bare,
      body: new Uint8Array([2]),
    },
  ]);
  assertEquals(stored.stats, [Status.Success, Status.Success]);
  const killed = await db.apply([{ eid: note, off: 30, ctr: 2 }]);
  assertEquals(killed.stats, [Status.Success]);

  assertEquals(await db.clear(), Status.Success);
  assertEquals(db.eids.num, 0);
  assertEquals(db.eids.idx(bare), undefined);
  assertEquals(db.typDict.idx("note"), undefined);
  assertEquals(db.tagDict.idx("a"), undefined);
  assertEquals(db.tags.num, 0);
  assertEquals(db.blocks.length, 0);
  assertEquals(db.blockMap.get(0), undefined);
  assertEquals(db.crds.num, 0);
  assertEquals(db.upds.num, 0);
  assertEquals(db.pids.num, 0);
  assertEquals(db.typs.num, 0);
  assertEquals(db.ctrs.num, 0);

  const [ent, entSt] = await db.getEnt(note);
  assertEquals(entSt, Status.Success);
  assertEquals(ent, undefined);
  const [row, rowSt] = await db.getRow(note);
  assertEquals(rowSt, Status.Success);
  assertEquals(row, undefined);
  const [list, listSt] = await db.getEntities({ type: "task" });
  assertEquals(listSt, Status.Success);
  assertEquals(list, []);
  const [n, nSt] = await db.countEntities({ type: "task" });
  assertEquals(nSt, Status.Success);
  assertEquals(n, 0);
  const [sum, sumSt] = await db.checksum(crypto);
  const blank = await crypto.blake3(new Uint8Array(0));
  assertEquals(sumSt, Status.Success);
  if (sum === undefined) throw new Error("sum");
  assertEquals(bytesEqual(sum, blank), true);

  const again = await db.apply([
    { eid: note, off: 10, ctr: 1, type: "note", body: new Uint8Array([9]) },
  ]);
  assertEquals(again.stats, [Status.Success]);
  assertEquals(db.eids.idx(note), 0);
  const [back, backSt] = await db.getEnt(note);
  assertEquals(backSt, Status.Success);
  assertEquals(back?.body, new Uint8Array([9]));
});

Deno.test("PileDB save and load round-trip the pile", async () => {
  const store = new MemPileStorage();
  const empty = new PileDB();
  assertEquals(await empty.save(store), [undefined, Status.Success]);
  const dirty = new PileDB();
  const stray = eidAt(9, 9_000);
  await dirty.apply([{
    eid: stray,
    off: 0,
    ctr: 1,
    type: "note",
    body: new Uint8Array([7]),
  }]);
  assertEquals(await dirty.load(store), [undefined, Status.Success]);
  assertEquals(dirty.eids.num, 0);
  assertEquals(dirty.blocks.length, 0);
  assertEquals(dirty.blockMap.get(0), undefined);
  assertEquals(dirty.crds.num, 0);
  assertEquals(dirty.pids.blank, noneIdx);
  assertEquals(dirty.typs.blank, noneIdx);

  const db = new PileDB();
  const child = eidAt(3, 3_000);
  const parent = eidAt(4, 4_000);
  const gone = eidAt(5, 5_000);
  const wide = eidAt(6, 6_000);
  const last = eidAt(7, 7_000);
  const body = new Uint8Array([8, 9]);
  const big = new Uint8Array(blockSoftMaxLen);
  const stored = await db.apply([
    {
      eid: child,
      off: 1,
      ctr: 1,
      type: "note",
      pid: parent,
      tags: ["a", "", "ü", "a"],
      body,
    },
    { eid: gone, off: 0, ctr: 1, type: "task", body: new Uint8Array([4]) },
    { eid: wide, off: 0, ctr: 1, type: "note", body: big },
    { eid: last, off: 2, ctr: 3, type: "note", body: new Uint8Array(0) },
  ]);
  assertEquals(stored.stats, [
    Status.Success,
    Status.Success,
    Status.Success,
    Status.Success,
  ]);
  const deleted = await db.apply([{ eid: gone, off: 10, ctr: 2 }]);
  assertEquals(deleted.stats, [Status.Success]);
  assertEquals(db.blocks.length, 2);
  const [sum, sumSt] = await db.checksum(crypto);
  assertEquals(sumSt, Status.Success);
  if (sum === undefined) throw new Error("sum");

  assertEquals(await db.save(store), [undefined, Status.Success]);
  assertEquals([...store.files.keys()].sort(), [
    "block00000000.blk",
    "block00000001.blk",
    "blockmap-bodies.map",
    "crds.cnt",
    "crds00000000.col",
    "ctrs.cnt",
    "ctrs00000000.col",
    "eidorder.ord",
    "eids00000000.eid",
    "leaf00000000.ord",
    "pids.cnt",
    "pids00000000.col",
    "strdict-tag.str",
    "strdict-typ.str",
    "tags.cnt",
    "tags00000000.tag",
    "typs.cnt",
    "typs00000000.col",
    "upds.cnt",
    "upds00000000.col",
  ]);

  const loaded = new PileDB();
  assertEquals(await loaded.load(store), [undefined, Status.Success]);
  assertEquals(loaded.eids.num, db.eids.num);
  assertEquals(loaded.blocks.length, 2);
  assertEquals(loaded.blockMap.get(loaded.eids.idx(child) ?? -1), [0, 0]);
  assertEquals(loaded.blockMap.get(loaded.eids.idx(parent) ?? -1), [0, 1]);
  assertEquals(loaded.blockMap.get(loaded.eids.idx(wide) ?? -1), [0, 3]);
  assertEquals(loaded.blockMap.get(loaded.eids.idx(last) ?? -1), [1, 0]);
  assertEquals(loaded.pids.getNum(0), loaded.eids.idx(parent));
  assertEquals(loaded.typs.getNum(loaded.eids.idx(parent) ?? -1), noneIdx);
  assertEquals(loaded.crds.getNum(loaded.eids.idx(parent) ?? -1), unsetClk);
  assertEquals(loaded.upds.getNum(loaded.eids.idx(parent) ?? -1), unsetClk);
  assertEquals(loaded.ctrs.getNum(loaded.eids.idx(parent) ?? -1), 0);
  assertEquals(loaded.pids.blank, noneIdx);
  assertEquals(loaded.typs.blank, noneIdx);
  assertEquals(loaded.ctrs.blank, 0);
  assertEquals(loaded.crds.blank, unsetClk);
  assertEquals(loaded.upds.blank, unsetClk);

  const [ent, entSt] = await loaded.getEnt(child);
  assertEquals(entSt, Status.Success);
  if (ent === undefined) throw new Error("ent");
  assertEquals(bytesEqual(ent.eid, child), true);
  assertEquals(bytesEqual(ent.pid ?? new Uint8Array(), parent), true);
  assertEquals(ent.tags, ["a", "ü"]);
  assertEquals(ent.type, "note");
  assertEquals(ent.createdAt, new Date(3_000));
  assertEquals(ent.updatedAt, new Date(3_001));
  assertEquals(ent.ctr, 1);
  assertEquals(ent.body, new Uint8Array([8, 9]));
  assertEquals(ent.body, bodyAt(loaded, 0));

  const [bare, bareSt] = await loaded.getRow(parent);
  assertEquals(bareSt, Status.Success);
  assertEquals(bare, undefined);
  const [tomb, tombSt] = await loaded.getRow(gone);
  assertEquals(tombSt, Status.Success);
  assertEquals(tomb, { eid: gone, updatedAt: new Date(5_010), ctr: 2 });
  const [live, liveSt] = await loaded.getEnt(gone);
  assertEquals(liveSt, Status.Success);
  assertEquals(live, undefined);

  const [emptyBody, emptyBodySt] = await loaded.getEnt(last);
  assertEquals(emptyBodySt, Status.Success);
  if (emptyBody === undefined) throw new Error("empty");
  assertEquals(emptyBody.body.byteLength, 0);
  assertEquals(emptyBody.ctr, 3);
  const [wideEnt, wideSt] = await loaded.getEnt(wide);
  assertEquals(wideSt, Status.Success);
  if (wideEnt === undefined) throw new Error("wide");
  assertEquals(wideEnt.body.byteLength, blockSoftMaxLen);
  assertEquals(wideEnt.body[0], 0);

  const [loadedSum, loadedSumSt] = await loaded.checksum(crypto);
  assertEquals(loadedSumSt, Status.Success);
  if (loadedSum === undefined) throw new Error("loaded");
  assertEquals(bytesEqual(loadedSum, sum), true);

  const [list, listSt] = await loaded.getEntities({ type: "note" });
  assertEquals(listSt, Status.Success);
  if (list === undefined) throw new Error("list");
  assertEquals(list.length, 3);

  // A later write lands in the restored block.
  const next = new Uint8Array([3]);
  const updated = await loaded.apply([{
    eid: child,
    off: 4,
    ctr: 2,
    type: "note",
    pid: parent,
    tags: ["a", "ü"],
    body: next,
  }]);
  assertEquals(updated.stats, [Status.Success]);
  assertEquals(loaded.blocks.length, 2);
  assertEquals(bodyAt(loaded, 0), next);
  assertEquals(db.blocks.length, 2);
  assertEquals(bodyAt(db, 0), new Uint8Array([8, 9]));

  // A shorter pile does not read a leftover higher block file.
  assertEquals(await loaded.clear(), Status.Success);
  assertEquals(await loaded.save(store), [undefined, Status.Success]);
  assertEquals(store.files.has("block00000001.blk"), true);
  const again = new PileDB();
  await again.apply([{
    eid: stray,
    off: 0,
    ctr: 1,
    type: "note",
    body: new Uint8Array([1]),
  }]);
  assertEquals(await again.load(store), [undefined, Status.Success]);
  assertEquals(again.blocks.length, 0);
  assertEquals(again.eids.num, 0);
  const [none, noneSt] = await again.getEnt(child);
  assertEquals(noneSt, Status.Success);
  assertEquals(none, undefined);
});

Deno.test("PileDB load keeps the pile when a file is missing", async () => {
  const db = new PileDB();
  const eid = eidAt(1, 1_000);
  const body = new Uint8Array([1, 2]);
  await db.apply([{ eid, off: 5, ctr: 1, type: "note", body }]);
  const store = new MemPileStorage();
  assertEquals(await db.save(store), [undefined, Status.Success]);
  store.files.delete("upds.cnt");

  const other = new PileDB();
  const kept = eidAt(2, 2_000);
  await other.apply([{
    eid: kept,
    off: 0,
    ctr: 4,
    type: "task",
    body: new Uint8Array([9]),
  }]);
  assertEquals(await other.load(store), [undefined, Status.NotFound]);
  assertEquals(other.eids.idx(kept), 0);
  assertEquals(other.eids.idx(eid), undefined);
  assertEquals(other.blocks.length, 1);
  const [ent, st] = await other.getEnt(kept);
  assertEquals(st, Status.Success);
  if (ent === undefined) throw new Error("ent");
  assertEquals(ent.type, "task");
  assertEquals(ent.ctr, 4);
  assertEquals(ent.body, new Uint8Array([9]));
});

// FailPileStorage drops writes while fail is set.
class FailPileStorage implements IPileStorage {
  files = new Map<string, Uint8Array>();
  fail = true;

  // write stores bytes unless fail is set.
  async write(path: string, bytes: Uint8Array): Promise<ValStat<void>> {
    if (this.fail) return err(Status.StorageError);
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

// headFiles are the pile files a load expects, besides body blocks and gen.
const headFiles = [
  "blockmap-bodies.map",
  "crds.cnt",
  "crds00000000.col",
  "ctrs.cnt",
  "ctrs00000000.col",
  "eidorder.ord",
  "eids00000000.eid",
  "leaf00000000.ord",
  "pids.cnt",
  "strdict-tag.str",
  "strdict-typ.str",
  "tags.cnt",
  "tags00000000.tag",
  "typs.cnt",
  "typs00000000.col",
  "upds.cnt",
  "upds00000000.col",
];

Deno.test("saveDirty writes changed files and keeps the save counter", async () => {
  const db = new PileDB();
  const store = new MemPileStorage();
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  assertEquals(store.files.size, 0);

  const big = new Uint8Array(blockSoftMaxLen);
  big[0] = 7;
  const wide = eidAt(1, 1_000);
  const small = eidAt(2, 2_000);
  const first = await db.apply([{
    eid: wide,
    off: 1,
    ctr: 1,
    type: "note",
    body: big,
  }]);
  assertEquals(first.stats, [Status.Success]);
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  assertEquals(
    [...store.files.keys()].sort(),
    [
      ...headFiles,
      "block00000000.blk",
      "gen",
    ].sort(),
  );
  const gen1 = store.files.get("gen");
  const block0 = store.files.get("block00000000.blk");
  const tags = store.files.get("strdict-tag.str");
  const typs = store.files.get("strdict-typ.str");
  if (
    gen1 === undefined || block0 === undefined || tags === undefined ||
    typs === undefined
  ) {
    throw new Error("files");
  }
  assertEquals(readU32(gen1, 0), 1);

  // The full block stays. A new ent of the same type takes the next block.
  const second = await db.apply([{
    eid: small,
    off: 1,
    ctr: 1,
    type: "note",
    body: new Uint8Array([1]),
  }]);
  assertEquals(second.stats, [Status.Success]);
  assertEquals(db.blockMap.get(1), [1, 0]);
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  assertStrictEquals(store.files.get("block00000000.blk"), block0);
  assertStrictEquals(store.files.get("strdict-tag.str"), tags);
  assertStrictEquals(store.files.get("strdict-typ.str"), typs);
  if (store.files.get("block00000001.blk") === undefined) {
    throw new Error("block1");
  }
  const gen2 = store.files.get("gen");
  const map = store.files.get("blockmap-bodies.map");
  const eidFile = store.files.get("eids00000000.eid");
  const eidOrder = store.files.get("eidorder.ord");
  const leafFile = store.files.get("leaf00000000.ord");
  const tagChunk = store.files.get("tags00000000.tag");
  if (
    gen2 === undefined || map === undefined || eidFile === undefined ||
    eidOrder === undefined || leafFile === undefined || tagChunk === undefined
  ) {
    throw new Error("gen");
  }
  assertEquals(readU32(gen2, 0), 2);

  // Nothing new, and an older op, leave the counter where it is.
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  assertStrictEquals(store.files.get("gen"), gen2);
  const stale = await db.apply([{
    eid: small,
    off: 0,
    ctr: 1,
    type: "note",
    body: new Uint8Array([9]),
  }]);
  assertEquals(stale.stats, [Status.NoChange]);
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  assertStrictEquals(store.files.get("gen"), gen2);

  // Load learns the counter, so the next save still skips a quiet file.
  const loaded = new PileDB();
  assertEquals(await loaded.load(store), [undefined, Status.Success]);
  const [ent, entSt] = await loaded.getEnt(small);
  assertEquals(entSt, Status.Success);
  assertEquals(ent?.body, new Uint8Array([1]));
  const crdsFile = store.files.get("crds00000000.col");
  const crdsCnt = store.files.get("crds.cnt");
  const typsFile = store.files.get("typs00000000.col");
  const typsCnt = store.files.get("typs.cnt");
  const pidsCnt = store.files.get("pids.cnt");
  const updsFile = store.files.get("upds00000000.col");
  const ctrsFile = store.files.get("ctrs00000000.col");
  if (
    crdsFile === undefined || crdsCnt === undefined || typsFile === undefined ||
    typsCnt === undefined || pidsCnt === undefined || updsFile === undefined ||
    ctrsFile === undefined
  ) {
    throw new Error("cols");
  }
  const edited = await loaded.apply([{
    eid: small,
    off: 4,
    ctr: 2,
    type: "note",
    body: new Uint8Array([3]),
  }]);
  assertEquals(edited.stats, [Status.Success]);
  assertEquals(await loaded.saveDirty(store), [undefined, Status.Success]);
  assertStrictEquals(store.files.get("crds00000000.col"), crdsFile);
  assertStrictEquals(store.files.get("crds.cnt"), crdsCnt);
  assertStrictEquals(store.files.get("typs00000000.col"), typsFile);
  assertStrictEquals(store.files.get("typs.cnt"), typsCnt);
  assertEquals(store.files.get("pids00000000.col"), undefined);
  assertStrictEquals(store.files.get("pids.cnt"), pidsCnt);
  assertEquals(store.files.get("upds00000000.col") !== updsFile, true);
  assertEquals(store.files.get("ctrs00000000.col") !== ctrsFile, true);
  assertStrictEquals(store.files.get("block00000000.blk"), block0);
  assertStrictEquals(store.files.get("strdict-tag.str"), tags);
  assertStrictEquals(store.files.get("strdict-typ.str"), typs);
  assertStrictEquals(store.files.get("blockmap-bodies.map"), map);
  assertStrictEquals(store.files.get("eids00000000.eid"), eidFile);
  assertStrictEquals(store.files.get("eidorder.ord"), eidOrder);
  assertStrictEquals(store.files.get("leaf00000000.ord"), leafFile);
  assertStrictEquals(store.files.get("tags00000000.tag"), tagChunk);
  const gen3 = store.files.get("gen");
  if (gen3 === undefined) throw new Error("gen");
  assertEquals(readU32(gen3, 0), 3);
});

Deno.test("a failed saveDirty keeps the dirty files and the counter", async () => {
  const db = new PileDB();
  const store = new FailPileStorage();
  const eid = eidAt(1, 1_000);
  const applied = await db.apply([{
    eid,
    off: 1,
    ctr: 1,
    type: "note",
    body: new Uint8Array([1]),
  }]);
  assertEquals(applied.stats, [Status.Success]);
  assertEquals(await db.saveDirty(store), [undefined, Status.StorageError]);
  assertEquals(store.files.size, 0);

  // The retry is still the first save, so the empty tag dict is written.
  store.fail = false;
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  if (store.files.get("strdict-tag.str") === undefined) throw new Error("tag");
  const gen1 = store.files.get("gen");
  if (gen1 === undefined) throw new Error("gen");
  assertEquals(readU32(gen1, 0), 1);
  const loaded = new PileDB();
  assertEquals(await loaded.load(store), [undefined, Status.Success]);
  const [ent, entSt] = await loaded.getEnt(eid);
  assertEquals(entSt, Status.Success);
  assertEquals(ent?.body, new Uint8Array([1]));

  // A later failure must not make the next save look like the first.
  const tag = store.files.get("strdict-tag.str");
  store.fail = true;
  const again = await db.apply([{
    eid,
    off: 4,
    ctr: 2,
    type: "note",
    body: new Uint8Array([2]),
  }]);
  assertEquals(again.stats, [Status.Success]);
  assertEquals(await db.saveDirty(store), [undefined, Status.StorageError]);
  assertStrictEquals(store.files.get("gen"), gen1);
  store.fail = false;
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  assertStrictEquals(store.files.get("strdict-tag.str"), tag);
  // The failed attempt consumed a counter value. The retry writes the next.
  const gen2 = store.files.get("gen");
  if (gen2 === undefined) throw new Error("gen");
  assertEquals(readU32(gen2, 0), 3);
  const retried = new PileDB();
  assertEquals(await retried.load(store), [undefined, Status.Success]);
  assertEquals(retried.ctrs.getNum(0), 2);
});

Deno.test("saveDirty after clear writes the heads and leaves old blocks", async () => {
  const db = new PileDB();
  const store = new MemPileStorage();
  const eid = eidAt(1, 1_000);
  await db.apply([{
    eid,
    off: 1,
    ctr: 1,
    type: "note",
    body: new Uint8Array([1]),
  }]);
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  const block0 = store.files.get("block00000000.blk");
  const eidFile = store.files.get("eids00000000.eid");
  const crds0 = store.files.get("crds00000000.col");
  const tags0 = store.files.get("tags00000000.tag");
  if (
    block0 === undefined || eidFile === undefined || crds0 === undefined ||
    tags0 === undefined
  ) throw new Error("block0");
  assertEquals(await db.clear(), Status.Success);
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  assertStrictEquals(store.files.get("block00000000.blk"), block0);
  assertStrictEquals(store.files.get("eids00000000.eid"), eidFile);
  assertStrictEquals(store.files.get("crds00000000.col"), crds0);
  assertStrictEquals(store.files.get("tags00000000.tag"), tags0);

  const loaded = new PileDB();
  assertEquals(await loaded.load(store), [undefined, Status.Success]);
  assertEquals(loaded.eids.num, 0);
  assertEquals(loaded.crds.num, 0);
  assertEquals(loaded.tags.num, 0);
  assertEquals(loaded.blocks.length, 0);
  const [ent, st] = await loaded.getEnt(eid);
  assertEquals(st, Status.Success);
  assertEquals(ent, undefined);
});

Deno.test("saveDirty leaves a blank counter and parent tail unstored", async () => {
  const db = new PileDB();
  const store = new MemPileStorage();
  const first = eidAt(1, 1_000);
  const second = eidAt(2, 2_000);
  const gone = eidAt(3, 3_000);
  assertEquals(
    (await db.apply([{
      eid: first,
      off: 1,
      ctr: 1,
      type: "note",
      body: new Uint8Array([1]),
    }])).stats,
    [Status.Success],
  );
  assertEquals(db.pids.num, 0);
  assertEquals(db.ctrs.num, 1);
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  const ctrsFile = store.files.get("ctrs00000000.col");
  const ctrsCnt = store.files.get("ctrs.cnt");
  const pidsCnt = store.files.get("pids.cnt");
  if (
    ctrsFile === undefined || ctrsCnt === undefined || pidsCnt === undefined
  ) {
    throw new Error("cols");
  }
  assertEquals(store.files.get("pids00000000.col"), undefined);

  // A later insert whose counter is 0 and whose parent is absent stays inferred.
  assertEquals(
    (await db.apply([{
      eid: second,
      off: 0,
      ctr: 0,
      type: "note",
      body: new Uint8Array([2]),
    }])).stats,
    [Status.Success],
  );
  assertEquals(db.ctrs.num, 1);
  assertEquals(db.pids.num, 0);
  assertEquals(db.ctrs.numAt(1), 0);
  assertEquals(db.pids.numAt(1), noneIdx);
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  assertStrictEquals(store.files.get("ctrs00000000.col"), ctrsFile);
  assertStrictEquals(store.files.get("ctrs.cnt"), ctrsCnt);
  assertStrictEquals(store.files.get("pids.cnt"), pidsCnt);
  const [live, liveSt] = await db.getEnt(second);
  assertEquals(liveSt, Status.Success);
  assertEquals(live?.ctr, 0);
  assertEquals(live?.pid, undefined);

  // A delete of an unseen eid infers the absent type and the zero counter.
  assertEquals(
    (await db.apply([{ eid: gone, off: 4, ctr: 0 }])).stats,
    [Status.Success],
  );
  assertEquals(db.typs.num, 2);
  assertEquals(db.ctrs.num, 1);
  const [tomb, tombSt] = await db.getRow(gone);
  assertEquals(tombSt, Status.Success);
  if (tomb === undefined || "type" in tomb) throw new Error("tomb");
  assertEquals(tomb.ctr, 0);
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  assertStrictEquals(store.files.get("ctrs00000000.col"), ctrsFile);

  // Raising that counter stores it and keeps the earlier counter.
  assertEquals(
    (await db.apply([{
      eid: second,
      off: 3,
      ctr: 2,
      type: "note",
      body: new Uint8Array([3]),
    }])).stats,
    [Status.Success],
  );
  assertEquals(db.ctrs.num, 2);
  assertEquals(db.ctrs.getNum(0), 1);
  assertEquals(db.ctrs.getNum(1), 2);
  assertEquals(db.ctrs.numAt(2), 0);
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  assertEquals(store.files.get("ctrs00000000.col") !== ctrsFile, true);

  const loaded = new PileDB();
  assertEquals(await loaded.load(store), [undefined, Status.Success]);
  assertEquals(loaded.ctrs.num, 2);
  assertEquals(loaded.ctrs.blank, 0);
  assertEquals(loaded.pids.num, 0);
  const [back, backSt] = await loaded.getEnt(second);
  assertEquals(backSt, Status.Success);
  assertEquals(back?.ctr, 2);
  assertEquals(back?.pid, undefined);
  const [firstEnt, firstSt] = await loaded.getEnt(first);
  assertEquals(firstSt, Status.Success);
  assertEquals(firstEnt?.ctr, 1);
  const [backTomb, backTombSt] = await loaded.getRow(gone);
  assertEquals(backTombSt, Status.Success);
  if (backTomb === undefined || "type" in backTomb) throw new Error("tomb");
  assertEquals(backTomb.ctr, 0);
});

Deno.test("saveDirty stores a blank column chunk when the next value lands past it", async () => {
  const db = new PileDB();
  const store = new MemPileStorage();
  const per = colChunkBytes / 4;
  const body = new Uint8Array([1]);
  const prefix = [];
  for (let i = 0; i < per; i++) {
    prefix.push({
      eid: eidAt(i + 1, 1_000),
      off: 0,
      ctr: 1,
      type: "note",
      body,
    });
  }
  assertEquals(
    (await db.apply(prefix)).stats.every((s) => s === Status.Success),
    true,
  );

  // These stay inferred, so the counter column still ends on the chunk boundary.
  const quiet = [];
  for (let i = per; i < per * 2 + 4; i++) {
    quiet.push({
      eid: eidAt(i + 1, 1_000),
      off: 0,
      ctr: 0,
      type: "note",
      body,
    });
  }
  assertEquals(
    (await db.apply(quiet)).stats.every((s) => s === Status.Success),
    true,
  );
  assertEquals(db.ctrs.num, per);
  assertEquals(db.pids.num, 0);
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  const ctr0 = store.files.get("ctrs00000000.col");
  const pidsCnt = store.files.get("pids.cnt");
  if (ctr0 === undefined || pidsCnt === undefined) throw new Error("ctr0");
  assertEquals(ctr0.byteLength, colChunkBytes);
  assertEquals(store.files.get("ctrs00000001.col"), undefined);

  // The value sits at slot 4 of the chunk after a full chunk of blanks.
  const at = per * 2 + 4;
  const parent = prefix[0]?.eid;
  if (parent === undefined) throw new Error("parent");
  assertEquals(
    (await db.apply([{
      eid: eidAt(at + 1, 1_000),
      off: 2,
      ctr: 9,
      type: "note",
      pid: parent,
      body,
    }])).stats,
    [Status.Success],
  );
  assertEquals(db.ctrs.num, at + 1);
  assertEquals(db.ctrs.getNum(per), 0);
  assertEquals(db.ctrs.getNum(per * 2 - 1), 0);
  assertEquals(db.ctrs.getNum(per * 2 + 3), 0);
  assertEquals(db.ctrs.getNum(at), 9);
  assertEquals(db.pids.getNum(per), noneIdx);
  assertEquals(db.pids.getNum(per * 2 - 1), noneIdx);
  assertEquals(db.pids.getNum(at), 0);
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  assertStrictEquals(store.files.get("ctrs00000000.col"), ctr0);
  const ctr1 = store.files.get("ctrs00000001.col");
  const ctr2 = store.files.get("ctrs00000002.col");
  const pid0 = store.files.get("pids00000000.col");
  const pid1 = store.files.get("pids00000001.col");
  const pid2 = store.files.get("pids00000002.col");
  if (
    ctr1 === undefined || ctr2 === undefined || pid0 === undefined ||
    pid1 === undefined || pid2 === undefined
  ) throw new Error("gap");
  assertEquals(ctr1.byteLength, colChunkBytes);
  assertEquals(ctr2.byteLength, 20);
  assertEquals(pid0.byteLength, colChunkBytes);
  assertEquals(pid1.byteLength, colChunkBytes);
  assertEquals(pid2.byteLength, 20);
  for (let i = 0; i < ctr1.byteLength; i++) {
    if (ctr1[i] !== 0) throw new Error("ctr blank");
  }
  for (let i = 0; i < 16; i++) {
    if (ctr2[i] !== 0) throw new Error("ctr tail");
  }
  assertEquals(readU32(ctr2, 16), 9);
  for (let i = 0; i < pid0.byteLength; i++) {
    if (pid0[i] !== 0xff) throw new Error("pid blank");
  }
  for (let i = 0; i < pid1.byteLength; i++) {
    if (pid1[i] !== 0xff) throw new Error("pid blank");
  }
  for (let i = 0; i < 16; i++) {
    if (pid2[i] !== 0xff) throw new Error("pid tail");
  }
  assertEquals(readU32(pid2, 16), 0);

  // A blank after that value does not rewrite the chunks it just filled.
  const ctrsCnt = store.files.get("ctrs.cnt");
  if (ctrsCnt === undefined) throw new Error("cnt");
  assertEquals(
    (await db.apply([{
      eid: eidAt(at + 2, 1_000),
      off: 0,
      ctr: 0,
      type: "note",
      body,
    }])).stats,
    [Status.Success],
  );
  assertEquals(db.ctrs.num, at + 1);
  assertEquals(db.pids.num, at + 1);
  assertEquals(db.ctrs.numAt(at + 1), 0);
  assertEquals(db.pids.numAt(at + 1), noneIdx);
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  assertStrictEquals(store.files.get("ctrs00000000.col"), ctr0);
  assertStrictEquals(store.files.get("ctrs00000001.col"), ctr1);
  assertStrictEquals(store.files.get("ctrs00000002.col"), ctr2);
  assertStrictEquals(store.files.get("ctrs.cnt"), ctrsCnt);
  assertStrictEquals(store.files.get("pids00000000.col"), pid0);
  assertStrictEquals(store.files.get("pids00000001.col"), pid1);
  assertStrictEquals(store.files.get("pids00000002.col"), pid2);

  const loaded = new PileDB();
  assertEquals(await loaded.load(store), [undefined, Status.Success]);
  assertEquals(loaded.ctrs.num, at + 1);
  assertEquals(loaded.pids.num, at + 1);
  assertEquals(loaded.ctrs.getNum(0), 1);
  assertEquals(loaded.ctrs.getNum(per), 0);
  assertEquals(loaded.ctrs.getNum(per * 2 - 1), 0);
  assertEquals(loaded.ctrs.getNum(at), 9);
  assertEquals(loaded.ctrs.numAt(at + 1), 0);
  assertEquals(loaded.pids.getNum(0), noneIdx);
  assertEquals(loaded.pids.getNum(per * 2 + 3), noneIdx);
  assertEquals(loaded.pids.getNum(at), 0);
  assertEquals(loaded.pids.numAt(at + 1), noneIdx);
  const [ent, st] = await loaded.getEnt(eidAt(at + 1, 1_000));
  assertEquals(st, Status.Success);
  assertEquals(ent?.ctr, 9);
  assertEquals(ent?.pid, parent);
  const [mid, midSt] = await loaded.getEnt(eidAt(per + 1, 1_000));
  assertEquals(midSt, Status.Success);
  assertEquals(mid?.ctr, 0);
  assertEquals(mid?.pid, undefined);
});

Deno.test("PileDB rebuilds the eid key order when eidOrder is false", async () => {
  const db = new PileDB({ eidOrder: false });
  const store = new MemPileStorage();
  const first = eidAt(1, 1_000);
  const second = eidAt(2, 2_000);
  const applied = await db.apply([
    { eid: first, off: 1, ctr: 1, type: "note", body: new Uint8Array([1]) },
    { eid: second, off: 2, ctr: 1, type: "note", body: new Uint8Array([2]) },
  ]);
  assertEquals(applied.stats, [Status.Success, Status.Success]);
  assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
  const order = store.files.get("eidorder.ord");
  if (order === undefined) throw new Error("order");
  assertEquals(order.byteLength, (2 + db.eids.chunkCount) * 4);

  const loaded = new PileDB({ eidOrder: false });
  assertEquals(await loaded.load(store), [undefined, Status.Success]);
  const [a, aSt] = await loaded.getEnt(first);
  const [b, bSt] = await loaded.getEnt(second);
  assertEquals(aSt, Status.Success);
  assertEquals(bSt, Status.Success);
  assertEquals(a?.body, new Uint8Array([1]));
  assertEquals(b?.body, new Uint8Array([2]));

  // A pile that stores the key order rejects a file that left it out.
  const strict = new PileDB();
  assertEquals((await strict.load(store))[1], Status.InvalidMessage);
});
