// PileDB stores ent heads, the dicts those columns index, and the ent blocks.

import {
  Decoder,
  encodeStruct,
  encodeVarIntInBuf,
  ICodecStruct,
} from "../codec.ts";
import { eidCreated } from "../codecs/eid.ts";
import { encodeEntRow, entRowCodec } from "../codecs/ent.ts";
import { checksumSet } from "../checksum.ts";
import { clkBytes, Status } from "../consts.ts";
import { EntityID, Hash, ICrypto, IOp, isMutateOp } from "../types.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { putU32, readU32, readUvar, uvar, word4, words4 } from "./bytes.ts";
import { Block } from "./block.ts";
import { BlockMap } from "./blockmap.ts";
import { BytesDict } from "./bytesdict.ts";
import { Column, unsetClk } from "./column.ts";
import { tagMapEntMaxNum } from "./consts.ts";
import {
  anyDirty,
  DirtyFlags,
  freshDirtyFlags,
  nullDirtyFlags,
} from "./dirty.ts";
import {
  blockCodec,
  blockFilePath,
  blockPath,
  IPileStorage,
  type PileFile,
} from "./storage/block.ts";
import { blockMapCodec, blockmapPath } from "./storage/blockmap.ts";
import { eidFiles, eidOrderPath, loadEids } from "./storage/eid.ts";
import { colCountPath, colFiles, loadCols } from "./storage/column.ts";
import { strDictCodec, strdictPath } from "./storage/strdict.ts";
import { loadTags, tagCountPath, tagFiles } from "./storage/tagmap.ts";
import { StrDict } from "./strdict.ts";
import { TagMap } from "./tagmap.ts";
import { PileHeads } from "./types.ts";

// u32Max is the largest value a four-byte column holds.
const u32Max = 0xffffffff;

// pileGen is the save counter file. It commits with the files of that save.
const pileGen = "gen";

// ColChunks is the dirty chunk indexes taken for one save. undefined skips that column.
type ColChunks = {
  crds: number[] | undefined;
  upds: number[] | undefined;
  pids: number[] | undefined;
  typs: number[] | undefined;
  ctrs: number[] | undefined;
};

// LeafTake is the leaf ids cleared for one save. all rewrites every group.
type LeafTake = {
  all: boolean;
  ids: number[];
};

// fileBytes is one readMany slot. A missing slot is DatabaseError.
function fileBytes(vs: ValStat<Uint8Array> | undefined): ValStat<Uint8Array> {
  if (vs === undefined) return err(Status.DatabaseError);
  return vs;
}

// decoded opens bytes with codec. A missing file is that status.
function decoded<T>(
  vs: ValStat<Uint8Array> | undefined,
  codec: ICodecStruct<T>,
): ValStat<T> {
  const [bytes, st] = fileBytes(vs);
  if (st !== Status.Success) return err(st);
  return new Decoder(bytes).readStruct(codec);
}

// genOf reads the save counter. A missing file is 0.
function genOf(vs: ValStat<Uint8Array> | undefined): ValStat<number> {
  const [bytes, st] = fileBytes(vs);
  if (st === Status.NotFound) return ok(0);
  if (st !== Status.Success) return err(st);
  if (bytes.byteLength !== 4) return err(Status.InvalidMessage);
  return ok(readU32(bytes, 0));
}

// pileFile encodes value with codec at the path from pathVs.
function pileFile<T>(
  pathVs: ValStat<string>,
  codec: ICodecStruct<T>,
  value: T,
): ValStat<PileFile> {
  const [path, pst] = pathVs;
  if (pst !== Status.Success) return err(pst);
  const [bytes, st] = encodeStruct(codec, value);
  if (st !== Status.Success) return err(st);
  return ok([path, bytes]);
}

// noneIdx means a pid or typ slot is absent.
export const noneIdx = u32Max;

function intInvalid(x: number, min?: number, max?: number): boolean {
  if (!Number.isSafeInteger(x)) return true;
  if (min !== undefined && x < min) return true;
  if (max !== undefined && x > max) return true;
  return false;
}

// idx4 packs n as the four-byte key a column scan compares.
function idx4(n: number): Uint8Array {
  const raw = new Uint8Array(4);
  putU32(raw, 0, n);
  return raw;
}

// dateMay reports whether spec can match. A backwards range is InvalidParam.
function dateMay(spec: DateSpec): ValStat<boolean> {
  if (spec instanceof Date) return ok(true);
  if (spec.range.start > spec.range.end) return err(Status.InvalidParam);
  return ok(true);
}

// msHit reports whether ms satisfies exact, or else the range bounds.
function msHit(
  ms: number,
  exact: number | undefined,
  start: number,
  end: number,
  exStart: boolean,
  exEnd: boolean,
): boolean {
  if (exact !== undefined) return ms === exact;
  const ge = exStart ? ms > start : ms >= start;
  const le = exEnd ? ms < end : ms <= end;
  return ge && le;
}

// tagMay reports whether spec can match. An empty tag or prefix cannot.
function tagMay(spec: TagSpec): ValStat<boolean> {
  if (typeof spec === "string") return ok(spec.length > 0);
  if ("range" in spec) {
    if (spec.range.start > spec.range.end) return err(Status.InvalidParam);
    return ok(true);
  }
  return ok(spec.prefix.length > 0);
}

// tagIn reports whether tag satisfies an exact tag, a range, or a prefix.
function tagIn(tag: string, spec: TagSpec): boolean {
  if (typeof spec === "string") return tag === spec;
  if ("range" in spec) {
    const ge = spec.range.excludeStart
      ? tag > spec.range.start
      : tag >= spec.range.start;
    const le = spec.range.excludeEnd
      ? tag < spec.range.end
      : tag <= spec.range.end;
    return ge && le;
  }
  if (spec.prefix.length === 0) return false;
  return tag.startsWith(spec.prefix);
}

// wholeEid means bytes are one eid and nothing follows it.
function wholeEid(bytes: Uint8Array): bytes is EntityID {
  const lenEnd = readUvar(bytes, 0);
  if (lenEnd < 0) return false;
  const len = uvar[0];
  if (!Number.isSafeInteger(len) || len < 0) return false;
  const timeAt = lenEnd + len;
  if (!Number.isSafeInteger(timeAt) || timeAt > bytes.length) return false;
  return readUvar(bytes, timeAt) === bytes.length;
}

// ApplyResult is one status per op, the types that changed, and the eids that applied.
export type ApplyResult = {
  stats: Status[];
  types: Set<string>;
  eids: EntityID[];
};

// Ent is a live ent matching IEntity<Uint8Array>. The pile stores no rlm.
export type Ent = {
  eid: EntityID;
  pid?: EntityID;
  tags?: string[];
  type: string;
  createdAt: Date;
  updatedAt: Date;
  ctr: number;
  body: Uint8Array;
};

// Tombstone is a deleted eid's frontier: eid, updatedAt, and ctr.
export type Tombstone = {
  eid: EntityID;
  updatedAt: Date;
  ctr: number;
};

// EntRow is a live ent or a tombstone.
export type EntRow = Ent | Tombstone;

// IDateRange is inclusive unless excludeStart or excludeEnd is set.
export type IDateRange = {
  start: Date;
  end: Date;
  excludeStart?: boolean;
  excludeEnd?: boolean;
};

// DateSpec is an exact updatedAt or a range.
export type DateSpec = Date | { range: IDateRange };

// ITagRange is an inclusive lexicographic range unless an end is excluded.
export type ITagRange = {
  start: string;
  end: string;
  excludeStart?: boolean;
  excludeEnd?: boolean;
};

// TagSpec is an exact tag, a range, or a prefix.
export type TagSpec =
  | string
  | { range: ITagRange }
  | { prefix: string };

// EntitiesQuery lists live ents of a type, narrowed by pid, tag, or updatedAt.
export type EntitiesQuery =
  | { type: string }
  | { type: string; pid: EntityID }
  | { type: string; tag: TagSpec }
  | { type: string; updatedAt: DateSpec };

// PileDB keeps one slot per eid index.
// Slot i of each column belongs to eids index i.
// A pid is an index into eids. A typ is an index into typDict.
// A tag code is an index into tagDict.
// blockMap places every eid index. A pid with no row keeps an empty entry.
export class PileDB {
  // PileDB is a columnar store.
  // We store the attributes from an ent's head in separate columns.

  // Dictionaries for numerically coding strings, etc...
  // eids holds the raw entity ids. Index i is the eid index.
  eids = new BytesDict();
  // typDict means the type strings typs stores as indexes.
  typDict = new StrDict();
  // tagDict means the tag strings tags stores as codes.
  tagDict = new StrDict();

  // blocks holds stored ents, chunked into blocks, in block-index order.
  blocks: Block[] = [];
  // blockMap locates where each eid index sits in blocks.
  blockMap = new BlockMap();

  // Head columns.
  // crds holds each ent's created time, eight bytes, milliseconds. A new slot is unset.
  crds = new Column(clkBytes, unsetClk);
  // upds holds each ent's updated time, eight bytes, milliseconds. A new slot is unset.
  upds = new Column(clkBytes, unsetClk);
  // pids holds each ent's parent (if any), as an index into eids. A new slot is absent.
  pids = new Column(4, noneIdx);
  // typs holds each ent's type, as an index into typDict. A new slot is absent.
  typs = new Column(4, noneIdx);
  // ctrs holds each ent's message counter, four bytes. A new slot is 0.
  ctrs = new Column(4, 0);
  // tags holds each ent's tag codes. A code is an index into tagDict.
  tags = new TagMap();

  // gen is the last save counter written, or 0 before the first save.
  #gen = 0;

  // eidSaved is how many eid entries the last successful save wrote.
  #eidSaved = 0;

  // eidOrder means the key order is stored. False rebuilds it when the pile loads.
  #eidOrder = true;

  // dirty means files changed since the last successful saveDirty.
  #dirty = nullDirtyFlags();

  // constructor stores the eid key order unless opts.eidOrder is false.
  constructor(opts?: { eidOrder?: boolean }) {
    if (opts !== undefined && opts.eidOrder === false) this.#eidOrder = false;
  }

  // apply stores each op. The body goes in a block. The other fields go in the columns.
  // An older time is NoChange. An equal time applies when its counter is greater.
  // A delete leaves a 0-length entry.
  async apply(ops: IOp[]): Promise<ApplyResult> {
    const stats: Status[] = [];
    const types = new Set<string>();
    const eids: EntityID[] = [];
    for (const op of ops) stats.push(this.#applyOne(op, types, eids));
    return { stats, types, eids };
  }

  // clear drops every head, dict, body, and tombstone.
  async clear(): Promise<Status> {
    this.eids = new BytesDict();
    this.typDict = new StrDict();
    this.tagDict = new StrDict();
    this.blocks = [];
    this.blockMap = new BlockMap();
    this.crds = new Column(clkBytes, unsetClk);
    this.upds = new Column(clkBytes, unsetClk);
    this.pids = new Column(4, noneIdx);
    this.typs = new Column(4, noneIdx);
    this.ctrs = new Column(4, 0);
    this.tags = new TagMap();
    // Every head is dirty. Old block files and eid chunks stay.
    this.#dirty = freshDirtyFlags();
    this.#eidSaved = 0;
    return Status.Success;
  }

  // save writes every head, dict, and body block into storage.
  async save(storage: IPileStorage): Promise<ValStat<void>> {
    // A hole or an unreferenced tail is DatabaseError. Check before writing.
    const hi = this.blockMap.blockHi();
    const n = hi === undefined ? 0 : hi + 1;
    if (this.blocks.length !== n) return err(Status.DatabaseError);
    const blocks: [number, Block][] = [];
    for (let i = 0; i < n; i++) {
      const block = this.blocks[i];
      if (block === undefined) return err(Status.DatabaseError);
      blocks.push([i, block]);
    }

    // eidNum is the entry count this write includes. A later add stays unsaved.
    const eidNum = this.eids.num;
    const cols = this.#takeCols(undefined);
    const tags = this.#takeTags(undefined);
    const leaves = this.#takeLeaves(undefined);
    const [, st] = await this.#saveFiles(
      storage,
      undefined,
      blocks,
      cols,
      tags,
      undefined,
    );
    if (st !== Status.Success) {
      this.#keepCols(cols);
      this.#keepTags(tags);
      this.#keepLeaves(leaves);
      return err(st);
    }
    this.#eidSaved = eidNum;
    return ok(undefined);
  }

  // saveDirty writes files changed since the last successful save. One transaction.
  async saveDirty(storage: IPileStorage): Promise<ValStat<void>> {
    const d = this.#dirty;
    const blocks: [number, Block][] = [];
    for (const i of d.blocks) {
      const block = this.blocks[i];
      if (block === undefined) return err(Status.DatabaseError);
      blocks.push([i, block]);
    }
    if (!anyDirty(d)) return ok(undefined);

    // The first save writes every head. A later load expects each file.
    // Applies during the write record a new set. A failed write merges d back.
    const base = this.#gen === 0;
    this.#dirty = nullDirtyFlags();

    // The counter commits in this same transaction as the files.
    // 0 means this pile has never been saved, so a wrap lands on 1.
    if (this.#gen === u32Max) this.#gen = 1;
    else this.#gen = this.#gen + 1;
    const gen = new Uint8Array(4);
    putU32(gen, 0, this.#gen);

    // eidNum is the entry count this write includes. Adds during the wait stay dirty.
    // cols is the chunk set this write includes. An edit during the wait stays dirty.
    const wroteEids = base || d.eids;
    const eidNum = this.eids.num;
    const cols = this.#takeCols(base ? undefined : d);
    const tags = this.#takeTags(base ? undefined : d);
    const leaves = this.#takeLeaves(base ? undefined : d);
    const leafIds = leaves !== undefined && !leaves.all
      ? leaves.ids
      : undefined;
    const [, st] = await this.#saveFiles(
      storage,
      base ? undefined : d,
      blocks,
      cols,
      tags,
      leafIds,
      gen,
    );
    if (st !== Status.Success) {
      if (base) this.#gen = 0;
      this.#markAllDirty(d);
      this.#keepCols(cols);
      this.#keepTags(tags);
      this.#keepLeaves(leaves);
      return err(st);
    }
    if (wroteEids) this.#eidSaved = eidNum;
    return ok(undefined);
  }

  // eidFrom is the first eid chunk this dirty save rewrites.
  #eidFrom(): number {
    if (this.#eidSaved <= 0) return 0;
    if (this.#eidSaved >= this.eids.num) return this.eids.chunkCount;
    return this.eids.chunkOf(this.#eidSaved) ?? 0;
  }

  // takeCols returns the dirty chunks this save writes and clears them.
  #takeCols(which: DirtyFlags | undefined): ColChunks {
    return {
      crds: which === undefined || which.crds
        ? this.crds.takeDirty()
        : undefined,
      upds: which === undefined || which.upds
        ? this.upds.takeDirty()
        : undefined,
      pids: which === undefined || which.pids
        ? this.pids.takeDirty()
        : undefined,
      typs: which === undefined || which.typs
        ? this.typs.takeDirty()
        : undefined,
      ctrs: which === undefined || which.ctrs
        ? this.ctrs.takeDirty()
        : undefined,
    };
  }

  // takeTags returns the dirty tag chunks this save writes and clears them.
  #takeTags(which: DirtyFlags | undefined): number[] | undefined {
    if (which !== undefined && !which.tags) return undefined;
    return this.tags.takeDirty();
  }

  // keepTags marks taken tag chunks dirty again. A failed save calls it.
  #keepTags(taken: number[] | undefined): void {
    if (taken !== undefined) this.tags.keepDirty(taken);
  }

  // takeLeaves clears dirty leaf ids. all means this save rewrites every group.
  #takeLeaves(which: DirtyFlags | undefined): LeafTake | undefined {
    if (!this.#eidOrder) return undefined;
    if (which !== undefined && !which.eids) return undefined;
    return { all: which === undefined, ids: this.eids.takeOrderDirty() };
  }

  // keepLeaves marks taken leaf ids dirty again. A failed save calls it.
  #keepLeaves(taken: LeafTake | undefined): void {
    if (taken !== undefined) this.eids.keepOrderDirty(taken.ids);
  }

  // keepCols marks taken chunks dirty again. A failed save calls it.
  #keepCols(taken: ColChunks): void {
    if (taken.crds !== undefined) this.crds.keepDirty(taken.crds);
    if (taken.upds !== undefined) this.upds.keepDirty(taken.upds);
    if (taken.pids !== undefined) this.pids.keepDirty(taken.pids);
    if (taken.typs !== undefined) this.typs.keepDirty(taken.typs);
    if (taken.ctrs !== undefined) this.ctrs.keepDirty(taken.ctrs);
  }

  // writeTags appends the tag chunks and the ent count.
  #writeTags(
    parts: ValStat<PileFile>[],
    chunks: readonly number[] | undefined,
  ): Status {
    const [files, fst] = tagFiles("tags", this.tags, chunks);
    if (fst !== Status.Success) return fst;
    for (const file of files) parts.push(ok(file));
    return Status.Success;
  }

  // writeCol appends name's chunks and its slot count.
  #writeCol(
    parts: ValStat<PileFile>[],
    name: string,
    col: Column,
    chunks: readonly number[] | undefined,
  ): Status {
    const [files, fst] = colFiles(name, col, chunks);
    if (fst !== Status.Success) return fst;
    for (const file of files) parts.push(ok(file));
    return Status.Success;
  }

  // saveFiles writes blocks, gen, and the heads d names. A missing d writes every chunk.
  async #saveFiles(
    storage: IPileStorage,
    d: DirtyFlags | undefined,
    blocks: readonly [number, Block][],
    cols: ColChunks,
    tags: number[] | undefined,
    leaves: readonly number[] | undefined,
    gen?: Uint8Array,
  ): Promise<ValStat<void>> {
    // typ means typDict. tag means tagDict. bodies means where each eid sits.
    const parts: ValStat<PileFile>[] = [];
    if (d === undefined || d.crds) {
      const st = this.#writeCol(
        parts,
        "crds",
        this.crds,
        d === undefined ? undefined : cols.crds ?? [],
      );
      if (st !== Status.Success) return err(st);
    }
    if (d === undefined || d.upds) {
      const st = this.#writeCol(
        parts,
        "upds",
        this.upds,
        d === undefined ? undefined : cols.upds ?? [],
      );
      if (st !== Status.Success) return err(st);
    }
    if (d === undefined || d.pids) {
      const st = this.#writeCol(
        parts,
        "pids",
        this.pids,
        d === undefined ? undefined : cols.pids ?? [],
      );
      if (st !== Status.Success) return err(st);
    }
    if (d === undefined || d.typs) {
      const st = this.#writeCol(
        parts,
        "typs",
        this.typs,
        d === undefined ? undefined : cols.typs ?? [],
      );
      if (st !== Status.Success) return err(st);
    }
    if (d === undefined || d.ctrs) {
      const st = this.#writeCol(
        parts,
        "ctrs",
        this.ctrs,
        d === undefined ? undefined : cols.ctrs ?? [],
      );
      if (st !== Status.Success) return err(st);
    }
    if (d === undefined || d.eids) {
      const from = d === undefined ? 0 : this.#eidFrom();
      const [eidParts, eidSt] = eidFiles(
        this.eids,
        from,
        this.#eidOrder,
        leaves,
      );
      if (eidSt !== Status.Success) return err(eidSt);
      for (const file of eidParts) parts.push(ok(file));
    }
    if (d === undefined || d.typ) {
      parts.push(pileFile(strdictPath("typ"), strDictCodec, this.typDict));
    }
    if (d === undefined || d.tag) {
      parts.push(pileFile(strdictPath("tag"), strDictCodec, this.tagDict));
    }
    if (d === undefined || d.tags) {
      const st = this.#writeTags(
        parts,
        d === undefined ? undefined : tags ?? [],
      );
      if (st !== Status.Success) return err(st);
    }
    if (d === undefined || d.map) {
      parts.push(
        pileFile(blockmapPath("bodies"), blockMapCodec, this.blockMap),
      );
    }
    for (const [i, block] of blocks) {
      parts.push(pileFile(blockFilePath(i), blockCodec, block));
    }

    // One write stores the encoded files and the counter.
    const files: PileFile[] = [];
    for (const [pair, st] of parts) {
      if (st !== Status.Success) return err(st);
      files.push(pair);
    }
    if (gen !== undefined) files.push([pileGen, gen]);
    return storage.writeMany(files);
  }

  // markAllDirty marks d dirty again. saveDirty calls it when a write fails.
  #markAllDirty(d: DirtyFlags): void {
    const cur = this.#dirty;
    if (d.crds) cur.crds = true;
    if (d.upds) cur.upds = true;
    if (d.pids) cur.pids = true;
    if (d.typs) cur.typs = true;
    if (d.ctrs) cur.ctrs = true;
    if (d.eids) cur.eids = true;
    if (d.typ) cur.typ = true;
    if (d.tag) cur.tag = true;
    if (d.tags) cur.tags = true;
    if (d.map) cur.map = true;
    for (const i of d.blocks) cur.blocks.add(i);
  }

  // load replaces this pile with the files in storage.
  async load(storage: IPileStorage): Promise<ValStat<void>> {
    const [snap, st] = await this.#readHeads(storage);
    if (st !== Status.Success) return err(st);
    const [heads, gen] = snap;

    // Read the body blocks the map names.
    const blocks: Block[] = [];
    const hi = heads.blockMap.blockHi();
    if (hi !== undefined) {
      const paths: string[] = [];
      for (let i = 0; i <= hi; i++) paths.push(blockPath(i));
      const got = await storage.readMany(paths);
      if (got.length !== paths.length) return err(Status.DatabaseError);
      for (let i = 0; i < got.length; i++) {
        const [block, dst] = decoded(got[i], blockCodec);
        if (dst !== Status.Success) return err(dst);
        blocks.push(block);
      }
    }

    // Install the loaded pile. It matches disk, so nothing is dirty.
    this.crds = heads.crds;
    this.upds = heads.upds;
    this.pids = heads.pids;
    this.typs = heads.typs;
    this.ctrs = heads.ctrs;
    this.eids = heads.eids;
    this.typDict = heads.typDict;
    this.tagDict = heads.tagDict;
    this.tags = heads.tags;
    this.blockMap = heads.blockMap;
    this.blocks = blocks;
    this.#gen = gen >>> 0;
    this.#eidSaved = this.eids.num;
    this.#dirty = nullDirtyFlags();
    return ok(undefined);
  }

  // readHeads reads the head files and the save counter. A missing head leaves this pile unchanged.
  async #readHeads(
    storage: IPileStorage,
  ): Promise<ValStat<[PileHeads, number]>> {
    // typ means typDict. tag means tagDict. The decodes below follow this order.
    const named = [
      colCountPath("crds"),
      colCountPath("upds"),
      colCountPath("pids"),
      colCountPath("typs"),
      colCountPath("ctrs"),
      ok(eidOrderPath),
      strdictPath("typ"),
      strdictPath("tag"),
      tagCountPath("tags"),
      blockmapPath("bodies"),
    ];
    const paths: string[] = [];
    for (const [path, st] of named) {
      if (st !== Status.Success) return err(st);
      paths.push(path);
    }
    const got = await storage.readMany([...paths, pileGen]);
    if (got.length !== paths.length + 1) return err(Status.DatabaseError);

    const [crdCnt, crdSt] = fileBytes(got[0]);
    if (crdSt !== Status.Success) return err(crdSt);
    const [updCnt, updSt] = fileBytes(got[1]);
    if (updSt !== Status.Success) return err(updSt);
    const [pidCnt, pidSt] = fileBytes(got[2]);
    if (pidSt !== Status.Success) return err(pidSt);
    const [typCnt, typColSt] = fileBytes(got[3]);
    if (typColSt !== Status.Success) return err(typColSt);
    const [ctrCnt, ctrSt] = fileBytes(got[4]);
    if (ctrSt !== Status.Success) return err(ctrSt);
    const [cols, colSt] = await loadCols(storage, [
      { name: "crds", width: clkBytes, blank: unsetClk, count: crdCnt },
      { name: "upds", width: clkBytes, blank: unsetClk, count: updCnt },
      { name: "pids", width: 4, blank: noneIdx, count: pidCnt },
      { name: "typs", width: 4, blank: noneIdx, count: typCnt },
      { name: "ctrs", width: 4, blank: 0, count: ctrCnt },
    ]);
    if (colSt !== Status.Success) return err(colSt);
    if (cols.length !== 5) return err(Status.DatabaseError);
    const crds = cols[0];
    const upds = cols[1];
    const pids = cols[2];
    const typs = cols[3];
    const ctrs = cols[4];
    if (
      crds === undefined || upds === undefined || pids === undefined ||
      typs === undefined || ctrs === undefined
    ) return err(Status.DatabaseError);
    const [orderRaw, orderSt] = fileBytes(got[5]);
    if (orderSt !== Status.Success) return err(orderSt);
    const [eids, eidSt] = await loadEids(storage, orderRaw, this.#eidOrder);
    if (eidSt !== Status.Success) return err(eidSt);
    const [typDict, dictSt] = decoded(got[6], strDictCodec);
    if (dictSt !== Status.Success) return err(dictSt);
    const [tagDict, tagDictSt] = decoded(got[7], strDictCodec);
    if (tagDictSt !== Status.Success) return err(tagDictSt);
    const [tagCnt, tagCntSt] = fileBytes(got[8]);
    if (tagCntSt !== Status.Success) return err(tagCntSt);
    const [tags, tagsSt] = await loadTags(storage, "tags", tagCnt);
    if (tagsSt !== Status.Success) return err(tagsSt);
    const [blockMap, mapSt] = decoded(got[9], blockMapCodec);
    if (mapSt !== Status.Success) return err(mapSt);

    const [gen, gst] = genOf(got[paths.length]);
    if (gst !== Status.Success) return err(gst);
    return ok([{
      crds,
      upds,
      pids,
      typs,
      ctrs,
      eids,
      typDict,
      tagDict,
      tags,
      blockMap,
    }, gen]);
  }

  // getEnt returns the live ent, or undefined when eid is missing or deleted.
  async getEnt(eid: EntityID): Promise<ValStat<Ent | undefined>> {
    const [row, st] = this.#row(eid);
    if (st !== Status.Success) return err(st);
    if (row === undefined || !("type" in row)) return ok(undefined);
    return ok(row);
  }

  // getRow returns the ent or tombstone, or undefined when eid has no head.
  async getRow(eid: EntityID): Promise<ValStat<EntRow | undefined>> {
    return this.#row(eid);
  }

  // getEntities lists live ents of a type, narrowed by pid, tag, or updatedAt.
  async getEntities(query: EntitiesQuery): Promise<ValStat<Ent[]>> {
    const [idxs, st] = this.idxs(query);
    if (st !== Status.Success) return err(st);
    if (idxs === undefined || idxs.length === 0) return ok([]);

    // Pass the type index so live skips the type decode.
    const tidx = this.typDict.idx(query.type);
    if (tidx === undefined) return err(Status.DatabaseError);
    return this.#live(idxs, tidx, query.type);
  }

  // countEntities returns how many live ents have this type.
  async countEntities({ type }: { type: string }): Promise<ValStat<number>> {
    const [idxs, st] = this.idxs({ type });
    if (st !== Status.Success) return err(st);
    return ok(idxs?.length ?? 0);
  }

  // checksum returns the frontier digest of every head, live or tombstone.
  async checksum(crypto: ICrypto): Promise<ValStat<Hash>> {
    // One buffer holds every encoded rev. starts[r] is where rev r begins.
    const n = this.eids.num;
    let buf = new Uint8Array(64);
    let len = 0;
    const starts = new Uint32Array(n);
    let rows = 0;

    // A bare pid is interned and has no head, so it is not a row.
    for (let i = 0; i < n; i++) {
      const ms = this.upds.getNum(i);
      if (ms === undefined || ms === unsetClk) continue;
      const raw = this.eids.get(i);
      const ctr = this.ctrs.numAt(i);

      // A placed head with a broken eid or column is corrupt.
      if (
        raw === undefined || !wholeEid(raw) || ms === undefined ||
        ctr === undefined
      ) {
        return err(Status.DatabaseError);
      }

      // Grow so this rev fits. Three varints are at most 24 bytes.
      const need = raw.length + 24;
      if (len + need > buf.length) {
        let cap = buf.length;
        while (cap < len + need) cap *= 2;
        const next = new Uint8Array(cap);
        next.set(buf.subarray(0, len));
        buf = next;
      }

      // Write length.
      starts[rows] = len;
      const [pre, preSt] = encodeVarIntInBuf(buf, len, raw.length);
      if (preSt !== Status.Success) return err(preSt);
      if (pre === undefined) return err(Status.DatabaseError);
      len += pre.length;

      // Write EID bytes.
      buf.set(raw, len);
      len += raw.length;

      // Write updated time.
      const [time, timeSt] = encodeVarIntInBuf(buf, len, ms);
      if (timeSt !== Status.Success) return err(timeSt);
      if (time === undefined) return err(Status.DatabaseError);
      len += time.length;

      // Write counter.
      const [ctrB, ctrSt] = encodeVarIntInBuf(buf, len, ctr);
      if (ctrSt !== Status.Success) return err(ctrSt);
      if (ctrB === undefined) return err(Status.DatabaseError);
      len += ctrB.length;

      rows++;
    }

    // Each view is one rev in the finished buffer.
    const recs: Uint8Array[] = new Array(rows);
    for (let r = 0; r < rows; r++) {
      const a = starts[r];
      if (a === undefined) return err(Status.DatabaseError);
      const b = r + 1 < rows ? starts[r + 1] : len;
      if (b === undefined) return err(Status.DatabaseError);
      recs[r] = buf.subarray(a, b);
    }

    // Sort those revs, concatenate them, and blake3 the result.
    return ok(await checksumSet(recs, crypto));
  }

  // idxs returns the ent indexes query selects. It does not read bodies.
  idxs(query: EntitiesQuery): ValStat<number[]> {
    // Reject a spec that cannot match before touching the columns.
    if ("tag" in query) {
      const [may, st] = tagMay(query.tag);
      if (st !== Status.Success) return err(st);
      if (!may) return ok([]);
    } else if ("updatedAt" in query) {
      const [, st] = dateMay(query.updatedAt);
      if (st !== Status.Success) return err(st);
    }

    // An unknown type has no live ents. A tombstone has no type slot.
    const tidx = this.typDict.idx(query.type);
    if (tidx === undefined) return ok([]);

    // Pick the index that narrows the type.
    if ("pid" in query) return this.#pidIdx(tidx, query.pid);
    if ("tag" in query) return this.#tagIdx(tidx, query.tag);
    if ("updatedAt" in query) return this.#timeIdx(tidx, query.updatedAt);
    return ok(this.typs.scan(idx4(tidx)));
  }

  // pidIdx returns ents of type tidx whose parent is pid.
  #pidIdx(tidx: number, pid: EntityID): ValStat<number[]> {
    const pidx = this.eids.idx(pid);
    if (pidx === undefined) return ok([]);
    const hits = this.pids.scan(idx4(pidx));
    const idxs: number[] = [];
    for (const e of hits) {
      const typ = this.typs.numAt(e);
      if (typ === undefined) return err(Status.DatabaseError);
      if (typ === tidx) idxs.push(e);
    }
    return ok(idxs);
  }

  // tagIdx returns ents of type tidx carrying a tag that satisfies spec.
  #tagIdx(tidx: number, spec: TagSpec): ValStat<number[]> {
    const seen = new Set<number>();
    const idxs: number[] = [];
    for (const code of this.#tagCodes(spec)) {
      const ents = this.tags.getEnts(code);
      if (ents === undefined) continue;
      for (const e of ents) {
        const typ = this.typs.numAt(e);
        if (typ === undefined) return err(Status.DatabaseError);
        if (typ !== tidx || seen.has(e)) continue;
        seen.add(e);
        idxs.push(e);
      }
    }
    return ok(idxs);
  }

  // tagCodes returns the tag dict indexes spec selects, in dict order.
  #tagCodes(spec: TagSpec): number[] {
    if (typeof spec === "string") {
      const code = this.tagDict.idx(spec);
      return code === undefined ? [] : [code];
    }
    const codes: number[] = [];
    let i = 0;
    for (const tag of this.tagDict) {
      if (tagIn(tag, spec)) codes.push(i);
      i++;
    }
    return codes;
  }

  // timeIdx returns ents of type tidx whose updated time satisfies spec.
  #timeIdx(tidx: number, spec: DateSpec): ValStat<number[]> {
    // Hoist the time test. The walk below uses it for every type hit.
    let exact: number | undefined;
    let start = 0;
    let end = 0;
    let exStart = false;
    let exEnd = false;
    if (spec instanceof Date) exact = spec.getTime();
    else {
      start = spec.range.start.getTime();
      end = spec.range.end.getTime();
      exStart = spec.range.excludeStart === true;
      exEnd = spec.range.excludeEnd === true;
    }

    const n = this.typs.num;
    const typW = words4(this.typs.bytes(), n);
    const updN = this.upds.num;
    const updW = words4(this.upds.bytes(), updN * 2);
    const needle = word4(idx4(tidx));
    const idxs: number[] = [];

    // Walk type and updated time together. Keep an index when both match.
    if (typW !== undefined && updW !== undefined) {
      for (let i = 0; i < n; i++) {
        if (typW[i] !== needle) continue;
        if (i >= updN) return err(Status.DatabaseError);
        const ms = updW[i * 2 + 1] * 4294967296 + updW[i * 2];
        if (msHit(ms, exact, start, end, exStart, exEnd)) idxs.push(i);
      }
      return ok(idxs);
    }

    // Unaligned columns. Same test, one slot at a time.
    for (const e of this.typs.scan(idx4(tidx))) {
      const ms = this.upds.getNum(e);
      if (ms === undefined) return err(Status.DatabaseError);
      if (msHit(ms, exact, start, end, exStart, exEnd)) idxs.push(e);
    }
    return ok(idxs);
  }

  // live reads each index as a live ent. A missing head is DatabaseError.
  #live(idxs: number[], tidx: number, type: string): ValStat<Ent[]> {
    const out: Ent[] = [];
    for (const e of idxs) {
      const raw = this.eids.get(e);
      if (raw === undefined || !wholeEid(raw)) return err(Status.DatabaseError);
      const [row, st] = this.#at(e, raw, tidx, type);
      if (st !== Status.Success) return err(st);
      if (row === undefined || !("type" in row)) {
        return err(Status.DatabaseError);
      }
      out.push(row);
    }
    return ok(out);
  }

  // row reads the ent or tombstone stored for eid.
  #row(eid: EntityID): ValStat<EntRow | undefined> {
    // Resolve the eid. An unknown eid has no row.
    const eidx = this.eids.idx(eid);
    if (eidx === undefined) return ok(undefined);
    return this.#at(eidx, eid);
  }

  // at reads the ent or tombstone at eidx. eid is that row's entity id.
  #at(
    eidx: number,
    eid: EntityID,
    tidx?: number,
    typeName?: string,
  ): ValStat<EntRow | undefined> {
    // unsetClk means the index was reserved for a pid and has no row yet.
    const updated = this.upds.getNum(eidx);
    if (updated === undefined || updated === unsetClk) return ok(undefined);

    // A stored head has a body slot. A missing one is corrupt.
    const coords = this.blockMap.get(eidx);
    if (coords === undefined) return err(Status.DatabaseError);
    const [blockIdx, entryIdx] = coords;
    const block = this.blocks[blockIdx];
    if (block === undefined) return err(Status.DatabaseError);
    const blen = block.len(entryIdx);
    if (blen === undefined) return err(Status.DatabaseError);

    // Read the head. Updated at is written last, so a placed body has it.
    const ctr = this.ctrs.numAt(eidx);
    const typIdx = this.typs.numAt(eidx);
    if (updated === undefined || ctr === undefined || typIdx === undefined) {
      return err(Status.DatabaseError);
    }

    // A delete clears the type. A list passes tidx and skips the decode.
    if (tidx === undefined && typIdx === noneIdx) {
      if (blen !== 0) return err(Status.DatabaseError);
      return ok({ eid, updatedAt: new Date(updated), ctr });
    }
    if (tidx !== undefined && typIdx !== tidx) return err(Status.DatabaseError);

    // Read the type and created time.
    const type = typeName ?? this.typDict.get(typIdx);
    const created = this.crds.getNum(eidx);
    if (type === undefined || created === undefined) {
      return err(Status.DatabaseError);
    }

    // Read the parent eid. noneIdx means the parent is absent.
    const pidx = this.pids.numAt(eidx);
    if (pidx === undefined) return err(Status.DatabaseError);
    let pid: EntityID | undefined;
    if (pidx !== noneIdx) {
      const raw = this.eids.get(pidx);
      if (raw === undefined || !wholeEid(raw)) {
        return err(Status.DatabaseError);
      }
      pid = raw;
    }

    // Read tag names. No codes means no tags.
    const codes = this.tags.getTags(eidx);
    let tags: string[] | undefined;
    if (codes !== undefined && codes.length > 0) {
      const names: string[] = [];
      for (const code of codes) {
        const name = this.tagDict.get(code);
        if (name === undefined) return err(Status.DatabaseError);
        names.push(name);
      }
      tags = names;
    }

    // A non-empty body aliases the entry. An empty body is a new 0-length array.
    const stored = block.get(entryIdx);
    if (stored === undefined) return err(Status.DatabaseError);
    const [row, rst] = new Decoder(stored).readStruct(entRowCodec);
    if (rst !== Status.Success || row === undefined) {
      return err(Status.DatabaseError);
    }
    const body = row.body ?? new Uint8Array(0);
    const ent: Ent = {
      eid,
      type,
      createdAt: new Date(created),
      updatedAt: new Date(updated),
      ctr,
      body,
    };
    if (pid !== undefined) ent.pid = pid;
    if (tags !== undefined) ent.tags = tags;
    return ok(ent);
  }

  // applyOne stores op and records a changed type and the eid when it applies.
  #applyOne(op: IOp, types: Set<string>, applied: EntityID[]): Status {
    // Read the created time from the eid.
    const [created, stEid] = eidCreated(op.eid);
    if (stEid !== Status.Success) return stEid;
    if (intInvalid(created, 0)) return Status.InvalidParam;

    // Compute updated at using offset from created at.
    if (intInvalid(op.off, 0)) return Status.InvalidParam;
    const updated = created + op.off;
    if (intInvalid(updated)) return Status.InvalidParam;

    // Check counter validity.
    if (intInvalid(op.ctr, 0, u32Max)) return Status.InvalidParam;

    // Dictionary-code and store EID.
    const eidHit = this.eids.idx(op.eid);
    const [eidx, eidSt] = this.eids.add(op.eid);
    if (eidSt !== Status.Success) return eidSt;
    if (eidHit === undefined) this.#dirty.eids = true;

    // Past the ent cap, the row is not stored.
    if (eidx >= tagMapEntMaxNum) return Status.VarLimitExceeded;

    // Reject an op that is not newer than the stored upd.
    // An equal time loses unless its counter is greater.
    // unsetClk means the slot was reserved, so it is not a stored time.
    const prevUpd = this.upds.getNum(eidx);
    if (prevUpd !== undefined && prevUpd !== unsetClk && updated < prevUpd) {
      return Status.NoChange;
    }
    if (prevUpd !== undefined && prevUpd !== unsetClk && updated === prevUpd) {
      const prevCtr = this.ctrs.numAt(eidx);
      if (prevCtr !== undefined && op.ctr <= prevCtr) return Status.NoChange;
    }

    // Record prev typ (if any), before we update it.
    // We'll use this at the end to signal which types need UI updates.
    const prevTypIdx = this.typs.numAt(eidx);
    const prevTyp = this.typDict.get(prevTypIdx);

    // Handle mutation.
    if (isMutateOp(op)) {
      if (!(op.body instanceof Uint8Array)) return Status.InvalidParam;
      if (typeof op.type !== "string") return Status.InvalidParam;
      if (op.pid !== undefined && !(op.pid instanceof Uint8Array)) {
        return Status.InvalidParam;
      }

      // Dictionary-code the tags before the entry, so the entry stores those names.
      const [tagged, tagCodeSt] = this.tags.internTags(
        op.tags,
        this.tagDict,
      );
      if (tagCodeSt !== Status.Success) return tagCodeSt;
      if (tagged === undefined) return Status.InvalidMessage;
      const [tagCodes, tagGrew] = tagged;
      if (tagGrew) this.#dirty.tag = true;
      const names: string[] = [];
      for (const code of tagCodes) {
        const name = this.tagDict.get(code);
        if (name === undefined) return Status.DatabaseError;
        names.push(name);
      }

      // Store the ent. The body bytes sit after the head fields.
      const [packed, pst] = encodeEntRow({
        eid: op.eid,
        crd: created,
        upd: updated,
        ctr: op.ctr,
        typ: op.type,
        pid: op.pid,
        tags: names.length > 0 ? names : undefined,
        body: op.body.byteLength > 0 ? op.body : undefined,
      });
      if (pst !== Status.Success) return pst;
      const bst = this.#storeBody(eidx, packed);
      if (bst !== Status.Success) return bst;

      // Dictionary-code and store type.
      const typHit = this.typDict.idx(op.type);
      const [tidx, typAdd] = this.typDict.add(op.type);
      if (typAdd !== Status.Success) return typAdd;
      if (typHit === undefined) this.#dirty.typ = true;
      const [, typSt] = this.typs.setNum(eidx, tidx);
      if (typSt !== Status.Success) return typSt;

      // Store the tag codes.
      const [, tagSt] = this.tags.setTags(eidx, tagCodes);
      if (tagSt !== Status.Success) return tagSt;
    } else {
      // Clear the live body, type, and tags. The type slot stays absent.
      const bst = this.#storeBody(eidx, undefined);
      if (bst !== Status.Success) return bst;
      const [, typSt] = this.typs.setNum(eidx, noneIdx);
      if (typSt !== Status.Success) return typSt;
      const [, tagSt] = this.tags.setTags(eidx, []);
      if (tagSt !== Status.Success) return tagSt;
    }

    // Dictionary-code and store PID. A delete or a mutate with no pid clears it.
    if (isMutateOp(op) && op.pid !== undefined) {
      const pidHit = this.eids.idx(op.pid);
      const [pidx, pidAdd] = this.eids.add(op.pid);
      if (pidAdd !== Status.Success) return pidAdd;
      if (pidHit === undefined) this.#dirty.eids = true;
      const [, pidSt] = this.pids.setNum(eidx, pidx);
      if (pidSt !== Status.Success) return pidSt;

      // A pid seen for the first time takes the next block entry, still unset.
      if (this.blockMap.get(pidx) === undefined) {
        const reserveSt = this.#reserve(pidx);
        if (reserveSt !== Status.Success) return reserveSt;
      }
    } else {
      const [, pidSt] = this.pids.setNum(eidx, noneIdx);
      if (pidSt !== Status.Success) return pidSt;
    }

    // Finally, record timestamps and return.
    // NOTE: it is critical that updated at is the final update.
    // That way if there's a failure during this function, we can reapply.
    // If you update the updated at too soon, it will block reapplication.

    // Store created at.
    const [, crdSt] = this.crds.setNum(eidx, created);
    if (crdSt !== Status.Success) return crdSt;

    // Store counter.
    const [, ctrSt] = this.ctrs.setNum(eidx, op.ctr);
    if (ctrSt !== Status.Success) return ctrSt;

    // Store updated at.
    const [, updSt] = this.upds.setNum(eidx, updated);
    if (updSt !== Status.Success) return updSt;

    // Heads that changed are dirty. saveDirty writes those chunks.
    this.#markCols();

    // Return (with signals on data updates).
    if (prevTyp !== undefined) types.add(prevTyp);
    if (isMutateOp(op)) types.add(op.type);
    applied.push(op.eid);
    return Status.Success;
  }

  // reserve gives eidx an empty body and unset heads. A later row fills them.
  #reserve(eidx: number): Status {
    // Append an empty body so eidx owns the next entry.
    const bst = this.#storeBody(eidx, undefined);
    if (bst !== Status.Success) return bst;

    // Grow each head through eidx. A new slot keeps that column's blank.
    const n = eidx + 1;
    for (const col of [this.crds, this.upds, this.pids, this.typs, this.ctrs]) {
      const st = col.cover(n);
      if (st !== Status.Success) return st;
    }
    const [, tagSt] = this.tags.setTags(eidx, []);
    if (tagSt !== Status.Success) return tagSt;

    // Heads that grew are dirty. saveDirty writes those chunks.
    this.#markCols();
    return Status.Success;
  }

  // markCols marks each head that has a dirty chunk.
  #markCols(): void {
    if (this.crds.hasDirty()) this.#dirty.crds = true;
    if (this.upds.hasDirty()) this.#dirty.upds = true;
    if (this.pids.hasDirty()) this.#dirty.pids = true;
    if (this.typs.hasDirty()) this.#dirty.typs = true;
    if (this.ctrs.hasDirty()) this.#dirty.ctrs = true;
    if (this.tags.hasDirty()) this.#dirty.tags = true;
  }

  // storeBody copies a block entry into the ent's slot. No bytes clears it.
  #storeBody(eidx: number, body: Uint8Array | undefined): Status {
    // Copy a non-empty entry. A 0-length entry stores nothing.
    const stored = body === undefined || body.byteLength === 0
      ? undefined
      : new Uint8Array(body);

    // An ent that already has a body stays in that slot.
    const coords = this.blockMap.get(eidx);
    if (coords !== undefined) {
      const block = this.blocks[coords[0]];
      if (block === undefined) return Status.DatabaseError;
      const [, modSt] = block.modify(coords[1], stored);
      if (modSt !== Status.Success) return modSt;
      this.#dirty.blocks.add(coords[0]);
      return Status.Success;
    }

    // Open a block, then append. A full tail starts the next block.
    const block = this.#tail();
    const [entry, appSt] = block.append(stored);
    if (appSt !== Status.Success) return appSt;
    const bi = this.blocks.length - 1;
    const [, placeSt] = this.blockMap.place(eidx, bi, entry);
    if (placeSt !== Status.Success) return placeSt;
    this.#dirty.blocks.add(bi);
    this.#dirty.map = true;
    return Status.Success;
  }

  // tail returns the block that still accepts an entry.
  #tail(): Block {
    const last = this.blocks[this.blocks.length - 1];
    if (last !== undefined && !last.full() && last.num < last.maxEntries) {
      return last;
    }
    const block = new Block();
    this.blocks.push(block);
    return block;
  }
}
