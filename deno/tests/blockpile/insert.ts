// Times one durable insert of a new note into a million-ent TreeDB and SQLite.

import { DatabaseSync, type StatementSync } from "node:sqlite";
import { makeEID } from "../../../shared/codecs/eid.ts";
import { IEntRecord } from "../../../shared/codecs/ent.ts";
import { Status } from "../../../shared/consts.ts";
import { EntityID } from "../../../shared/types.ts";
import { ValStat } from "../../../shared/valstat.ts";
import { PageSeal } from "../../../shared/blockpile/pageseal.ts";
import { TreeDB } from "../../../shared/blockpile/treedb.ts";
import { openPageFile } from "../../src/storage/pagefile.ts";

const root = "/home/rdr/.cache/diplomatic-pile-bench/insert";
const sqlPath = `${root}/ents.sqlite`;
const treePath = `${root}/ents.tree`;
const listN = 1_000_000;
const createdMs = 1_700_000_000_000;
const tombAt = 2;
const taskStep = 5;
const hotStep = 16;
const coldN = 5;
const warmN = 10;
const body = new Uint8Array(64);
body[0] = 1;
const idBuf = new Uint8Array(8);
const parent = eidAt(1_000);

const insSql = `INSERT INTO ents (eid, typ, pid, tags, bod, crd, upd, ctr)
 VALUES (?, ?, ?, NULL, ?, ?, ?, 1)`;
const oneSql = "SELECT eid, typ, pid, tags, bod, crd, upd, ctr " +
  "FROM ents WHERE eid = ?";

const dropPy = `
import os, sys
root = sys.argv[1]
def drop(p):
    fd = os.open(p, os.O_RDONLY)
    os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
    os.close(fd)
if not os.path.exists(root):
    sys.exit(0)
if os.path.isfile(root):
    drop(root)
else:
    for dirpath, _, names in os.walk(root):
        for name in names:
            drop(os.path.join(dirpath, name))
`;

// eidAt mints eid number n at the fixture's created time.
function eidAt(n: number): EntityID {
  idBuf[0] = n & 0xff;
  idBuf[1] = (n >>> 8) & 0xff;
  idBuf[2] = (n >>> 16) & 0xff;
  idBuf[3] = (n >>> 24) & 0xff;
  const [eid, st] = makeEID({ id: idBuf, ts: new Date(createdMs) });
  if (st !== Status.Success) throw new Error("eid");
  return eid;
}

// same reports whether a and b are equal byte for byte.
function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// take returns a successful value. A failure stops the bench.
function take<T>(got: ValStat<T>, what: string): T {
  const [v, st] = got;
  if (st !== Status.Success || v === undefined) throw new Error(what);
  return v;
}

// dropCache drops the page cache for a file or a directory.
function dropCache(path: string): void {
  const out = new Deno.Command("python3", {
    args: ["-c", dropPy, path],
  }).outputSync();
  if (!out.success) {
    throw new Error(new TextDecoder().decode(out.stderr));
  }
}

// at returns a sorted sample. A missing rank stops the bench.
function at(xs: readonly number[], i: number): number {
  const v = xs[i];
  if (v === undefined) throw new Error("rank");
  return v;
}

// report prints the median and the mean of ms.
function report(label: string, ms: readonly number[]): void {
  const xs = ms.slice().sort((a, b) => a - b);
  const n = xs.length;
  const mid = n % 2 === 1
    ? at(xs, (n - 1) / 2)
    : (at(xs, n / 2 - 1) + at(xs, n / 2)) / 2;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  console.log(
    `${label} n=${n} ms median ${mid.toFixed(3)} mean ${mean.toFixed(3)} ` +
      `min ${at(xs, 0).toFixed(3)} max ${at(xs, n - 1).toFixed(3)}`,
  );
}

// rowAt is insert n: a note, parent ent 0, no tags, newer than the fixture.
function rowAt(n: number): IEntRecord {
  return {
    eid: eidAt(1_000 + listN + n),
    crd: createdMs,
    upd: createdMs + listN + 1 + n,
    ctr: 1,
    typ: "note",
    pid: parent,
    body,
  };
}

// openSql opens the ent database. create builds the tables before any page.
function openSql(create: boolean): DatabaseSync {
  const db = new DatabaseSync(sqlPath);
  if (create) db.exec("PRAGMA page_size=4096");
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA synchronous=FULL");
  if (!create) return db;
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
      upd INTEGER NOT NULL,
      eid BLOB NOT NULL
    );
  `);
  return db;
}

// buildSql writes the fixture and the two frame indexes.
function buildSql(): void {
  const db = openSql(true);
  const ins = db.prepare(
    `INSERT INTO ents (eid, typ, pid, tags, bod, crd, upd, ctr)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const tagIns = db.prepare(
    "INSERT INTO ent_tags (tag, upd, eid) VALUES (?, ?, ?)",
  );
  let tomb: EntityID | undefined;
  db.exec("BEGIN");
  for (let i = 0; i < listN; i++) {
    const eid = eidAt(1_000 + i);
    if (i === tombAt) tomb = eid;
    const hot = i % hotStep === 0;
    const pid = i % 32 === 1 ? parent : null;
    ins.run(
      eid,
      i % taskStep === 0 ? "task" : "note",
      pid,
      hot ? '["hot"]' : null,
      body,
      createdMs,
      createdMs + i,
      1,
    );
    if (hot) tagIns.run("hot", createdMs + i, eid);
  }
  if (tomb === undefined) throw new Error("seed");
  db.prepare(
    `UPDATE ents
     SET typ = NULL, pid = NULL, tags = NULL, bod = NULL, crd = NULL,
         upd = ?, ctr = ?
     WHERE eid = ?`,
  ).run(createdMs + listN, 2, tomb);
  db.exec("COMMIT");
  db.exec("CREATE INDEX ents_typ_upd ON ents(typ, upd)");
  db.exec("CREATE INDEX ent_tags_tag_upd ON ent_tags(tag, upd, eid)");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
}

// createTree creates an empty TreeDB.
async function createTree(): Promise<TreeDB> {
  const io = take(openPageFile(treePath), "tree");
  return take(await TreeDB.create(io, new PageSeal()), "tree");
}

// openTree opens the TreeDB written by buildTree.
async function openTree(): Promise<TreeDB> {
  const io = take(openPageFile(treePath), "tree");
  return take(await TreeDB.open(io, new PageSeal()), "tree");
}

// buildTree writes the fixture, including the tombstone at index 2.
async function buildTree(): Promise<void> {
  const db = await createTree();
  for (let i = 0; i < listN; i++) {
    const live = i !== tombAt;
    const hot = live && i % hotStep === 0;
    const st = await db.put({
      eid: eidAt(1_000 + i),
      crd: createdMs,
      upd: createdMs + (i === tombAt ? listN : i),
      ctr: live ? 1 : 2,
      typ: live ? (i % taskStep === 0 ? "task" : "note") : "",
      ...(live && i % 32 === 1 ? { pid: parent } : {}),
      ...(hot ? { tags: ["hot"] } : {}),
      ...(live ? { body } : {}),
    });
    if (st !== Status.Success) throw new Error("put");
  }
  if (await db.flush() !== Status.Success) throw new Error("flush");
  db.close();
}

// checkTree reads back insert n.
async function checkTree(trees: TreeDB, n: number): Promise<void> {
  const row = rowAt(n);
  const [ent, st] = await trees.get(row.eid);
  if (st !== Status.Success || ent === undefined) throw new Error("get");
  if (ent.type !== "note") throw new Error("typ");
  if (ent.updatedAt.getTime() !== row.upd) throw new Error("upd");
  if (ent.pid === undefined || !same(ent.pid, parent)) throw new Error("pid");
  if (ent.tags !== undefined) throw new Error("tags");
  if (ent.body.byteLength !== 64 || ent.body[0] !== 1) throw new Error("body");
}

// treePut times put and flush of insert n. The caller checks it afterward.
async function treePut(trees: TreeDB, n: number): Promise<number> {
  const t0 = performance.now();
  if (await trees.put(rowAt(n)) !== Status.Success) throw new Error("put");
  if (await trees.flush() !== Status.Success) throw new Error("flush");
  return performance.now() - t0;
}

// treeSamples times cold reopens, then warm inserts on one pager.
async function treeSamples(): Promise<{ cold: number[]; warm: number[] }> {
  const cold: number[] = [];
  let trees = await openTree();
  for (let i = 0; i < coldN; i++) {
    trees.close();
    dropCache(treePath);
    trees = await openTree();
    cold.push(await treePut(trees, i));
    await checkTree(trees, i);
  }
  trees.close();

  // Warm the leaves the append touches, then time the next inserts.
  trees = await openTree();
  const warmAt = coldN;
  await treePut(trees, warmAt);
  await checkTree(trees, warmAt);
  const warm: number[] = [];
  for (let i = 0; i < warmN; i++) {
    const n = warmAt + 1 + i;
    warm.push(await treePut(trees, n));
    await checkTree(trees, n);
  }
  trees.close();
  return { cold, warm };
}

// numOf reads a SQLite number. A bigint is converted when it is a safe time.
function numOf(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  throw new Error("num");
}

// checkSql reads back insert n.
function checkSql(stmt: StatementSync, n: number): void {
  const row = rowAt(n);
  const got = stmt.get(row.eid);
  if (got === undefined) throw new Error("sql get");
  if (got.typ !== "note") throw new Error("typ");
  if (numOf(got.upd) !== row.upd) throw new Error("upd");
  if (!(got.pid instanceof Uint8Array) || !same(got.pid, parent)) {
    throw new Error("pid");
  }
  if (got.tags !== null) throw new Error("tags");
  const bod = got.bod;
  if (!(bod instanceof Uint8Array) || bod.byteLength !== 64 || bod[0] !== 1) {
    throw new Error("body");
  }
}

// sqlPut times one autocommit insert. synchronous=FULL fsyncs the wal.
function sqlPut(stmt: StatementSync, n: number): number {
  const row = rowAt(n);
  const t0 = performance.now();
  stmt.run(row.eid, row.typ, parent, body, row.crd, row.upd);
  return performance.now() - t0;
}

// sqlSamples times cold reopens, then warm inserts on one connection.
function sqlSamples(): { cold: number[]; warm: number[] } {
  const cold: number[] = [];
  let db = openSql(false);
  for (let i = 0; i < coldN; i++) {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    dropCache(sqlPath);
    dropCache(`${sqlPath}-wal`);
    dropCache(`${sqlPath}-shm`);
    db = openSql(false);
    const ins = db.prepare(insSql);
    cold.push(sqlPut(ins, i));
    checkSql(db.prepare(oneSql), i);
  }
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();

  // Warm the pages the insert touches, then time the next inserts.
  db = openSql(false);
  const warmAt = coldN;
  const ins = db.prepare(insSql);
  const one = db.prepare(oneSql);
  sqlPut(ins, warmAt);
  checkSql(one, warmAt);
  const warm: number[] = [];
  for (let i = 0; i < warmN; i++) {
    const n = warmAt + 1 + i;
    warm.push(sqlPut(ins, n));
    checkSql(one, n);
  }
  db.close();
  return { cold, warm };
}

try {
  Deno.removeSync(root, { recursive: true });
} catch (e) {
  if (!(e instanceof Deno.errors.NotFound)) throw e;
}
Deno.mkdirSync(root, { recursive: true });

console.log(
  "insert: one new note, parent ent 0, no tags, 64-byte body, " +
    "into the million-ent fixture.",
);
console.log(
  "the timer includes the fsync. tree flush syncs the pager file. " +
    "sqlite autocommit uses WAL and synchronous=FULL.",
);
console.log("building sqlite");
const builtSql = performance.now();
buildSql();
console.log(`sqlite build ${(performance.now() - builtSql).toFixed(0)} ms`);
console.log("building tree");
const builtTree = performance.now();
await buildTree();
console.log(`tree build ${(performance.now() - builtTree).toFixed(0)} ms`);
const sqlBytes = (await Deno.stat(sqlPath)).size;
const treeBytes = (await Deno.stat(treePath)).size;
console.log(`sqlite ${sqlBytes} tree ${treeBytes}`);

const tree = await treeSamples();
const sql = sqlSamples();
report("tree insert cold", tree.cold);
report("tree insert warm", tree.warm);
report("sqlite insert cold", sql.cold);
report("sqlite insert warm", sql.warm);
await Deno.remove(root, { recursive: true });
