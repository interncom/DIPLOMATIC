// spill stores a value that does not fit in one B+ tree cell.

import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { putU16, putU32, readU16, readU32 } from "./bytes.ts";
import { headBytes } from "./btreenode.ts";
import { Pager } from "./pager.ts";

// spillInline marks a cell whose tail is the value.
const spillInline = 0;

// spillPage marks a cell that names an overflow chain.
const spillPage = 1;

// spillHead is the kind byte, the first page id, and the byte length.
const spillHead = 9;

// spillChained means cell names an overflow chain.
export function spillChained(cell: Uint8Array): boolean {
  return (cell[0] ?? 0) === spillPage && cell.byteLength >= spillHead;
}

// spillMaxLen is the longest value spill will chain, in bytes.
export const spillMaxLen = 16 << 20;

// roomOf is the payload bytes in one overflow page.
function roomOf(pager: Pager): number {
  return pager.plainBytes - 6;
}

// maxPagesOf is the most pages one value may use.
function maxPagesOf(pager: Pager): number {
  return Math.ceil(spillMaxLen / roomOf(pager)) + 1;
}

// valMax is the longest inline cell for a key of keyLen, including the kind byte.
function valMax(pager: Pager, keyLen: number): number {
  return pager.plainBytes - headBytes - 6 - keyLen;
}

// spillPut returns the cell btree.put should store for raw.
// A value that fits stays in the cell. A longer one is a page chain.
// The chain is not freed when the key is replaced.
export async function spillPut(
  pager: Pager,
  raw: Uint8Array,
  keyLen: number,
): Promise<ValStat<Uint8Array>> {
  if (raw.byteLength > spillMaxLen) return err(Status.VarLimitExceeded);
  if (1 + raw.byteLength <= valMax(pager, keyLen)) {
    const out = new Uint8Array(1 + raw.byteLength);
    out[0] = spillInline;
    out.set(raw, 1);
    return ok(out);
  }
  const [id, st] = await writeChain(pager, raw);
  if (st !== Status.Success) return err(st);
  const out = new Uint8Array(spillHead);
  out[0] = spillPage;
  putU32(out, 1, id);
  putU32(out, 5, raw.byteLength);
  return ok(out);
}

// spillTake reads the value a spill cell names. Inline bytes alias cell.
export async function spillTake(
  pager: Pager,
  cell: Uint8Array,
): Promise<ValStat<Uint8Array>> {
  const kind = cell[0] ?? 0;
  if (kind === spillInline) return ok(cell.subarray(1));
  if (kind !== spillPage || cell.byteLength < spillHead) {
    return err(Status.InvalidMessage);
  }
  return readChain(pager, readU32(cell, 1), readU32(cell, 5));
}

// writeChain copies raw into fresh pages. Each page points at the next.
async function writeChain(
  pager: Pager,
  raw: Uint8Array,
): Promise<ValStat<number>> {
  const n = Math.ceil(raw.byteLength / roomOf(pager));
  if (n < 1 || n > maxPagesOf(pager)) return err(Status.VarLimitExceeded);
  const ids: number[] = [];
  for (let i = 0; i < n; i++) ids.push(pager.alloc());
  let off = 0;
  for (let i = 0; i < n; i++) {
    const id = ids[i];
    if (id === undefined) return err(Status.DatabaseError);
    const [page, st] = await pager.page(id);
    if (st !== Status.Success) return err(st);
    const next = i + 1 < n ? (ids[i + 1] ?? 0) : 0;
    const take = Math.min(roomOf(pager), raw.byteLength - off);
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
async function readChain(
  pager: Pager,
  id: number,
  len: number,
): Promise<ValStat<Uint8Array>> {
  if (len < 0 || len > spillMaxLen) return err(Status.VarLimitExceeded);
  const out = new Uint8Array(len);
  let filled = 0;
  let pageId = id;
  let hops = 0;
  while (pageId !== 0 && filled < len) {
    if (hops >= maxPagesOf(pager)) return err(Status.InvalidMessage);
    hops++;
    if (pageId < 0 || pageId >= pager.count) return err(Status.InvalidMessage);
    const [page, st] = await pager.page(pageId);
    if (st !== Status.Success) return err(st);
    const next = readU32(page, 0);
    const n = readU16(page, 4);
    if (n > roomOf(pager) || filled + n > len) {
      return err(Status.InvalidMessage);
    }
    out.set(page.subarray(6, 6 + n), filled);
    filled += n;
    pageId = next;
  }
  if (filled !== len || pageId !== 0) return err(Status.InvalidMessage);
  return ok(out);
}

// SpillPull reads a spilled value from the start. take copies. skip advances.
export type SpillPull = {
  take(n: number): Promise<ValStat<Uint8Array>>;
  skip(n: number): Promise<Status>;
};

type Cur = {
  pager: Pager;
  inline: Uint8Array | undefined;
  at: number;
  id: number;
  page: Uint8Array | undefined;
  pos: number;
  end: number;
  left: number;
  ids: number[];
};

// spillFold reads cell and passes pull to fn. The chain is released after fn.
export async function spillFold<T>(
  pager: Pager,
  cell: Uint8Array,
  fn: (pull: SpillPull) => Promise<ValStat<T>>,
): Promise<ValStat<T>> {
  const [cur, st] = openCur(pager, cell);
  if (st !== Status.Success || cur === undefined) return err(st);
  const [value, fst] = await fn({
    take: (n) => takeCur(cur, n),
    skip: (n) => skipCur(cur, n),
  });
  shutCur(cur);
  if (fst !== Status.Success) return err(fst);
  if (value === undefined || cur.left !== 0) {
    return err(Status.InvalidMessage);
  }
  return ok(value);
}

// spillDrop releases the overflow pages of cell. An inline cell has none.
export async function spillDrop(
  pager: Pager,
  cell: Uint8Array,
): Promise<Status> {
  const kind = cell[0] ?? 0;
  if (kind === spillInline) return Status.Success;
  if (kind !== spillPage || cell.byteLength < spillHead) {
    return Status.InvalidMessage;
  }
  let id = readU32(cell, 1);
  let hops = 0;
  while (id !== 0) {
    if (hops >= maxPagesOf(pager)) return Status.InvalidMessage;
    hops++;
    if (id < 0 || id >= pager.count) return Status.InvalidMessage;
    const [page, st] = await pager.page(id);
    if (st !== Status.Success) return st;
    if (page === undefined) return Status.DatabaseError;
    const next = readU32(page, 0);
    pager.release(id);
    id = next;
  }
  return Status.Success;
}

// openCur starts at the first byte of cell. An inline value has no pages.
function openCur(pager: Pager, cell: Uint8Array): ValStat<Cur> {
  const kind = cell[0] ?? 0;
  if (kind === spillInline) {
    const inline = cell.subarray(1);
    return ok({
      pager,
      inline,
      at: 0,
      id: 0,
      page: undefined,
      pos: 0,
      end: 0,
      left: inline.byteLength,
      ids: [],
    });
  }
  if (kind !== spillPage || cell.byteLength < spillHead) {
    return err(Status.InvalidMessage);
  }
  const len = readU32(cell, 5);
  if (len > spillMaxLen) return err(Status.VarLimitExceeded);
  return ok({
    pager,
    inline: undefined,
    at: 0,
    id: readU32(cell, 1),
    page: undefined,
    pos: 0,
    end: 0,
    left: len,
    ids: [],
  });
}

// fillCur loads the page that holds the next unread byte.
async function fillCur(cur: Cur): Promise<Status> {
  if (cur.page !== undefined && cur.pos < cur.end) return Status.Success;
  let next = cur.id;
  if (cur.page !== undefined) {
    next = readU32(cur.page, 0);
    cur.page = undefined;
  }
  if (next === 0 || cur.left === 0) return Status.InvalidMessage;
  if (cur.ids.length >= maxPagesOf(cur.pager)) return Status.InvalidMessage;
  const [page, st] = await cur.pager.page(next);
  if (st !== Status.Success || page === undefined) return st;
  const n = readU16(page, 4);
  if (n > roomOf(cur.pager)) return Status.InvalidMessage;
  cur.id = next;
  cur.page = page;
  cur.pos = 6;
  cur.end = 6 + n;
  cur.ids.push(next);
  return Status.Success;
}

// takeCur copies n bytes. A short value is InvalidMessage.
async function takeCur(cur: Cur, n: number): Promise<ValStat<Uint8Array>> {
  if (!Number.isInteger(n) || n < 0) return err(Status.InvalidParam);
  if (n > cur.left) return err(Status.InvalidMessage);
  if (cur.inline !== undefined) {
    const out = cur.inline.slice(cur.at, cur.at + n);
    cur.at += n;
    cur.left -= n;
    return ok(out);
  }
  const out = new Uint8Array(n);
  let filled = 0;
  while (filled < n) {
    const st = await fillCur(cur);
    if (st !== Status.Success) return err(st);
    const page = cur.page;
    if (page === undefined) return err(Status.InvalidMessage);
    const have = cur.end - cur.pos;
    const take = Math.min(have, n - filled);
    out.set(page.subarray(cur.pos, cur.pos + take), filled);
    cur.pos += take;
    filled += take;
    cur.left -= take;
  }
  return ok(out);
}

// skipCur advances n bytes without copying them.
async function skipCur(cur: Cur, n: number): Promise<Status> {
  if (!Number.isInteger(n) || n < 0) return Status.InvalidParam;
  if (n > cur.left) return Status.InvalidMessage;
  if (cur.inline !== undefined) {
    cur.at += n;
    cur.left -= n;
    return Status.Success;
  }
  let left = n;
  while (left > 0) {
    const st = await fillCur(cur);
    if (st !== Status.Success) return st;
    const have = cur.end - cur.pos;
    const take = Math.min(have, left);
    cur.pos += take;
    left -= take;
    cur.left -= take;
  }
  return Status.Success;
}

// shutCur releases pages this cursor opened.
function shutCur(cur: Cur): void {
  for (const id of cur.ids) cur.pager.release(id);
  cur.ids.length = 0;
}
