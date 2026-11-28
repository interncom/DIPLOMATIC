// Benchmarks one file-backed SQLite insert and update of a PileDB-sized ent.
// FULL fsyncs each commit. NORMAL is the mode this repo opens.

import { DatabaseSync } from "node:sqlite";
import { makeEID } from "../../../shared/codecs/eid.ts";
import { Status } from "../../../shared/consts.ts";
import { EntityID } from "../../../shared/types.ts";

let sink = 0;

// keep folds n into sink so the result stays live.
function keep(n: number | bigint) {
  const v = typeof n === "bigint" ? Number(n) : n;
  sink = (sink + v) | 0;
}

const created = 1_700_000_000_000;
const body = new Uint8Array(64);
body[0] = 1;
const repl = new Uint8Array(64);
repl[0] = 2;
const id = new Uint8Array(8);

// eidAt mints eid number n. The insert bench includes this encode.
function eidAt(n: number): EntityID {
  id[0] = n & 0xff;
  id[1] = (n >>> 8) & 0xff;
  id[2] = (n >>> 16) & 0xff;
  id[3] = (n >>> 24) & 0xff;
  const [eid, st] = makeEID({ id, ts: new Date(created) });
  if (st !== Status.Success || eid === undefined) throw new Error("eid");
  return eid;
}

// cell reads the single value of a PRAGMA.
function cell(db: DatabaseSync, sql: string): string | number | bigint {
  const row = db.prepare(sql).get();
  if (row === undefined) throw new Error(sql);
  for (const v of Object.values(row)) {
    if (
      typeof v === "string" || typeof v === "number" || typeof v === "bigint"
    ) {
      return v;
    }
  }
  throw new Error(sql);
}

// openFile makes the ent table on path. sync is FULL or NORMAL.
function openFile(path: string, sync: "FULL" | "NORMAL"): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(`PRAGMA synchronous=${sync}`);
  if (cell(db, "PRAGMA journal_mode") !== "wal") throw new Error("journal");
  const level = sync === "FULL" ? 2 : 1;
  if (cell(db, "PRAGMA synchronous") !== level) throw new Error("sync");
  db.exec(`
    CREATE TABLE ents (
      eid BLOB PRIMARY KEY,
      crd INTEGER NOT NULL,
      upd INTEGER NOT NULL,
      typ TEXT NOT NULL,
      ctr INTEGER NOT NULL,
      bod BLOB NOT NULL
    )
  `);
  return db;
}

const dir = Deno.env.get("SQLITE_BENCH_DIR");
if (dir === undefined || dir.length === 0) throw new Error("SQLITE_BENCH_DIR");

const full = openFile(`${dir}/full.sqlite`, "FULL");
const fullIns = full.prepare(
  "INSERT INTO ents (eid, crd, upd, typ, ctr, bod) VALUES (?, ?, ?, ?, ?, ?)",
);
let fullN = 0;

const fullStored = openFile(`${dir}/full-upd.sqlite`, "FULL");
const fullOne = eidAt(1);
fullStored.prepare(
  "INSERT INTO ents (eid, crd, upd, typ, ctr, bod) VALUES (?, ?, ?, ?, ?, ?)",
).run(fullOne, created, created, "note", 1, body);
const fullTouch = fullStored.prepare(
  "UPDATE ents SET upd = ?, ctr = ?, bod = ? WHERE eid = ?",
);
let fullOff = 0;

const normal = openFile(`${dir}/normal.sqlite`, "NORMAL");
const normalIns = normal.prepare(
  "INSERT INTO ents (eid, crd, upd, typ, ctr, bod) VALUES (?, ?, ?, ?, ?, ?)",
);
let normalN = 0;

const normalStored = openFile(`${dir}/normal-upd.sqlite`, "NORMAL");
const normalOne = eidAt(1);
normalStored.prepare(
  "INSERT INTO ents (eid, crd, upd, typ, ctr, bod) VALUES (?, ?, ?, ?, ?, ?)",
).run(normalOne, created, created, "note", 1, body);
const normalTouch = normalStored.prepare(
  "UPDATE ents SET upd = ?, ctr = ?, bod = ? WHERE eid = ?",
);
let normalOff = 0;

Deno.bench("SQLite FULL insert", () => {
  fullN++;
  const info = fullIns.run(eidAt(fullN), created, created, "note", 1, body);
  keep(info.changes);
});

Deno.bench("SQLite FULL update", () => {
  fullOff++;
  const info = fullTouch.run(created + fullOff, fullOff, repl, fullOne);
  keep(info.changes);
});

Deno.bench("SQLite NORMAL insert", () => {
  normalN++;
  const info = normalIns.run(
    eidAt(normalN),
    created,
    created,
    "note",
    1,
    body,
  );
  keep(info.changes);
});

Deno.bench("SQLite NORMAL update", () => {
  normalOff++;
  const info = normalTouch.run(created + normalOff, normalOff, repl, normalOne);
  keep(info.changes);
});
