// Benchmarks one in-memory SQLite insert and one update of a PileDB-sized ent.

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

// openEnts makes an in-memory table of the fields PileDB.apply writes.
function openEnts(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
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

const fresh = openEnts();
const ins = fresh.prepare(
  "INSERT INTO ents (eid, crd, upd, typ, ctr, bod) VALUES (?, ?, ?, ?, ?, ?)",
);
let n = 0;

const stored = openEnts();
const one = eidAt(1);
stored.prepare(
  "INSERT INTO ents (eid, crd, upd, typ, ctr, bod) VALUES (?, ?, ?, ?, ?, ?)",
).run(one, created, created, "note", 1, body);
const touch = stored.prepare(
  "UPDATE ents SET upd = ?, ctr = ?, bod = ? WHERE eid = ?",
);
let off = 0;

Deno.bench("SQLite insert new", () => {
  n++;
  const info = ins.run(eidAt(n), created, created, "note", 1, body);
  keep(info.changes);
});

Deno.bench("SQLite update", () => {
  off++;
  const info = touch.run(created + off, off, repl, one);
  keep(info.changes);
});
