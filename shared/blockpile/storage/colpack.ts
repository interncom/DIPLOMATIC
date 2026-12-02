// One file holds every page of a column. The page index sits at the end.

import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { putU32, readU32 } from "../bytes.ts";
import { tagMapEntMaxNum } from "../consts.ts";

// colPackMagic marks the trailer of a packed column file.
export const colPackMagic = 0x706c6f63;

// colNameWidth is the digits in a chunk filename, as in crds00000001.col.
const colNameWidth = 8;

// ColIndex is the packed offset and byte length of each stored page.
export type ColIndex = {
  offs: number[];
  lens: number[];
};

// ColPut is one page to store at its chunk index.
export type ColPut = { i: number; bytes: Uint8Array };

// ColSpot is a payload write at a file offset.
export type ColSpot = { off: number; bytes: Uint8Array };

// ColPlan is how to apply puts to a packed column file.
// inplace overwrites payloads and leaves the index alone.
// tail writes payloads, then a new index at indexAt. The file ends at end.
// rebuild rewrites the file because an earlier page changed length.
export type ColPlan =
  | { kind: "inplace"; puts: ColSpot[] }
  | {
    kind: "tail";
    puts: ColSpot[];
    indexAt: number;
    tail: Uint8Array;
    end: number;
  }
  | { kind: "rebuild" };

// colChunkRef reads the column name and page index from a chunk path.
// colChunkRef returns undefined when path is not a column chunk.
export function colChunkRef(
  path: string,
): { name: string; i: number } | undefined {
  const tail = ".col";
  if (!path.endsWith(tail)) return undefined;
  const stem = path.slice(0, path.length - tail.length);
  if (stem.length <= colNameWidth) return undefined;
  const name = stem.slice(0, stem.length - colNameWidth);
  const digits = stem.slice(stem.length - colNameWidth);
  if (name.length < 1 || name.length > 8) return undefined;
  for (let c = 0; c < name.length; c++) {
    const n = name.charCodeAt(c);
    if (n < 97 || n > 122) return undefined;
  }
  let i = 0;
  for (let c = 0; c < digits.length; c++) {
    const n = digits.charCodeAt(c);
    if (n < 48 || n > 57) return undefined;
    i = i * 10 + (n - 48);
  }
  if (i >= tagMapEntMaxNum) return undefined;
  return { name, i };
}

// colPackTail builds the page index and the count and magic trailer.
export function colPackTail(
  offs: readonly number[],
  lens: readonly number[],
): Uint8Array {
  const count = offs.length;
  const buf = new Uint8Array(count * 8 + 8);
  for (let i = 0; i < count; i++) {
    const off = offs[i];
    const len = lens[i];
    putU32(buf, i * 8, off === undefined ? 0 : off);
    putU32(buf, i * 8 + 4, len === undefined ? 0 : len);
  }
  putU32(buf, count * 8, count);
  putU32(buf, count * 8 + 4, colPackMagic);
  return buf;
}

// readColIndex checks index against a page region that ends at pageEnd.
// Pages are packed from offset 0. A hole in the offsets is InvalidMessage.
export function readColIndex(
  index: Uint8Array,
  pageEnd: number,
): ValStat<ColIndex> {
  if (index.byteLength % 8 !== 0) return err(Status.InvalidMessage);
  const count = index.byteLength / 8;
  const offs: number[] = [];
  const lens: number[] = [];
  let prev = 0;
  for (let i = 0; i < count; i++) {
    const off = readU32(index, i * 8);
    const len = readU32(index, i * 8 + 4);
    if (off !== prev || off > pageEnd || len > pageEnd - off) {
      return err(Status.InvalidMessage);
    }
    prev = off + len;
    offs.push(off);
    lens.push(len);
  }
  if (prev !== pageEnd) return err(Status.InvalidMessage);
  return ok({ offs, lens });
}

// readColPack reads the page index from the end of a packed column file.
export function readColPack(file: Uint8Array): ValStat<ColIndex> {
  if (file.byteLength < 8) return err(Status.InvalidMessage);
  const countAt = file.byteLength - 8;
  if (readU32(file, countAt + 4) !== colPackMagic) {
    return err(Status.InvalidMessage);
  }
  const count = readU32(file, countAt);
  const indexLen = count * 8;
  if (countAt < indexLen) return err(Status.InvalidMessage);
  const pageEnd = countAt - indexLen;
  return readColIndex(file.subarray(pageEnd, pageEnd + indexLen), pageEnd);
}

// planColPack applies puts to idx.
// A longer last page keeps earlier offsets. A shorter earlier page rebuilds.
export function planColPack(
  idx: ColIndex,
  puts: readonly ColPut[],
): ValStat<ColPlan> {
  // Last put for a chunk wins.
  const byI = new Map<number, Uint8Array>();
  let maxI = -1;
  for (const put of puts) {
    if (!Number.isInteger(put.i) || put.i < 0 || put.i >= tagMapEntMaxNum) {
      return err(Status.OutOfBounds);
    }
    byI.set(put.i, put.bytes);
    if (put.i > maxI) maxI = put.i;
  }
  const oldN = idx.lens.length;
  const newN = Math.max(oldN, maxI + 1);

  // lens is the stored length after these puts. A hole page is empty.
  const lens: number[] = [];
  for (let i = 0; i < newN; i++) {
    const next = byI.get(i);
    if (next !== undefined) lens.push(next.byteLength);
    else if (i < oldN) {
      const old = idx.lens[i];
      lens.push(old === undefined ? 0 : old);
    } else lens.push(0);
  }

  // first is the earliest page whose length changes.
  let first = newN;
  for (let i = 0; i < newN; i++) {
    const old = i < oldN ? idx.lens[i] : undefined;
    const next = lens[i];
    if (old === undefined || next === undefined || old !== next) {
      first = i;
      break;
    }
  }

  // Pages before first keep their offsets. Same-length edits land there.
  const kept: ColSpot[] = [];
  for (const [i, bytes] of byI) {
    if (i >= first) continue;
    const off = idx.offs[i];
    if (off === undefined) return err(Status.InvalidMessage);
    kept.push({ off, bytes });
  }
  if (first === newN) return ok({ kind: "inplace", puts: kept });

  // A length change before the old tail shifts every later page.
  if (oldN > 0 && first < oldN - 1) return ok({ kind: "rebuild" });

  // The tail starts at the first changed page and runs through new pages.
  let at = 0;
  if (first > 0) {
    if (first < oldN) {
      const off = idx.offs[first];
      if (off === undefined) return err(Status.InvalidMessage);
      at = off;
    } else {
      const off = idx.offs[oldN - 1];
      const len = idx.lens[oldN - 1];
      if (off === undefined || len === undefined) {
        return err(Status.InvalidMessage);
      }
      at = off + len;
    }
  }
  const offs: number[] = [];
  for (let i = 0; i < first; i++) {
    const off = idx.offs[i];
    if (off === undefined) return err(Status.InvalidMessage);
    offs.push(off);
  }
  for (let i = first; i < newN; i++) {
    const bytes = byI.get(i);
    const len = lens[i];
    if (len === undefined) return err(Status.InvalidMessage);
    if (at > 0xffffffff - len) return err(Status.VarLimitExceeded);
    offs.push(at);
    if (i < oldN && bytes === undefined) return err(Status.DatabaseError);
    if (bytes !== undefined && len > 0) kept.push({ off: at, bytes });
    at += len;
  }
  const tail = colPackTail(offs, lens);
  if (at > 0xffffffff - tail.byteLength) return err(Status.VarLimitExceeded);
  return ok({
    kind: "tail",
    puts: kept,
    indexAt: at,
    tail,
    end: at + tail.byteLength,
  });
}
