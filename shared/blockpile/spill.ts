// spill stores a value that does not fit in one B+ tree cell.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { putU16, putU32, readU16, readU32 } from "./bytes.ts";
import { headBytes } from "./btreenode.ts";
import { pageBytes, Pager } from "./pager.ts";

// spillInline marks a cell whose tail is the value.
const spillInline = 0;

// spillPage marks a cell that names an overflow chain.
const spillPage = 1;

// spillHead is the kind byte, the first page id, and the byte length.
const spillHead = 9;

// room is the payload bytes in one overflow page.
const room = pageBytes - 6;

// spillMaxLen is the longest value spill will chain, in bytes.
export const spillMaxLen = 16 << 20;

// maxPages is the most pages one value may use.
const maxPages = Math.ceil(spillMaxLen / room) + 1;

// valMax is the longest inline cell for a key of keyLen, including the kind byte.
function valMax(keyLen: number): number {
  return pageBytes - headBytes - 6 - keyLen;
}

// spillPut returns the cell btree.put should store for raw.
// A value that fits stays in the cell. A longer one is a page chain.
// The chain is not freed when the key is replaced.
export function spillPut(
  pager: Pager,
  raw: Uint8Array,
  keyLen: number,
): ValStat<Uint8Array> {
  if (raw.byteLength > spillMaxLen) return err(Status.VarLimitExceeded);
  if (1 + raw.byteLength <= valMax(keyLen)) {
    const out = new Uint8Array(1 + raw.byteLength);
    out[0] = spillInline;
    out.set(raw, 1);
    return ok(out);
  }
  const [id, st] = writeChain(pager, raw);
  if (st !== Status.Success || id === undefined) return err(st);
  const out = new Uint8Array(spillHead);
  out[0] = spillPage;
  putU32(out, 1, id);
  putU32(out, 5, raw.byteLength);
  return ok(out);
}

// spillTake reads the value a spill cell names. Inline bytes alias cell.
export function spillTake(
  pager: Pager,
  cell: Uint8Array,
): ValStat<Uint8Array> {
  const kind = cell[0] ?? 0;
  if (kind === spillInline) return ok(cell.subarray(1));
  if (kind !== spillPage || cell.byteLength < spillHead) {
    return err(Status.InvalidMessage);
  }
  return readChain(pager, readU32(cell, 1), readU32(cell, 5));
}

// writeChain copies raw into fresh pages. Each page points at the next.
function writeChain(pager: Pager, raw: Uint8Array): ValStat<number> {
  const n = Math.ceil(raw.byteLength / room);
  if (n < 1 || n > maxPages) return err(Status.VarLimitExceeded);
  const ids: number[] = [];
  for (let i = 0; i < n; i++) ids.push(pager.alloc());
  let off = 0;
  for (let i = 0; i < n; i++) {
    const id = ids[i];
    if (id === undefined) return err(Status.DatabaseError);
    const [page, st] = pager.page(id);
    if (st !== Status.Success) return err(st);
    const next = i + 1 < n ? (ids[i + 1] ?? 0) : 0;
    const take = Math.min(room, raw.byteLength - off);
    putU32(page, 0, next);
    putU16(page, 4, take);
    page.set(raw.subarray(off, off + take), 6);
    pager.dirty(id);
    off += take;
  }
  const first = ids[0];
  if (first === undefined) return err(Status.DatabaseError);
  return ok(first);
}

// readChain copies len bytes starting at id. A cycle or a short chain is invalid.
function readChain(pager: Pager, id: number, len: number): ValStat<Uint8Array> {
  if (len < 0 || len > spillMaxLen) return err(Status.VarLimitExceeded);
  const out = new Uint8Array(len);
  let filled = 0;
  let pageId = id;
  let hops = 0;
  while (pageId !== 0 && filled < len) {
    if (hops >= maxPages) return err(Status.InvalidMessage);
    hops++;
    if (pageId < 0 || pageId >= pager.count) return err(Status.InvalidMessage);
    const [page, st] = pager.page(pageId);
    if (st !== Status.Success) return err(st);
    const next = readU32(page, 0);
    const n = readU16(page, 4);
    if (n > room || filled + n > len) return err(Status.InvalidMessage);
    out.set(page.subarray(6, 6 + n), filled);
    filled += n;
    pageId = next;
  }
  if (filled !== len || pageId !== 0) return err(Status.InvalidMessage);
  return ok(out);
}
