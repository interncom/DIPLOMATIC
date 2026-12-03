// Times one ent, and the first frame of 50, from a million-row pile and SQLite.

import { DatabaseSync, type StatementSync } from "node:sqlite";
import { Decoder } from "../../../shared/codec.ts";
import { Block } from "../../../shared/blockpile/block.ts";
import { BlockMap } from "../../../shared/blockpile/blockmap.ts";
import {
  putU32,
  readU32,
  readU64,
  readVarU32,
  readWidth,
  uvar,
  varU32MaxBytes,
  word4,
  words4,
} from "../../../shared/blockpile/bytes.ts";
import {
  colChunkSlots,
  Column,
  unsetClk,
} from "../../../shared/blockpile/column.ts";
import { tagIdxBytes } from "../../../shared/blockpile/consts.ts";
import { type Ent, noneIdx, PileDB } from "../../../shared/blockpile/piledb.ts";
import { StrDict } from "../../../shared/blockpile/strdict.ts";
import { tagChunkSlots, TagMap } from "../../../shared/blockpile/tagmap.ts";
import {
  blockCodec,
  blockFilePath,
  type IPileStorage,
  type PileFile,
} from "../../../shared/blockpile/storage/block.ts";
import {
  colChunkPath,
  loadCols,
} from "../../../shared/blockpile/storage/column.ts";
import { eidChunkPath } from "../../../shared/blockpile/storage/eid.ts";
import {
  strDictCodec,
  strdictPath,
} from "../../../shared/blockpile/storage/strdict.ts";
import {
  loadTags,
  tagChunkPath,
  tagCountPath,
} from "../../../shared/blockpile/storage/tagmap.ts";
import { eidCodec, makeEID } from "../../../shared/codecs/eid.ts";
import { entRowCodec } from "../../../shared/codecs/ent.ts";
import { clkBytes, Status } from "../../../shared/consts.ts";
import { EntityID } from "../../../shared/types.ts";
import { ValStat } from "../../../shared/valstat.ts";
import { FilePileStorage, openFilePile } from "../../src/storage/pilefile.ts";
import { openPageFile } from "../../src/storage/pagefile.ts";
import { Pager } from "../../../shared/blockpile/pager.ts";
import { TreeDB } from "../../../shared/blockpile/treedb.ts";

const root = "/home/rdr/.cache/diplomatic-pile-bench/ttfui";
const pileDir = `${root}/pile`;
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

// Rank is an ent index and its updated time.
type Rank = { idx: number; ms: number };

// Heads is the type and updated-time columns for one frame.
type Heads = {
  upds: Column;
  typs: Column;
  typDict: StrDict;
  num: number;
};

// PageSet is the column pages that hold a set of ent indexes.
type PageSet = {
  width: number;
  per: number;
  files: Map<number, Uint8Array>;
};

// EidChunk is one decoded eid file and the ent index it starts at.
type EidChunk = { base: number; lens: number[]; raw: Uint8Array };

// Frame is one timed read. head is the time to know the 50 indexes.
type Frame = { ents: Ent[]; head: number; ms: number };

// Sample is one frame's time and how many bytes the read returned.
type Sample = { ms: number; head: number; bytes: number; files: number };

// eidAt mints eid number n at the fixture's created time.
function eidAt(n: number): EntityID {
  idBuf[0] = n & 0xff;
  idBuf[1] = (n >>> 8) & 0xff;
  idBuf[2] = (n >>> 16) & 0xff;
  idBuf[3] = (n >>> 24) & 0xff;
  const [eid, st] = makeEID({ id: idBuf, ts: new Date(createdMs) });
  if (st !== Status.Success || eid === undefined) throw new Error("eid");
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

// slot returns readMany result i.
function slot(got: ValStat<Uint8Array>[], i: number, what: string): Uint8Array {
  const row = got[i];
  if (row === undefined) throw new Error(what);
  return take(row, what);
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

// Best keeps the n newest ranks. The oldest of those sits at the root.
class Best {
  #xs: Rank[] = [];

  // constructor sets n, how many ranks to keep.
  constructor(readonly n: number) {}

  // add keeps idx when its time is among the newest n.
  add(idx: number, ms: number): void {
    if (this.#xs.length < this.n) {
      this.#xs.push({ idx, ms });
      this.#up(this.#xs.length - 1);
      return;
    }
    const root = this.#xs[0];
    if (root === undefined || ms <= root.ms) return;
    this.#xs[0] = { idx, ms };
    this.#down(0);
  }

  // list returns the ranks, newest first.
  list(): Rank[] {
    const out = this.#xs.slice();
    out.sort((a, b) => b.ms - a.ms);
    return out;
  }

  // up restores the heap from i toward the root.
  #up(i: number): void {
    let at = i;
    while (at > 0) {
      const p = (at - 1) >>> 1;
      const here = this.#xs[at];
      const parent = this.#xs[p];
      if (
        here === undefined || parent === undefined || parent.ms <= here.ms
      ) return;
      this.#xs[p] = here;
      this.#xs[at] = parent;
      at = p;
    }
  }

  // down restores the heap from i toward the leaves.
  #down(i: number): void {
    let at = i;
    const n = this.#xs.length;
    while (true) {
      let best = at;
      const left = at * 2 + 1;
      const right = left + 1;
      const here = this.#xs[best];
      if (here === undefined) return;
      if (left < n) {
        const child = this.#xs[left];
        if (child !== undefined && child.ms < here.ms) best = left;
      }
      if (right < n) {
        const child = this.#xs[right];
        const cur = this.#xs[best];
        if (child !== undefined && cur !== undefined && child.ms < cur.ms) {
          best = right;
        }
      }
      if (best === at) return;
      const swap = this.#xs[best];
      const from = this.#xs[at];
      if (swap === undefined || from === undefined) return;
      this.#xs[best] = from;
      this.#xs[at] = swap;
      at = best;
    }
  }
}

// Meter counts the bytes and paths of each read.
class Meter implements IPileStorage {
  bytes = 0;
  paths: string[] = [];

  // constructor wraps inner, the store the frame reads.
  constructor(private inner: FilePileStorage) {}

  // write stores bytes at path.
  write(path: string, bytes: Uint8Array): Promise<ValStat<void>> {
    return this.inner.write(path, bytes);
  }

  // read returns one file and counts it.
  async read(path: string): Promise<ValStat<Uint8Array>> {
    this.paths.push(path);
    const got = await this.inner.read(path);
    if (got[1] === Status.Success && got[0] !== undefined) {
      this.bytes += got[0].byteLength;
    }
    return got;
  }

  // readMany returns every path and counts the bytes.
  async readMany(paths: readonly string[]): Promise<ValStat<Uint8Array>[]> {
    for (const path of paths) this.paths.push(path);
    const got = await this.inner.readMany(paths);
    for (const row of got) {
      if (row[1] === Status.Success && row[0] !== undefined) {
        this.bytes += row[0].byteLength;
      }
    }
    return got;
  }

  // writeMany stores every file.
  writeMany(files: readonly PileFile[]): Promise<ValStat<void>> {
    return this.inner.writeMany(files);
  }
}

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

// buildPile writes the 1mm fixture, including the tombstone at index 2.
async function buildPile(): Promise<void> {
  const opened = take(await openFilePile(pileDir), "open");
  const db = new PileDB();
  let parent: EntityID | undefined;
  let tomb: EntityID | undefined;
  for (let base = 0; base < listN; base += 8192) {
    const ops = [];
    const end = Math.min(listN, base + 8192);
    for (let i = base; i < end; i++) {
      const eid = eidAt(1_000 + i);
      if (i === 0) parent = eid;
      if (i === tombAt) tomb = eid;
      ops.push({
        eid,
        off: i,
        ctr: 1,
        type: i % taskStep === 0 ? "task" : "note",
        body,
        ...(i % hotStep === 0 ? { tags: ["hot"] } : {}),
        ...(i % 32 === 1 && parent !== undefined ? { pid: parent } : {}),
      });
    }
    const listed = await db.apply(ops);
    if (listed.stats.some((s) => s !== Status.Success)) throw new Error("list");
  }
  if (parent === undefined || tomb === undefined) throw new Error("seed");
  const killed = await db.apply([{ eid: tomb, off: listN, ctr: 2 }]);
  if (killed.stats[0] !== Status.Success) throw new Error("tomb");
  const saved = await db.saveDirty(opened);
  if (saved[1] !== Status.Success) throw new Error("save");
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

// buildSql writes the same fixture and indexes the two frame queries.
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

// dictOf decodes one string dict.
function dictOf(bytes: Uint8Array): StrDict {
  const [dict, st] = new Decoder(bytes).readStruct(strDictCodec);
  if (st !== Status.Success || dict === undefined) throw new Error("dict");
  return dict;
}

// loadRank reads the type column, the updated-time column, and the type dict.
async function loadRank(store: Meter): Promise<Heads> {
  const typPath = take(strdictPath("typ"), "typ");
  const got = await store.readMany(["upds.cnt", "typs.cnt", typPath]);
  const specs = [
    {
      name: "upds",
      width: clkBytes,
      blank: unsetClk,
      count: slot(got, 0, "upds"),
    },
    { name: "typs", width: 4, blank: noneIdx, count: slot(got, 1, "typs") },
  ];
  const cols = take(await loadCols(store, specs), "cols");
  const upds = cols[0];
  const typs = cols[1];
  if (upds === undefined || typs === undefined) throw new Error("cols");
  return {
    upds,
    typs,
    typDict: dictOf(slot(got, 2, "typ")),
    num: typs.num,
  };
}

// readPages reads the pages of name that hold idxs.
async function readPages(
  store: Meter,
  name: string,
  width: number,
  idxs: readonly number[],
): Promise<PageSet> {
  const per = colChunkSlots(width);
  if (per < 1) throw new Error(name);
  const ids: number[] = [];
  for (const idx of idxs) {
    const id = Math.floor(idx / per);
    if (!ids.includes(id)) ids.push(id);
  }
  const paths: string[] = [];
  for (const id of ids) paths.push(take(colChunkPath(name, id), name));
  const got = paths.length === 0 ? [] : await store.readMany(paths);
  const files = new Map<number, Uint8Array>();
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const row = got[i];
    if (id === undefined || row === undefined) throw new Error(name);
    if (row[1] === Status.NotFound) continue;
    files.set(id, take(row, name));
  }
  return { width, per, files };
}

// numOn reads slot i. Past the stored tail is blank.
function numOn(pages: PageSet, i: number, blank: number): number {
  const id = Math.floor(i / pages.per);
  const file = pages.files.get(id);
  if (file === undefined) return blank;
  const off = (i - id * pages.per) * pages.width;
  if (off + pages.width > file.byteLength) return blank;
  if (pages.width === 4) return readU32(file, off);
  if (pages.width === 8) return readU64(file, off);
  throw new Error("width");
}

// topType keeps the newest ents whose type is task.
function topType(heads: Heads): Rank[] {
  const tidx = heads.typDict.idx("task");
  if (tidx === undefined) throw new Error("task");
  const key = new Uint8Array(4);
  putU32(key, 0, tidx);
  const typW = words4(heads.typs.bytes(), heads.typs.num);
  const updW = words4(heads.upds.bytes(), heads.upds.num * 2);
  if (typW === undefined || updW === undefined) throw new Error("align");
  const needle = word4(key);
  const best = new Best(frameN);
  const n = heads.typs.num;
  for (let i = 0; i < n; i++) {
    if (typW[i] !== needle) continue;
    const lo = updW[i * 2];
    const hi = updW[i * 2 + 1];
    if (lo === undefined || hi === undefined) throw new Error("upd");
    best.add(i, hi * 4294967296 + lo);
  }
  const ranks = best.list();
  if (ranks.length !== frameN) throw new Error("top");
  return ranks;
}

// topTag keeps the newest live ents that carry hot.
function topTag(heads: Heads, tags: TagMap, tagDict: StrDict): Rank[] {
  const code = tagDict.idx("hot");
  if (code === undefined) throw new Error("hot");
  const ents = tags.getEnts(code);
  if (ents === undefined) throw new Error("hot");
  const best = new Best(frameN);
  for (const i of ents) {
    const typ = heads.typs.numAt(i);
    if (typ === undefined || typ === noneIdx) continue;
    const ms = heads.upds.getNum(i);
    if (ms === undefined || ms === unsetClk) throw new Error("upd");
    best.add(i, ms);
  }
  const ranks = best.list();
  if (ranks.length !== frameN) throw new Error("top");
  return ranks;
}

// openEidChunk reads one eid file into entry lengths and packed bytes.
function openEidChunk(bytes: Uint8Array): { lens: number[]; raw: Uint8Array } {
  const dec = new Decoder(bytes);
  const [count, cs] = dec.readVarInt(varU32MaxBytes);
  if (cs !== Status.Success || count === undefined || count < 1) {
    throw new Error("eid");
  }
  const lens: number[] = [];
  let sum = 0;
  for (let i = 0; i < count; i++) {
    const [n, st] = dec.readVarInt(varU32MaxBytes);
    if (st !== Status.Success || n === undefined || n < 0) {
      throw new Error("eid");
    }
    lens.push(n);
    sum += n;
  }
  const [raw, rst] = dec.readBytes(sum, { zeroCopy: true });
  if (rst !== Status.Success || raw === undefined || !dec.done()) {
    throw new Error("eid");
  }
  return { lens, raw };
}

// eidCuts maps each eid chunk to its first ent index. len is one eid's width.
function eidCuts(order: Uint8Array, len: number): Uint32Array {
  const num = readU32(order, 0);
  const count = readU32(order, 4);
  const cuts = new Uint32Array(count + 1);
  let at = 0;
  for (let i = 0; i < count; i++) {
    cuts[i] = at;
    const sz = readU32(order, 8 + i * 4);
    if (len < 1 || sz % len !== 0) throw new Error("eid width");
    at += sz / len;
  }
  cuts[count] = at;
  if (at !== num) throw new Error("eid num");
  return cuts;
}

// chunkAt returns the eid chunk that holds idx.
function chunkAt(cuts: Uint32Array, idx: number): number {
  let lo = 0;
  let hi = cuts.length - 2;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    const at = cuts[mid] ?? 0;
    if (at > idx) hi = mid - 1;
    else lo = mid;
  }
  return lo;
}

// eidSpan returns the packed eid at idx inside a chunk.
function eidSpan(chunk: EidChunk, idx: number): Uint8Array {
  const local = idx - chunk.base;
  let off = 0;
  for (let i = 0; i < local; i++) off += chunk.lens[i] ?? 0;
  const n = chunk.lens[local];
  if (n === undefined) throw new Error("eid");
  return chunk.raw.subarray(off, off + n);
}

// eidOf returns the eid at idx inside a chunk.
function eidOf(chunk: EidChunk, idx: number): EntityID {
  return brandEid(eidSpan(chunk, idx));
}

// brandEid rebuilds packed eid bytes as an EntityID.
function brandEid(raw: Uint8Array): EntityID {
  const dec = new Decoder(raw);
  const [obj, st] = dec.readStruct(eidCodec);
  if (st !== Status.Success || obj === undefined || !dec.done()) {
    throw new Error("eid");
  }
  return take(makeEID(obj), "eid");
}

// rowBody reads the application body from one stored ent.
function rowBody(stored: Uint8Array): Uint8Array {
  const [row, st] = new Decoder(stored).readStruct(entRowCodec);
  if (st !== Status.Success || row === undefined) throw new Error("ent");
  return row.body ?? new Uint8Array(0);
}

// pileOne reads the live ent at idx from its block. The slot is known.
async function pileOne(store: Meter, idx: number): Promise<Frame> {
  const t0 = performance.now();
  const [map, mst] = BlockMap.open(
    take(await store.read("blockmap-bodies.map"), "map"),
  );
  if (mst !== Status.Success || map === undefined) throw new Error("map");
  const coords = map.get(idx);
  if (coords === undefined) throw new Error("block");
  const [blockIdx, entry] = coords;
  const blockPath = take(blockFilePath(blockIdx), "block");
  const [block, bst] = new Decoder(
    take(await store.read(blockPath), "block"),
  ).readStruct(blockCodec);
  if (bst !== Status.Success || block === undefined) throw new Error("block");
  const stored = block.get(entry);
  if (stored === undefined) throw new Error("ent");
  const [row, rst] = new Decoder(stored).readStruct(entRowCodec);
  if (rst !== Status.Success || row === undefined) throw new Error("ent");
  const ent: Ent = {
    eid: row.eid,
    type: row.typ,
    createdAt: new Date(row.crd),
    updatedAt: new Date(row.upd),
    ctr: row.ctr,
    body: row.body ?? new Uint8Array(0),
  };
  if (row.pid !== undefined) ent.pid = row.pid;
  if (row.tags !== undefined) ent.tags = row.tags;
  const msAll = performance.now() - t0;
  return { ents: [ent], head: msAll, ms: msAll };
}

// codesAt returns ent i's tag codes in a chunk of n ents.
function codesAt(file: Uint8Array, n: number, i: number): number[] {
  const width = tagIdxBytes;
  const count = readWidth(file, i * width, width);
  if (count === 0) return [];
  let skip = 0;
  for (let e = 0; e < i; e++) skip += readWidth(file, e * width, width);
  const lenAt = readVarU32(file, n * width);
  if (lenAt < 0) throw new Error("tag");
  const len = uvar[0] ?? 0;
  const raw = file.subarray(lenAt, lenAt + len);
  let q = 0;
  for (let s = 0; s < skip; s++) {
    q = readVarU32(raw, q);
    if (q < 0) throw new Error("tag");
  }
  const out: number[] = [];
  for (let c = 0; c < count; c++) {
    q = readVarU32(raw, q);
    if (q < 0) throw new Error("tag");
    out.push(uvar[0] ?? 0);
  }
  return out;
}

// namesOf resolves tag codes. No codes means the ent has no tags.
function namesOf(dict: StrDict, codes: number[]): string[] | undefined {
  if (codes.length === 0) return undefined;
  const names: string[] = [];
  for (const code of codes) {
    const name = dict.get(code);
    if (name === undefined) throw new Error("tag");
    names.push(name);
  }
  return names;
}

// materialize reads bodies, eids, and tags for ranks and returns those ents.
async function materialize(
  store: Meter,
  heads: Heads,
  ranks: Rank[],
  tags: TagMap | undefined,
  tagDict: StrDict,
): Promise<Ent[]> {
  const meta = await store.readMany([
    "blockmap-bodies.map",
    "eidorder.ord",
  ]);
  const [map, mst] = BlockMap.open(slot(meta, 0, "map"));
  if (mst !== Status.Success || map === undefined) throw new Error("map");
  const order = slot(meta, 1, "order");
  const idxs: number[] = [];
  for (const rank of ranks) idxs.push(rank.idx);
  const crds = await readPages(store, "crds", clkBytes, idxs);
  const pids = await readPages(store, "pids", 4, idxs);
  const ctrs = await readPages(store, "ctrs", 4, idxs);
  const count = readU32(order, 4);
  const tailI = count - 1;
  const paths: string[] = [take(eidChunkPath(tailI), "eid")];
  const blockIds: number[] = [];
  for (const rank of ranks) {
    const coords = map.get(rank.idx);
    if (coords === undefined) throw new Error("block");
    if (!blockIds.includes(coords[0])) blockIds.push(coords[0]);
  }
  for (const id of blockIds) paths.push(take(blockFilePath(id), "block"));
  const per = tagChunkSlots();
  const tagIds: number[] = [];
  if (tags === undefined) {
    for (const rank of ranks) {
      const id = Math.floor(rank.idx / per);
      if (!tagIds.includes(id)) tagIds.push(id);
    }
    for (const id of tagIds) paths.push(take(tagChunkPath("tags", id), "tag"));
  }
  const got = await store.readMany(paths);
  const tail = openEidChunk(slot(got, 0, "eid"));
  const width = tail.lens[0];
  if (width === undefined) throw new Error("eid");
  for (const n of tail.lens) if (n !== width) throw new Error("eid width");
  const cuts = eidCuts(order, width);
  const chunks = new Map<number, EidChunk>();
  const base = cuts[tailI];
  if (base === undefined) throw new Error("cut");
  chunks.set(tailI, { base, lens: tail.lens, raw: tail.raw });

  // A parent eid can sit in an earlier chunk than the frame.
  const moreI: number[] = [];
  for (const rank of ranks) {
    const c = chunkAt(cuts, rank.idx);
    if (!chunks.has(c) && !moreI.includes(c)) moreI.push(c);
    const pidx = numOn(pids, rank.idx, noneIdx);
    if (pidx === noneIdx) continue;
    const pc = chunkAt(cuts, pidx);
    if (!chunks.has(pc) && !moreI.includes(pc)) moreI.push(pc);
  }
  if (moreI.length > 0) {
    const morePaths: string[] = [];
    for (const id of moreI) morePaths.push(take(eidChunkPath(id), "eid"));
    const extra = await store.readMany(morePaths);
    for (let i = 0; i < moreI.length; i++) {
      const id = moreI[i];
      if (id === undefined) throw new Error("eid");
      const opened = openEidChunk(slot(extra, i, "eid"));
      const at = cuts[id];
      if (at === undefined) throw new Error("cut");
      chunks.set(id, { base: at, lens: opened.lens, raw: opened.raw });
    }
  }

  // Decode the body blocks from the same read as the tail eid chunk.
  const blocks = new Map<number, Block>();
  for (let i = 0; i < blockIds.length; i++) {
    const id = blockIds[i];
    if (id === undefined) throw new Error("block");
    const [block, bst] = new Decoder(slot(got, 1 + i, "block")).readStruct(
      blockCodec,
    );
    if (bst !== Status.Success || block === undefined) throw new Error("block");
    blocks.set(id, block);
  }
  const tagFiles = new Map<number, Uint8Array>();
  if (tags === undefined) {
    const at = 1 + blockIds.length;
    for (let i = 0; i < tagIds.length; i++) {
      const id = tagIds[i];
      if (id === undefined) throw new Error("tag");
      tagFiles.set(id, slot(got, at + i, "tag"));
    }
  }

  // Build each ent from its eid, head, tags, and body.
  const tagChunks = heads.num === 0 ? 0 : Math.floor((heads.num - 1) / per) + 1;
  const out: Ent[] = [];
  for (const rank of ranks) {
    const coords = map.get(rank.idx);
    if (coords === undefined) throw new Error("block");
    const [blockIdx, entry] = coords;
    const block = blocks.get(blockIdx);
    if (block === undefined) throw new Error("block");
    const stored = block.get(entry);
    if (stored === undefined) throw new Error("body");
    const body = rowBody(stored);
    const chunk = chunks.get(chunkAt(cuts, rank.idx));
    if (chunk === undefined) throw new Error("eid");
    const typIdx = heads.typs.numAt(rank.idx);
    const type = typIdx === undefined ? undefined : heads.typDict.get(typIdx);
    const crd = numOn(crds, rank.idx, unsetClk);
    const ctr = numOn(ctrs, rank.idx, 0);
    if (type === undefined || crd === unsetClk) throw new Error("head");
    const pidx = numOn(pids, rank.idx, noneIdx);
    let pid: EntityID | undefined;
    if (pidx !== noneIdx) {
      const parent = chunks.get(chunkAt(cuts, pidx));
      if (parent === undefined) throw new Error("pid");
      pid = eidOf(parent, pidx);
    }
    let tagNames: string[] | undefined;
    if (tags !== undefined) {
      tagNames = namesOf(tagDict, tags.getTags(rank.idx) ?? []);
    } else {
      const id = Math.floor(rank.idx / per);
      const file = tagFiles.get(id);
      if (file === undefined) throw new Error("tag");
      const n = id + 1 === tagChunks ? heads.num - id * per : per;
      const local = rank.idx - id * per;
      tagNames = namesOf(tagDict, codesAt(file, n, local));
    }
    const ent: Ent = {
      eid: eidOf(chunk, rank.idx),
      type,
      createdAt: new Date(crd),
      updatedAt: new Date(rank.ms),
      ctr,
      body,
    };
    if (pid !== undefined) ent.pid = pid;
    if (tagNames !== undefined) ent.tags = tagNames;
    out.push(ent);
  }
  return out;
}

// pileType reads the 50 newest tasks and the blocks that hold them.
async function pileType(store: Meter): Promise<Frame> {
  const t0 = performance.now();
  const heads = await loadRank(store);
  const ranks = topType(heads);
  const head = performance.now() - t0;
  const tagPath = take(strdictPath("tag"), "tag");
  const tagDict = dictOf(take(await store.read(tagPath), "tag"));
  const ents = await materialize(store, heads, ranks, undefined, tagDict);
  return { ents, head, ms: performance.now() - t0 };
}

// pileTag reads the 50 newest hot ents and the blocks that hold them.
async function pileTag(store: Meter): Promise<Frame> {
  const t0 = performance.now();
  const heads = await loadRank(store);
  const tagPath = take(strdictPath("tag"), "tag");
  const tagCnt = take(tagCountPath("tags"), "tags.cnt");
  const got = await store.readMany([tagPath, tagCnt]);
  const tagDict = dictOf(slot(got, 0, "tag"));
  const tags = take(await loadTags(store, "tags", slot(got, 1, "cnt")), "tags");
  const ranks = topTag(heads, tags, tagDict);
  const head = performance.now() - t0;
  const ents = await materialize(store, heads, ranks, tags, tagDict);
  return { ents, head, ms: performance.now() - t0 };
}

type Cell = string | number | bigint | Uint8Array | null;
type Row = Record<string, Cell>;

const typeSql = "SELECT eid, typ, pid, tags, bod, crd, upd, ctr " +
  `FROM ents WHERE typ = ? ORDER BY upd DESC LIMIT ${frameN}`;
const tagSql = "SELECT e.eid, e.typ, e.pid, e.tags, e.bod, e.crd, " +
  "e.upd, e.ctr FROM ent_tags t JOIN ents e ON e.eid = t.eid " +
  `WHERE t.tag = ? ORDER BY t.upd DESC LIMIT ${frameN}`;
const oneSql = "SELECT eid, typ, pid, tags, bod, crd, upd, ctr " +
  "FROM ents WHERE eid = ?";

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
function buildTree(): void {
  const db = createTree();
  let parent: EntityID | undefined;
  for (let i = 0; i < listN; i++) {
    const id = eidAt(1_000 + i);
    if (i === 0) parent = id;
    const upd = createdMs + (i === tombAt ? listN : i);
    const live = i !== tombAt;
    const name = i % taskStep === 0 ? "task" : "note";
    const hot = live && i % hotStep === 0;
    const pid = live && i % 32 === 1 ? parent : undefined;
    const st = db.put({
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
  if (db.flush() !== Status.Success) throw new Error("flush");
  db.close();
}

// createTree creates an empty TreeDB on treePath.
function createTree(): TreeDB {
  const io = take(openPageFile(treePath), "tree");
  const pager = take(Pager.open(io), "pager");
  return take(TreeDB.create(pager), "tree");
}

// openTree opens the TreeDB written by buildTree.
function openTree(): TreeDB {
  const io = take(openPageFile(treePath), "tree");
  const pager = take(Pager.open(io), "pager");
  return take(TreeDB.open(pager), "tree");
}

await Deno.remove(root, { recursive: true }).catch(() => undefined);
console.log("building pile");
const builtPile = performance.now();
await buildPile();
console.log(`pile build ${(performance.now() - builtPile).toFixed(0)} ms`);
console.log("building sqlite");
const builtSql = performance.now();
buildSql();
console.log(`sqlite build ${(performance.now() - builtSql).toFixed(0)} ms`);
console.log("building tree");
const builtTree = performance.now();
buildTree();
console.log(`tree build ${(performance.now() - builtTree).toFixed(0)} ms`);
const colBytes = (await Deno.stat(`${pileDir}/columns`)).size;
const sqlBytes = (await Deno.stat(sqlPath)).size;
const treeBytes = (await Deno.stat(treePath)).size;
console.log(`columns ${colBytes} sqlite ${sqlBytes} tree ${treeBytes}`);

const meter = new Meter(new FilePileStorage(pileDir));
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
const piledTask = await pileType(meter);
check(piledTask.ents, taskIdxs, "task");
checkEids(piledTask.ents, taskIdxs);
const piledHot = await pileTag(meter);
check(piledHot.ents, hotIdxs, "hot");
checkEids(piledHot.ents, hotIdxs);
check(sqlFrame(byType, "task"), taskIdxs, "task");
checkEids(sqlFrame(byType, "task"), taskIdxs);
check(sqlFrame(byTag, "hot"), hotIdxs, "hot");
checkEids(sqlFrame(byTag, "hot"), hotIdxs);
const piledOne = await pileOne(meter, oneIdx);
check(piledOne.ents, [oneIdx], "one");
checkEids(piledOne.ents, [oneIdx]);
check(sqlFrame(byEid, oneEid), [oneIdx], "one");
checkEids(sqlFrame(byEid, oneEid), [oneIdx]);
let trees = openTree();
check(take(trees.byType("task", frameN), "task"), taskIdxs, "task");
checkEids(take(trees.byType("task", frameN), "task"), taskIdxs);
check(take(trees.byTag("hot", frameN), "hot"), hotIdxs, "hot");
checkEids(take(trees.byTag("hot", frameN), "hot"), hotIdxs);
check(treeOne(trees, oneEid).ents, [oneIdx], "one");
checkEids(treeOne(trees, oneEid).ents, [oneIdx]);
console.log("checked");

// pileSamples times kind. Cold drops the pile directory's page cache first.
async function pileSamples(
  kind: "task" | "hot",
  cold: boolean,
): Promise<Sample[]> {
  const rows: Sample[] = [];
  const n = cold ? 5 : 10;
  const idxs = kind === "task" ? taskIdxs : hotIdxs;
  for (let i = 0; i < n; i++) {
    if (cold) dropCache(pileDir);
    meter.bytes = 0;
    meter.paths = [];
    const frame = kind === "task"
      ? await pileType(meter)
      : await pileTag(meter);
    check(frame.ents, idxs, kind);
    rows.push({
      ms: frame.ms,
      head: frame.head,
      bytes: meter.bytes,
      files: meter.paths.length,
    });
  }
  return rows;
}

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
    rows.push({ ms, head: ms, bytes: 0, files: 0 });
  }
  return rows;
}

// treeOne times one ent from the eid tree.
function treeOne(trees: TreeDB, eid: Uint8Array): Frame {
  const t0 = performance.now();
  const [ent, st] = trees.get(eid);
  if (st !== Status.Success || ent === undefined) throw new Error("ent");
  const ms = performance.now() - t0;
  return { ents: [ent], head: ms, ms };
}

// treeSamples times kind on the order index. Cold reopens the pager after dropping its cache.
function treeSamples(kind: "task" | "hot", cold: boolean): Sample[] {
  const rows: Sample[] = [];
  const n = cold ? 5 : 10;
  const idxs = kind === "task" ? taskIdxs : hotIdxs;
  for (let i = 0; i < n; i++) {
    if (cold) {
      trees.close();
      dropCache(treePath);
      trees = openTree();
    }
    const t0 = performance.now();
    const ents = kind === "task"
      ? take(trees.byType("task", frameN), "task")
      : take(trees.byTag("hot", frameN), "hot");
    const ms = performance.now() - t0;
    check(ents, idxs, kind);
    checkEids(ents, idxs);
    rows.push({ ms, head: ms, bytes: 0, files: 0 });
  }
  return rows;
}

// treeOneSamples times one ent. Cold reopens the pager after dropping its cache.
function treeOneSamples(cold: boolean): Sample[] {
  const rows: Sample[] = [];
  const n = cold ? 5 : 10;
  for (let i = 0; i < n; i++) {
    if (cold) {
      trees.close();
      dropCache(treePath);
      trees = openTree();
    }
    const frame = treeOne(trees, oneEid);
    check(frame.ents, [oneIdx], "one");
    checkEids(frame.ents, [oneIdx]);
    rows.push({ ms: frame.ms, head: frame.head, bytes: 0, files: 0 });
  }
  return rows;
}

// pileOneSamples times one ent. Cold drops the pile directory's page cache first.
async function pileOneSamples(cold: boolean): Promise<Sample[]> {
  const rows: Sample[] = [];
  const n = cold ? 5 : 10;
  for (let i = 0; i < n; i++) {
    if (cold) dropCache(pileDir);
    meter.bytes = 0;
    meter.paths = [];
    const frame = await pileOne(meter, oneIdx);
    check(frame.ents, [oneIdx], "one");
    checkEids(frame.ents, [oneIdx]);
    rows.push({
      ms: frame.ms,
      head: frame.head,
      bytes: meter.bytes,
      files: meter.paths.length,
    });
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
    rows.push({ ms, head: ms, bytes: 0, files: 0 });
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
  `one ent is index ${oneIdx}, a note whose parent is ent 0. ` +
    "pile reads that block. sqlite reads its eid.",
);
const pileTaskCold = await pileSamples("task", true);
const pileTaskWarm = await pileSamples("task", false);
const pileHotCold = await pileSamples("hot", true);
const pileHotWarm = await pileSamples("hot", false);
const sqlTaskCold = sqlSamples("task", true);
const sqlTaskWarm = sqlSamples("task", false);
const sqlHotCold = sqlSamples("hot", true);
const sqlHotWarm = sqlSamples("hot", false);
const pileOneCold = await pileOneSamples(true);
const pileOneWarm = await pileOneSamples(false);
const sqlOneCold = sqlOneSamples(true);
const sqlOneWarm = sqlOneSamples(false);
const treeTaskCold = treeSamples("task", true);
const treeTaskWarm = treeSamples("task", false);
const treeHotCold = treeSamples("hot", true);
const treeHotWarm = treeSamples("hot", false);
const treeOneCold = treeOneSamples(true);
const treeOneWarm = treeOneSamples(false);
report("pile type cold", pileTaskCold);
report("pile type warm", pileTaskWarm);
report("sqlite type cold", sqlTaskCold);
report("sqlite type warm", sqlTaskWarm);
report("pile tag cold", pileHotCold);
report("pile tag warm", pileHotWarm);
report("sqlite tag cold", sqlHotCold);
report("sqlite tag warm", sqlHotWarm);
report("pile one cold", pileOneCold);
report("pile one warm", pileOneWarm);
report("sqlite one cold", sqlOneCold);
report("sqlite one warm", sqlOneWarm);
report("tree type cold", treeTaskCold);
report("tree type warm", treeTaskWarm);
report("tree tag cold", treeHotCold);
report("tree tag warm", treeHotWarm);
report("tree one cold", treeOneCold);
report("tree one warm", treeOneWarm);
const first = pileTaskCold[0];
const hotFirst = pileHotCold[0];
const oneFirst = pileOneCold[0];
console.log(
  `pile type bytes ${first?.bytes ?? 0} files ${first?.files ?? 0} ` +
    `tag bytes ${hotFirst?.bytes ?? 0} files ${hotFirst?.files ?? 0} ` +
    `one bytes ${oneFirst?.bytes ?? 0} files ${oneFirst?.files ?? 0}`,
);
db.close();
trees.close();
await Deno.remove(root, { recursive: true });
