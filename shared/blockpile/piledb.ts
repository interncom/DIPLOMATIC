// PileDB stores ent heads, the dicts those columns index, and the body blocks.

import { decodeVarInt } from "../codec.ts";
import { eidCreated } from "../codecs/eid.ts";
import { clkBytes, Status } from "../consts.ts";
import { EntityID, IOp, isMutateOp } from "../types.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { Block } from "./block.ts";
import { BlockMap } from "./blockmap.ts";
import { BytesDict } from "./bytesdict.ts";
import { Column } from "./column.ts";
import { tagMapEntMaxNum } from "./consts.ts";
import { StrDict } from "./strdict.ts";
import { TagMap } from "./tagmap.ts";

// u32Max is the largest value a four-byte column holds.
const u32Max = 0xffffffff;

// noneIdx means a pid or typ slot is absent.
export const noneIdx = u32Max;

function intInvalid(x: number, min?: number, max?: number): boolean {
  if (!Number.isSafeInteger(x)) return true;
  if (min !== undefined && x < min) return true;
  if (max !== undefined && x > max) return true;
  return false;
}

// wholeEid means bytes are one eid and nothing follows it.
function wholeEid(bytes: Uint8Array): bytes is EntityID {
  const [lenAt, lenSt] = decodeVarInt(bytes, 0);
  if (lenSt !== Status.Success) return false;
  const len = typeof lenAt.value === "bigint"
    ? Number(lenAt.value)
    : lenAt.value;
  if (!Number.isSafeInteger(len) || len < 0) return false;
  const timeAt = lenAt.bytesRead + len;
  if (!Number.isSafeInteger(timeAt) || timeAt > bytes.length) return false;
  const [msAt, msSt] = decodeVarInt(bytes, timeAt);
  if (msSt !== Status.Success) return false;
  return timeAt + msAt.bytesRead === bytes.length;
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

// PileDB keeps one slot per eid index.
// Slot i of each column belongs to eids index i.
// A pid is an index into eids. A typ is an index into typDict.
// A tag code is an index into tagDict.
// blockMap places each eid index that has a body. A pid seen first has no body yet.
export class PileDB {
  // PileDB is a columnar store.
  // We store the attributes from an ent's head in separate columns.

  // Dictionaries for numerically coding strings, etc...
  // eids holds the raw entity ids. Index i is the eid index.
  readonly eids = new BytesDict();
  // typDict means the type strings typs stores as indexes.
  readonly typDict = new StrDict();
  // tagDict means the tag strings tags stores as codes.
  readonly tagDict = new StrDict();

  // blocks holds the ent body data chunked together into blocks, in block-index order.
  readonly blocks: Block[] = [];
  // blockMap locates where each eid index sits in blocks.
  readonly blockMap = new BlockMap();

  // Head columns.
  // crds holds each ent's created time, eight bytes, milliseconds. A new slot is 0.
  readonly crds = new Column(clkBytes);
  // upds holds each ent's updated time, eight bytes, milliseconds. A new slot is 0.
  readonly upds = new Column(clkBytes);
  // pids holds each ent's parent (if any), as an index into eids. A new slot is absent.
  readonly pids = new Column(4, noneIdx);
  // typs holds each ent's type, as an index into typDict. A new slot is absent.
  readonly typs = new Column(4, noneIdx);
  // ctrs holds each ent's message counter, four bytes. A new slot is 0.
  readonly ctrs = new Column(4);
  // tags holds each ent's tag codes. A code is an index into tagDict.
  readonly tags = new TagMap();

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

  // row reads the ent or tombstone stored for eid.
  #row(eid: EntityID): ValStat<EntRow | undefined> {
    // Resolve the eid. An unknown eid has no row.
    const eidx = this.eids.idx(eid);
    if (eidx === undefined) return ok(undefined);

    // A body slot means a head was stored. A bare pid has none.
    const coords = this.blockMap.get(eidx);
    if (coords === undefined) return ok(undefined);
    const [blockIdx, entryIdx] = coords;
    const block = this.blocks[blockIdx];
    if (block === undefined) return err(Status.DatabaseError);
    const blen = block.len(entryIdx);
    if (blen === undefined) return err(Status.DatabaseError);

    // Read the head. Updated at is written last, so a placed body has it.
    const updated = this.upds.getNum(eidx);
    const ctr = this.ctrs.getNum(eidx);
    const typIdx = this.typs.getNum(eidx);
    if (updated === undefined || ctr === undefined || typIdx === undefined) {
      return err(Status.DatabaseError);
    }

    // A delete keeps the slot and clears the type.
    if (typIdx === noneIdx) {
      if (blen !== 0) return err(Status.DatabaseError);
      return ok({ eid, updatedAt: new Date(updated), ctr });
    }

    // Read the type and created time.
    const type = this.typDict.get(typIdx);
    const created = this.crds.getNum(eidx);
    if (type === undefined || created === undefined) {
      return err(Status.DatabaseError);
    }

    // Read the parent eid. noneIdx means the parent is absent.
    const pidx = this.pids.getNum(eidx);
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

    // A stored body aliases the block. An empty body is a new 0-length array.
    const stored = block.get(entryIdx);
    if (stored === undefined && blen !== 0) return err(Status.DatabaseError);
    const body = stored ?? new Uint8Array(0);
    return ok({
      eid,
      ...(pid !== undefined ? { pid } : {}),
      ...(tags !== undefined ? { tags } : {}),
      type,
      createdAt: new Date(created),
      updatedAt: new Date(updated),
      ctr,
      body,
    });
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
    const [eidx, eidSt] = this.eids.add(op.eid);
    if (eidSt !== Status.Success) return eidSt;

    // Past the ent cap, the row is not stored.
    if (eidx >= tagMapEntMaxNum) return Status.VarLimitExceeded;

    // Reject an op that is not newer than the stored upd.
    // An equal time loses unless its counter is greater.
    const prevUpd = this.upds.getNum(eidx);
    if (prevUpd !== undefined && updated < prevUpd) return Status.NoChange;
    if (prevUpd !== undefined && updated === prevUpd) {
      const prevCtr = this.ctrs.getNum(eidx);
      if (prevCtr !== undefined && op.ctr <= prevCtr) return Status.NoChange;
    }

    // Record prev typ (if any), before we update it.
    // We'll use this at the end to signal which types need UI updates.
    const prevTypIdx = this.typs.getNum(eidx);
    const prevTyp = this.typDict.get(prevTypIdx);

    // Handle mutation.
    if (isMutateOp(op)) {
      if (!(op.body instanceof Uint8Array)) return Status.InvalidParam;
      if (typeof op.type !== "string") return Status.InvalidParam;
      if (op.pid !== undefined && !(op.pid instanceof Uint8Array)) {
        return Status.InvalidParam;
      }

      // Store body.
      const bst = this.#storeBody(eidx, op.body);
      if (bst !== Status.Success) return bst;

      // Dictionary-code and store type.
      const [tidx, typAdd] = this.typDict.add(op.type);
      if (typAdd !== Status.Success) return typAdd;
      const [, typSt] = this.typs.setNum(eidx, tidx);
      if (typSt !== Status.Success) return typSt;

      // Dictionary-code and store tags.
      const [tagCodes, tagCodeSt] = this.tags.internTags(op.tags, this.tagDict);
      if (tagCodeSt !== Status.Success) return tagCodeSt;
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
      const [pidx, pidAdd] = this.eids.add(op.pid);
      if (pidAdd !== Status.Success) return pidAdd;
      const [, pidSt] = this.pids.setNum(eidx, pidx);
      if (pidSt !== Status.Success) return pidSt;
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

    // Return (with signals on data updates).
    if (prevTyp !== undefined) types.add(prevTyp);
    if (isMutateOp(op)) types.add(op.type);
    applied.push(op.eid);
    return Status.Success;
  }

  // storeBody copies a non-empty body into the ent's block.
  #storeBody(eidx: number, body: Uint8Array | undefined): Status {
    // Copy a non-empty body. A 0-length entry stores nothing.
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
      return Status.Success;
    }

    // Open a block, then append. A full tail starts the next block.
    const block = this.#tail();
    const [entry, appSt] = block.append(stored);
    if (appSt !== Status.Success) return appSt;
    const bi = this.blocks.length - 1;
    const [, placeSt] = this.blockMap.place(eidx, bi, entry);
    if (placeSt !== Status.Success) return placeSt;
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
