// Times one ent, and the first frame of 50, from a million-row TreeDB and SQLite.

import { DatabaseSync, type StatementSync } from "node:sqlite";
import { Decoder } from "../../../shared/codec.ts";
import { Ent } from "../../../shared/blockpile/ent.ts";
import { PageSeal } from "../../../shared/blockpile/pageseal.ts";
import { TreeDB } from "../../../shared/blockpile/treedb.ts";
import { eidCodec, makeEID } from "../../../shared/codecs/eid.ts";
import { Status } from "../../../shared/consts.ts";
import { EntityID } from "../../../shared/types.ts";
import { ValStat } from "../../../shared/valstat.ts";
import { openPageFile } from "../../src/storage/pagefile.ts";

const root = "/home/rdr/.cache/diplomatic-pile-bench/ttfui";
const sqlPath = `${root}/ents.sqlite`;
const treePath = `${root}/ents.tree`;
const listN = 1_000_000;
const frameN = 50;
const oneIdx = 500_001;
const createdMs = 1_700_000_000_000;
const tombAt = 2;
const taskStep = 5;
const hotStep = 16;
const body = new Uint8Array(64);
body[0] = 1;
const idBuf = new Uint8Array(8);

// Frame is one timed read. head is the time to know the 50 indexes.
type Frame = { ents: Ent[]; head: number; ms: number };

// Sample is one frame's time.
type Sample = { ms: number; head: number };

type Cell = string | number | bigint | Uint8Array | null;
type Row = Record<string, Cell>;

const typeSql = "SELECT eid, typ, pid, tags, bod, crd, upd, ctr " +
  `FROM ents WHERE typ = ? ORDER BY upd DESC LIMIT ${frameN}`;
const tagSql = "SELECT e.eid, e.typ, e.pid, e.tags, e.bod, e.crd, " +
  "e.upd, e.ctr FROM ent_tags t JOIN ents e ON e.eid = t.eid " +
  `WHERE t.tag = ? ORDER BY t.upd DESC LIMIT ${frameN}`;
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

// newest returns the frameN largest indexes with i % step === 0.
function newest(step: number): number[] {
  const xs: number[] = [];
  for (let i = listN - 1; i >= 0 && xs.length < frameN; i--) {
    if (i === tombAt) continue;
    if (i % step === 0) xs.push(i);
  }
  if (xs.length !== frameN) throw new Error("expect");
  return xs;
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

// report prints nearest-rank percentiles. An even count averages the median.
function report(label: string, rows: Sample[]): void {
  const ms = rows.map((row) => row.ms).sort((a, b) => a - b);
  const head = rows.map((row) => row.head).sort((a, b) => a - b);
  const n = ms.length;
  const mid = n % 2 === 1
    ? at(ms, (n - 1) / 2)
    : (at(ms, n / 2 - 1) + at(ms, n / 2)) / 2;
  const mean = ms.reduce((a, b) => a + b, 0) / n;
  const p = (q: number) => at(ms, Math.max(1, Math.ceil(q * n)) - 1);
  const headMid = n % 2 === 1
    ? at(head, (n - 1) / 2)
    : (at(head, n / 2 - 1) + at(head, n / 2)) / 2;
  console.log(
    `${label} n=${n} ms median ${mid.toFixed(3)} mean ${mean.toFixed(3)} ` +
      `min ${at(ms, 0).toFixed(3)} p25 ${p(0.25).toFixed(3)} ` +
      `p75 ${p(0.75).toFixed(3)} max ${at(ms, n - 1).toFixed(3)} ` +
      `head ${headMid.toFixed(3)}`,
  );
}

// openSql creates the ent tables. page_size is set before the first table.
function openSql(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA page_size=4096");
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("PRAGMA synchronous=FULL");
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

// buildSql writes the fixture and indexes the two frame queries.
function buildSql(): void {
  const db = openSql(sqlPath);
  const ins = db.prepare(
    `INSERT INTO ents (eid, typ, pid, tags, bod, crd, upd, ctr)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const tagIns = db.prepare(
    "INSERT INTO ent_tags (tag, upd, eid) VALUES (?, ?, ?)",
  );
  let parent: EntityID | undefined;
  let tomb: EntityID | undefined;
  db.exec("BEGIN");
  for (let i = 0; i < listN; i++) {
    const eid = eidAt(1_000 + i);
    if (i === 0) parent = eid;
    if (i === tombAt) tomb = eid;
    const hot = i % hotStep === 0;
    const pid = i % 32 === 1 && parent !== undefined ? parent : null;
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
  if (parent === undefined || tomb === undefined) throw new Error("seed");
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

// brandEid rebuilds packed eid bytes as an EntityID.
function brandEid(raw: Uint8Array): EntityID {
  const dec = new Decoder(raw);
  const [obj, st] = dec.readStruct(eidCodec);
  if (st !== Status.Success || !dec.done()) {
    throw new Error("eid");
  }
  return take(makeEID(obj), "eid");
}

// numOf reads a SQLite number. A bigint is converted when it is a safe time.
function numOf(v: Cell): number {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  throw new Error("num");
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
function readEnt(item: Row): Ent {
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
  const ent: Ent = {
    eid: brandEid(eid),
    type,
    createdAt: new Date(numOf(crd ?? null)),
    updatedAt: new Date(numOf(upd ?? null)),
    ctr: numOf(ctr ?? null),
    body: bod,
  };
  if (pidRaw instanceof Uint8Array) ent.pid = brandEid(pidRaw);
  else if (pidRaw !== null && pidRaw !== undefined) throw new Error("pid");
  if (typeof tagsRaw === "string") ent.tags = readTags(tagsRaw);
  else if (tagsRaw !== null && tagsRaw !== undefined) throw new Error("tags");
  return ent;
}

// sqlFrame reads one prepared query as live ents.
function sqlFrame(stmt: StatementSync, arg: string | Uint8Array): Ent[] {
  const out: Ent[] = [];
  for (const item of stmt.iterate(arg)) out.push(readEnt(item));
  return out;
}

// planOf returns the query plan's detail lines.
function planOf(db: DatabaseSync, sql: string): string {
  const lines: string[] = [];
  for (const item of db.prepare(`EXPLAIN QUERY PLAN ${sql}`).iterate()) {
    const detail = item.detail;
    if (typeof detail !== "string") throw new Error("plan");
    lines.push(detail);
  }
  return lines.join("; ");
}

// openRead opens the built database for a frame.
function openRead(): DatabaseSync {
  return new DatabaseSync(sqlPath, { readOnly: true });
}

// check checks that ents are the expected indexes, in newest-first order.
function check(
  ents: Ent[],
  idxs: number[],
  kind: "task" | "hot" | "one",
): void {
  if (ents.length !== idxs.length) throw new Error("n");
  for (let i = 0; i < ents.length; i++) {
    const ent = ents[i];
    const idx = idxs[i];
    if (ent === undefined || idx === undefined) throw new Error("row");
    if (ent.updatedAt.getTime() !== createdMs + idx) throw new Error("upd");
    if (ent.createdAt.getTime() !== createdMs) throw new Error("crd");
    if (ent.body.byteLength !== 64 || ent.body[0] !== 1) {
      throw new Error("body");
    }
    if (ent.ctr !== 1) throw new Error("ctr");
    if (kind === "task" && ent.type !== "task") throw new Error("type");
    if (kind === "one") {
      const want = idx % taskStep === 0 ? "task" : "note";
      if (ent.type !== want) throw new Error("type");
    }
    if (kind === "hot") {
      if (ent.tags === undefined || ent.tags[0] !== "hot") {
        throw new Error("tag");
      }
    } else if (idx % hotStep === 0) {
      if (ent.tags === undefined || ent.tags[0] !== "hot") {
        throw new Error("tag");
      }
    } else if (ent.tags !== undefined) throw new Error("tag");
    if (idx % 32 === 1) {
      if (ent.pid === undefined || !same(ent.pid, eidAt(1_000))) {
        throw new Error("pid");
      }
    } else if (ent.pid !== undefined) throw new Error("pid");
  }
}

// checkEids checks each ent id against the fixture's eid for that index.
function checkEids(ents: Ent[], idxs: number[]): void {
  for (let i = 0; i < ents.length; i++) {
    const ent = ents[i];
    const idx = idxs[i];
    if (ent === undefined || idx === undefined) throw new Error("eid");
    if (!same(ent.eid, eidAt(1_000 + idx))) throw new Error("eid");
  }
}

// buildTree writes the fixture into a TreeDB file.
async function buildTree(): Promise<void> {
  const db = await createTree();
  let parent: EntityID | undefined;
  for (let i = 0; i < listN; i++) {
    const id = eidAt(1_000 + i);
    if (i === 0) parent = id;
    const upd = createdMs + (i === tombAt ? listN : i);
    const live = i !== tombAt;
    const name = i % taskStep === 0 ? "task" : "note";
    const hot = live && i % hotStep === 0;
    const pid = live && i % 32 === 1 ? parent : undefined;
    const st = await db.put({
      eid: id,
      crd: createdMs,
      upd,
      ctr: live ? 1 : 2,
      typ: live ? name : "",
      pid,
      tags: hot ? ["hot"] : undefined,
      body: live ? body : undefined,
    });
    if (st !== Status.Success) throw new Error("put");
  }
  if (await db.flush() !== Status.Success) throw new Error("flush");
  db.close();
}

// createTree creates an empty TreeDB on treePath.
async function createTree(): Promise<TreeDB> {
  const io = take(openPageFile(treePath), "tree");
  return take(await TreeDB.create(io, new PageSeal()), "tree");
}

// openTree opens the TreeDB written by buildTree.
async function openTree(): Promise<TreeDB> {
  const io = take(openPageFile(treePath), "tree");
  return take(await TreeDB.open(io, new PageSeal()), "tree");
}

await Deno.remove(root, { recursive: true }).catch(() => undefined);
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

let db = openRead();
let byType = db.prepare(typeSql);
let byTag = db.prepare(tagSql);
let byEid = db.prepare(oneSql);
const typePlan = planOf(db, typeSql);
const tagPlan = planOf(db, tagSql);
const onePlan = planOf(db, oneSql);
console.log(`type plan ${typePlan}`);
console.log(`tag plan ${tagPlan}`);
console.log(`one plan ${onePlan}`);
if (typePlan.includes("TEMP B-TREE") || !typePlan.includes("ents_typ_upd")) {
  throw new Error("type plan");
}
if (tagPlan.includes("TEMP B-TREE") || !tagPlan.includes("ent_tags_tag_upd")) {
  throw new Error("tag plan");
}
if (onePlan.includes("SCAN")) throw new Error("one plan");

const taskIdxs = newest(taskStep);
const hotIdxs = newest(hotStep);
const oneEid = eidAt(1_000 + oneIdx);
check(sqlFrame(byType, "task"), taskIdxs, "task");
checkEids(sqlFrame(byType, "task"), taskIdxs);
check(sqlFrame(byTag, "hot"), hotIdxs, "hot");
checkEids(sqlFrame(byTag, "hot"), hotIdxs);
check(sqlFrame(byEid, oneEid), [oneIdx], "one");
checkEids(sqlFrame(byEid, oneEid), [oneIdx]);
let trees = await openTree();
await check(take(await trees.byType("task", frameN), "task"), taskIdxs, "task");
await checkEids(
  take(await trees.byType("task", frameN), "task"),
  taskIdxs,
);
await check(take(await trees.byTag("hot", frameN), "hot"), hotIdxs, "hot");
await checkEids(take(await trees.byTag("hot", frameN), "hot"), hotIdxs);
const one = await treeOne(trees, oneEid);
check(one.ents, [oneIdx], "one");
checkEids(one.ents, [oneIdx]);
console.log("checked");

// sqlSamples times kind. Cold reopens the database after dropping its cache.
function sqlSamples(kind: "task" | "hot", cold: boolean): Sample[] {
  const rows: Sample[] = [];
  const n = cold ? 5 : 10;
  const idxs = kind === "task" ? taskIdxs : hotIdxs;
  for (let i = 0; i < n; i++) {
    if (cold) {
      db.close();
      dropCache(sqlPath);
      dropCache(`${sqlPath}-wal`);
      dropCache(`${sqlPath}-shm`);
      db = openRead();
      byType = db.prepare(typeSql);
      byTag = db.prepare(tagSql);
      byEid = db.prepare(oneSql);
    }
    const t0 = performance.now();
    const ents = kind === "task"
      ? sqlFrame(byType, "task")
      : sqlFrame(byTag, "hot");
    const ms = performance.now() - t0;
    check(ents, idxs, kind);
    rows.push({ ms, head: ms });
  }
  return rows;
}

// treeOne times one ent from the eid tree.
async function treeOne(trees: TreeDB, eid: Uint8Array): Promise<Frame> {
  const t0 = performance.now();
  const [ent, st] = await trees.get(eid);
  if (st !== Status.Success || ent === undefined) throw new Error("ent");
  const ms = performance.now() - t0;
  return { ents: [ent], head: ms, ms };
}

// treeSamples times kind on the order index. Cold reopens the pager after dropping its cache.
async function treeSamples(
  kind: "task" | "hot",
  cold: boolean,
): Promise<Sample[]> {
  const rows: Sample[] = [];
  const n = cold ? 5 : 10;
  const idxs = kind === "task" ? taskIdxs : hotIdxs;
  for (let i = 0; i < n; i++) {
    if (cold) {
      trees.close();
      dropCache(treePath);
      trees = await openTree();
    }
    const t0 = performance.now();
    const ents = kind === "task"
      ? take(await trees.byType("task", frameN), "task")
      : take(await trees.byTag("hot", frameN), "hot");
    const ms = performance.now() - t0;
    check(ents, idxs, kind);
    checkEids(ents, idxs);
    rows.push({ ms, head: ms });
  }
  return rows;
}

// treeOneSamples times one ent. Cold reopens the pager after dropping its cache.
async function treeOneSamples(cold: boolean): Promise<Sample[]> {
  const rows: Sample[] = [];
  const n = cold ? 5 : 10;
  for (let i = 0; i < n; i++) {
    if (cold) {
      trees.close();
      dropCache(treePath);
      trees = await openTree();
    }
    const frame = await treeOne(trees, oneEid);
    check(frame.ents, [oneIdx], "one");
    checkEids(frame.ents, [oneIdx]);
    rows.push({ ms: frame.ms, head: frame.head });
  }
  return rows;
}

// sqlOneSamples times one eid. Cold reopens the database after dropping its cache.
function sqlOneSamples(cold: boolean): Sample[] {
  const rows: Sample[] = [];
  const n = cold ? 5 : 10;
  for (let i = 0; i < n; i++) {
    if (cold) {
      db.close();
      dropCache(sqlPath);
      dropCache(`${sqlPath}-wal`);
      dropCache(`${sqlPath}-shm`);
      db = openRead();
      byType = db.prepare(typeSql);
      byTag = db.prepare(tagSql);
      byEid = db.prepare(oneSql);
    }
    const t0 = performance.now();
    const ents = sqlFrame(byEid, oneEid);
    const ms = performance.now() - t0;
    check(ents, [oneIdx], "one");
    checkEids(ents, [oneIdx]);
    rows.push({ ms, head: ms });
  }
  return rows;
}

console.log(
  "TTFUI: 50 newest live ents, each with eid, type, pid, tags, " +
    "times, counter, and body.",
);
console.log(
  "type task is every 5th ent (200000). tag hot is every 16th ent (62500).",
);
console.log(
  `one ent is index ${oneIdx}, a note whose parent is ent 0.`,
);
const sqlTaskCold = sqlSamples("task", true);
const sqlTaskWarm = sqlSamples("task", false);
const sqlHotCold = sqlSamples("hot", true);
const sqlHotWarm = sqlSamples("hot", false);
const sqlOneCold = sqlOneSamples(true);
const sqlOneWarm = sqlOneSamples(false);
const treeTaskCold = await treeSamples("task", true);
const treeTaskWarm = await treeSamples("task", false);
const treeHotCold = await treeSamples("hot", true);
const treeHotWarm = await treeSamples("hot", false);
const treeOneCold = await treeOneSamples(true);
const treeOneWarm = await treeOneSamples(false);
report("sqlite type cold", sqlTaskCold);
report("sqlite type warm", sqlTaskWarm);
report("sqlite tag cold", sqlHotCold);
report("sqlite tag warm", sqlHotWarm);
report("sqlite one cold", sqlOneCold);
report("sqlite one warm", sqlOneWarm);
report("tree type cold", treeTaskCold);
report("tree type warm", treeTaskWarm);
report("tree tag cold", treeHotCold);
report("tree tag warm", treeHotWarm);
report("tree one cold", treeOneCold);
report("tree one warm", treeOneWarm);
db.close();
trees.close();
await Deno.remove(root, { recursive: true });
