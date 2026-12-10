// EntDB, short for "Entity Database", is an object database.
// It's built on top of DIPLOMATIC messages.
// Each message (msg) in DIPLOMATIC has an eid.
// That eid uniquely identifies an application object (an "ent").
// A new message updates the value of the corresponding ent.
// EntDB indexes these ents so they can be queried and used efficiently.

// EntDB adds concepts on top of the raw DIPLOMATIC protocol:
// 1. "type" - Mandatory. Groups ents by their application-defined type.
//    Taken from the msg head `typ` (empty = untyped / single-type).
// 2. "pid" (parent ID) - Optional. Encodes a hierarchy amongst ents.
// 3. "tags" - Optional string[]; multi-value reverse index (multiEntry).
//    Like pid reverse lookup, but N:M. Opaque strings; clients define semantics
//    (e.g. impl:<btob64(eid)>). Query: exact string, { range }, or { prefix }.
// The msg body is pid (var-bytes), a tag count, var-strings, then raw bytes.
//
// Deletes leave permanent tombstones ({ eid, updatedAt, ctr }). Without them,
// out-of-order / newest-first apply of older mutates would resurrect ents.
// Tombstones are never pruned: partition healing can deliver old msgs anytime.

import { Decoder } from "../shared/codec.ts";
import { eidCodec } from "../shared/codecs/eid.ts";
import { Status } from "../shared/consts";
import { err, ok, ValStat } from "../shared/valstat";
import {
  DateSpec,
  EntitiesQuery,
  IDateRange,
  IEntDB,
  IEntity,
  IEntRev,
  IEntRow,
  IMessageHead,
  IOp,
  isMutateOp,
  ITagRange,
  ITombstone,
  TagSpec,
} from "../shared/types";

export { entStateManager } from "./manager.ts";

/** Live ent (has `type`). */
export function isLiveEnt<T>(row: IEntRow<T>): row is IEntity<T> {
  return "type" in row;
}

/** Tombstone frontier (no `type`). */
export function isTombstone(row: IEntRow): row is ITombstone {
  return !isLiveEnt(row);
}

/** Whether t falls in r (inclusive by default). Does not check start > end. */
export function dateInRange(t: Date, r: IDateRange): boolean {
  const ge = r.excludeStart ? t > r.start : t >= r.start;
  const le = r.excludeEnd ? t < r.end : t <= r.end;
  return ge && le;
}

/**
 * Whether a date spec can match. InvalidParam if range start > end.
 */
export function dateSpecMayMatch(spec: DateSpec): ValStat<boolean> {
  if (spec instanceof Date) {
    return ok(true);
  }
  if (spec.range.start > spec.range.end) {
    return err(Status.InvalidParam);
  }
  return ok(true);
}

/** Whether t satisfies an exact / range spec. */
export function dateMatches(t: Date, spec: DateSpec): boolean {
  if (spec instanceof Date) {
    return t.getTime() === spec.getTime();
  }
  return dateInRange(t, spec.range);
}

/** Whether tag falls in r (inclusive by default). Does not check start > end. */
export function tagInRange(tag: string, r: ITagRange): boolean {
  const ge = r.excludeStart ? tag > r.start : tag >= r.start;
  const le = r.excludeEnd ? tag < r.end : tag <= r.end;
  return ge && le;
}

/**
 * Whether a tag spec can match. InvalidParam if range start > end.
 * False (Success) for empty exact string or empty prefix.
 */
export function tagSpecMayMatch(spec: TagSpec): ValStat<boolean> {
  if (typeof spec === "string") {
    return ok(spec.length > 0);
  }
  if ("range" in spec) {
    if (spec.range.start > spec.range.end) {
      return err(Status.InvalidParam);
    }
    return ok(true);
  }
  return ok(spec.prefix.length > 0);
}

/** Whether tag satisfies an exact / range / prefix spec. */
export function tagMatches(tag: string, spec: TagSpec): boolean {
  if (typeof spec === "string") {
    return tag === spec;
  }
  if ("range" in spec) {
    return tagInRange(tag, spec.range);
  }
  if (spec.prefix.length === 0) {
    return false;
  }
  return tag.startsWith(spec.prefix);
}

/**
 * Normalize tags for storage/index: drop non-strings and empty strings, dedupe
 * (first occurrence wins). Returns undefined when there are no tags left.
 */
export function normalizeTags(
  tags: unknown,
): string[] | undefined {
  if (!Array.isArray(tags) || tags.length === 0) {
    return undefined;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of tags) {
    if (typeof t !== "string" || t.length === 0) {
      continue;
    }
    if (seen.has(t)) {
      continue;
    }
    seen.add(t);
    out.push(t);
  }
  return out.length > 0 ? out : undefined;
}

/** Prior rev from a live ent or tombstone. */
export function revFromEntity(ent: IEntRow): IEntRev {
  return { eid: ent.eid, ctr: ent.ctr, updatedAt: ent.updatedAt };
}

/** Prior rev from a msg head returned by insert/update/delete. */
export function revFromHead(head: IMessageHead): ValStat<IEntRev> {
  const dec = new Decoder(head.eid);
  const [parsed, st] = dec.readStruct(eidCodec);
  if (st !== Status.Success) {
    return err(st);
  }
  return ok({
    eid: head.eid,
    ctr: head.ctr,
    updatedAt: new Date(parsed.ts.getTime() + head.off),
  });
}

export function applyOp(
  curr: IEntRow | undefined,
  op: IOp,
): ValStat<IEntRow | undefined> {
  // Parse op EID.
  const decOpEid = new Decoder(op.eid);
  const [opEID, statOpEID] = decOpEid.readStruct(eidCodec);
  if (statOpEID !== Status.Success) {
    return err(statOpEID);
  }

  // Handle obsolete op (op outdated by curr, including tombstones).
  // TODO: use order to tiebreak the comparison (unit test).
  const opUpdatedAt = new Date(opEID.ts.getTime() + op.off);
  if (curr !== undefined && opUpdatedAt <= curr.updatedAt) {
    return err(Status.NoChange);
  }

  // Now, either curr doesn't exist or op is newer than curr, so op wins.
  if (isMutateOp(op)) {
    const tags = normalizeTags(op.tags);
    return ok({
      eid: op.eid,
      pid: op.pid,
      ...(tags !== undefined ? { tags } : {}),
      type: op.type,
      createdAt: opEID.ts,
      updatedAt: opUpdatedAt,
      ctr: op.ctr,
      body: op.body,
    });
  }
  // Deletion: permanent tombstone (never prune — out-of-order mutates).
  return ok({
    eid: op.eid,
    updatedAt: opUpdatedAt,
    ctr: op.ctr,
  });
}

/** Types to notify when curr → next after a successful apply. */
export function typesChanged(
  curr: IEntRow | undefined,
  next: IEntRow,
): string[] {
  const types = new Set<string>();
  if (curr !== undefined && isLiveEnt(curr)) types.add(curr.type);
  if (isLiveEnt(next)) types.add(next.type);
  return [...types];
}

export const nullEntDB: IEntDB = {
  getEnt: async () => err(Status.NotImplemented),
  getRow: async () => err(Status.NotImplemented),
  getEntities: async (_query: EntitiesQuery) => err(Status.NotImplemented),
  countEntities: async () => err(Status.NotImplemented),
  checksum: async () => err(Status.NotImplemented),
  apply: async (ops: IOp[]) => ({
    stats: ops.map(() => Status.NotImplemented),
    types: new Set(),
    eids: [],
  }),
  clear: async () => Status.NotImplemented,
};
