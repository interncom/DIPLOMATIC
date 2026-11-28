// Benchmarks in-memory SQLite getEntities on the same 1mm ents as PileDB.

import { DatabaseSync, type StatementSync } from "node:sqlite";
import { makeEID } from "../../../shared/codecs/eid.ts";
import { Status } from "../../../shared/consts.ts";
import { EntityID } from "../../../shared/types.ts";

let sink = 0;

// keep folds n into sink so the result stays live.
function keep(n: number) {
  sink = (sink + n) | 0;
}

type Cell = string | number | bigint | Uint8Array | null;
type Row = Record<string, Cell>;

// Listed is one live ent with the fields PileDB.getEntities returns.
type Listed = {
  eid: Uint8Array;
  pid?: Uint8Array;
  tags?: string[];
  type: string;
  createdAt: Date;
  updatedAt: Date;
  ctr: number;
  body: Uint8Array;
};

const created = 1_700_000_000_000;
const body = new Uint8Array(64);
body[0] = 1;
const id = new Uint8Array(8);
const hot = '["hot"]';

// eidAt mints eid number n.
function eidAt(n: number): EntityID {
  id[0] = n & 0xff;
  id[1] = (n >>> 8) & 0xff;
  id[2] = (n >>> 16) & 0xff;
  id[3] = (n >>> 24) & 0xff;
  const [eid, st] = makeEID({ id, ts: new Date(created) });
  if (st !== Status.Success || eid === undefined) throw new Error("eid");
  return eid;
}

// openList makes an in-memory ents table. Indexes are added after the load.
function openList(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE ents (
      eid BLOB PRIMARY KEY,
      typ TEXT,
      pid BLOB,
      tags TEXT,
      bod BLOB,
      crd INTEGER,
      upd INTEGER NOT NULL,
      ctr INTEGER NOT NULL
    );
    CREATE TABLE ent_tags (
      tag TEXT NOT NULL,
      eid BLOB NOT NULL,
      PRIMARY KEY (tag, eid)
    );
  `);
  return db;
}

// readTags parses a JSON tag list.
function readTags(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("tags");
  const tags: string[] = [];
  for (const t of parsed) {
    if (typeof t !== "string") throw new Error("tag");
    tags.push(t);
  }
  return tags;
}

// readEnt builds one live ent from a list row.
function readEnt(item: Row): Listed {
  const eid = item.eid;
  const type = item.typ;
  const pidRaw = item.pid;
  const tagsRaw = item.tags;
  const bod = item.bod;
  const crd = item.crd;
  const upd = item.upd;
  const ctr = item.ctr;
  if (!(eid instanceof Uint8Array) || typeof type !== "string") {
    throw new Error("row");
  }
  if (!(bod instanceof Uint8Array)) throw new Error("body");
  if (
    typeof crd !== "number" || typeof upd !== "number" ||
    typeof ctr !== "number"
  ) throw new Error("time");

  // Attach pid and tags only when the row has them.
  const ent: Listed = {
    eid,
    type,
    createdAt: new Date(crd),
    updatedAt: new Date(upd),
    ctr,
    body: bod,
  };
  if (pidRaw instanceof Uint8Array) ent.pid = pidRaw;
  else if (pidRaw !== null) throw new Error("pid");
  if (typeof tagsRaw === "string") ent.tags = readTags(tagsRaw);
  else if (tagsRaw !== null) throw new Error("tags");
  return ent;
}

// listEnts reads every row of stmt as a live ent.
function listEnts(
  stmt: StatementSync,
  ...args: (string | number | Uint8Array)[]
): Listed[] {
  const out: Listed[] = [];
  for (const item of stmt.iterate(...args)) out.push(readEnt(item));
  return out;
}

// usesIndex reports whether sql's query plan touches an index.
function usesIndex(db: DatabaseSync, sql: string): boolean {
  const explain = db.prepare(`EXPLAIN QUERY PLAN ${sql}`);
  for (const item of explain.iterate()) {
    const detail = item.detail;
    if (typeof detail === "string" && detail.includes("INDEX")) return true;
  }
  return false;
}

const db = openList();
const ins = db.prepare(
  `INSERT INTO ents (eid, typ, pid, tags, bod, crd, upd, ctr)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
);
const tagIns = db.prepare(
  "INSERT INTO ent_tags (tag, eid) VALUES (?, ?)",
);
const listN = 1_000_000;
let listParent: EntityID | undefined;
let tombList: EntityID | undefined;
const tombAt = 2;

// Load 1mm ents, then turn index 2 into a tombstone.
db.exec("BEGIN");
for (let i = 0; i < listN; i++) {
  const eid = eidAt(1_000 + i);
  if (i === 0) listParent = eid;
  if (i === tombAt) tombList = eid;
  const tagged = i % 16 === 0;
  const pid = i % 32 === 1 && listParent !== undefined ? listParent : null;
  ins.run(
    eid,
    i % 5 === 0 ? "task" : "note",
    pid,
    tagged ? hot : null,
    body,
    created,
    created + i,
    1,
  );
  if (tagged) tagIns.run("hot", eid);
}
if (listParent === undefined || tombList === undefined) throw new Error("seed");
db.prepare(
  `UPDATE ents
   SET typ = NULL, pid = NULL, tags = NULL, bod = NULL, crd = NULL,
       upd = ?, ctr = ?
   WHERE eid = ?`,
).run(created + listN, 2, tombList);
db.exec("COMMIT");

// Add the EntSqlite type indexes now that the rows are loaded.
db.exec(`
  CREATE INDEX ents_typ_upd ON ents(typ, upd);
  CREATE INDEX ents_typ_pid ON ents(typ, pid);
`);

const typeSql =
  "SELECT eid, typ, pid, tags, bod, crd, upd, ctr FROM ents WHERE typ = ?";
const tagSql = `SELECT e.eid, e.typ, e.pid, e.tags, e.bod, e.crd, e.upd, e.ctr
   FROM ents e JOIN ent_tags t ON t.eid = e.eid
   WHERE e.typ = ? AND t.tag = ?`;
const pidSql = `SELECT eid, typ, pid, tags, bod, crd, upd, ctr
   FROM ents WHERE typ = ? AND pid = ?`;
const timeSql = `SELECT eid, typ, pid, tags, bod, crd, upd, ctr
   FROM ents WHERE typ = ? AND upd = ?`;
if (!usesIndex(db, typeSql) || !usesIndex(db, tagSql)) throw new Error("plan");
if (!usesIndex(db, pidSql) || !usesIndex(db, timeSql)) throw new Error("plan");

const byType = db.prepare(typeSql);
const byTag = db.prepare(tagSql);
const byPid = db.prepare(pidSql);
const byTime = db.prepare(timeSql);

let noteN = 0;
let hotN = 0;
let kidN = 0;
for (let i = 0; i < listN; i++) {
  if (i % 5 === 0 || i === tombAt) continue;
  noteN++;
  if (i % 16 === 0) hotN++;
  if (i % 32 === 1) kidN++;
}
const when = created + 7;
const heavy = { warmup: 1, n: 3 };

Deno.bench("SQLite.getEntities type", heavy, () => {
  const ents = listEnts(byType, "note");
  if (ents.length !== noteN) throw new Error("type");
  keep(ents[0]?.body[0] ?? 0);
});

Deno.bench("SQLite.getEntities tag", heavy, () => {
  const ents = listEnts(byTag, "note", "hot");
  if (ents.length !== hotN) throw new Error("tag");
  keep(ents.length);
});

Deno.bench("SQLite.getEntities pid", heavy, () => {
  const ents = listEnts(byPid, "note", listParent);
  if (ents.length !== kidN) throw new Error("pid");
  keep(ents.length);
});

Deno.bench("SQLite.getEntities time", () => {
  const ents = listEnts(byTime, "note", when);
  if (ents.length !== 1) throw new Error("time");
  keep(ents[0]?.ctr ?? 0);
});

Deno.bench("SQLite.getEntities miss", () => {
  const ents = listEnts(byType, "missing");
  if (ents.length !== 0) throw new Error("miss");
  keep(ents.length);
});
