// btreenode reads and writes the keys and values of one B+ tree node page.

import { putU16, putU32, readU16, readU32 } from "./bytes.ts";
import { pageBytes } from "./pager.ts";

// headBytes is the node header: counts, the next leaf, and the previous leaf.
export const headBytes = 16;

// init writes an empty node. side is the leaf's next page, or the branch's first child.
export function init(
  page: Uint8Array,
  kind: number,
  side: number,
  prev = 0,
): void {
  page.fill(0);
  page[0] = kind;
  putU16(page, 4, page.byteLength);
  putU32(page, 8, side);
  putU32(page, 12, prev);
}

// nOf returns how many keys the node holds.
export function nOf(page: Uint8Array): number {
  return readU16(page, 2);
}

// setN sets how many keys the node holds.
export function setN(page: Uint8Array, n: number): void {
  putU16(page, 2, n);
}

// cellLo returns the first byte of the cell region.
function cellLo(page: Uint8Array): number {
  return readU16(page, 4);
}

// sideOf returns the leaf sibling or the branch's first child.
export function sideOf(page: Uint8Array): number {
  return readU32(page, 8);
}

// prevOf returns the previous leaf. 0 means this is the first leaf.
export function prevOf(page: Uint8Array): number {
  return readU32(page, 12);
}

// slotAt returns the page offset of cell i.
function slotAt(page: Uint8Array, i: number): number {
  return readU16(page, headBytes + 2 * i);
}

// keyAt returns the key of cell i. The view aliases the page.
export function keyAt(page: Uint8Array, i: number): Uint8Array {
  const off = slotAt(page, i);
  const n = readU16(page, off);
  return page.subarray(off + 4, off + 4 + n);
}

// valAt returns the value of cell i. The view aliases the page.
export function valAt(page: Uint8Array, i: number): Uint8Array {
  const off = slotAt(page, i);
  const klen = readU16(page, off);
  const vlen = readU16(page, off + 2);
  const at = off + 4 + klen;
  return page.subarray(at, at + vlen);
}

// descend returns the child index that covers key.
// A key equal to a separator belongs to that separator's right child.
export function descend(page: Uint8Array, key: Uint8Array): number {
  const i = lower(page, key);
  if (i < nOf(page) && cmp(keyAt(page, i), key) === 0) return i + 1;
  return i;
}

// lower returns the first slot whose key is >= key.
export function lower(page: Uint8Array, key: Uint8Array): number {
  let lo = 0;
  let hi = nOf(page);
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cmp(keyAt(page, mid), key) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// cmp compares a and b lexicographically. A shorter prefix sorts first.
export function cmp(a: Uint8Array, b: Uint8Array): number {
  const n = a.length < b.length ? a.length : b.length;
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

// hasPrefix reports whether key begins with prefix.
export function hasPrefix(key: Uint8Array, prefix: Uint8Array): boolean {
  if (key.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if ((key[i] ?? 0) !== (prefix[i] ?? 0)) return false;
  }
  return true;
}

// childAt returns child i of a branch. Child 0 is the side pointer.
export function childAt(page: Uint8Array, i: number): number {
  if (i === 0) return sideOf(page);
  const v = valAt(page, i - 1);
  if (v.length !== 4) return -1;
  const b0 = v[0] ?? 0;
  const b1 = v[1] ?? 0;
  const b2 = v[2] ?? 0;
  const b3 = v[3] ?? 0;
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
}

// idBytes encodes a page id as four big-endian bytes.
export function idBytes(id: number): Uint8Array {
  const buf = new Uint8Array(4);
  buf[0] = (id >>> 24) & 0xff;
  buf[1] = (id >>> 16) & 0xff;
  buf[2] = (id >>> 8) & 0xff;
  buf[3] = id & 0xff;
  return buf;
}

// insertCell inserts key at slot i, compacting once when the free gap is short.
export function insertCell(
  page: Uint8Array,
  i: number,
  key: Uint8Array,
  val: Uint8Array,
): boolean {
  if (place(page, i, key, val)) return true;
  compact(page);
  return place(page, lower(page, key), key, val);
}

// place writes key at slot i. False means the page does not have room.
export function place(
  page: Uint8Array,
  i: number,
  key: Uint8Array,
  val: Uint8Array,
): boolean {
  const n = nOf(page);
  const sz = 4 + key.byteLength + val.byteLength;
  if (cellLo(page) - (headBytes + 2 * n) < sz + 2) return false;
  const at = cellLo(page) - sz;
  putU16(page, at, key.byteLength);
  putU16(page, at + 2, val.byteLength);
  page.set(key, at + 4);
  if (val.byteLength > 0) page.set(val, at + 4 + key.byteLength);
  putU16(page, 4, at);
  for (let s = n; s > i; s--) {
    putU16(page, headBytes + 2 * s, readU16(page, headBytes + 2 * (s - 1)));
  }
  putU16(page, headBytes + 2 * i, at);
  setN(page, n + 1);
  return true;
}

// replace writes key over slot i when the new cell fits in the old one.
export function replace(
  page: Uint8Array,
  i: number,
  key: Uint8Array,
  val: Uint8Array,
): boolean {
  const off = slotAt(page, i);
  const old = 4 + readU16(page, off) + readU16(page, off + 2);
  const sz = 4 + key.byteLength + val.byteLength;
  if (sz > old) return false;
  putU16(page, off, key.byteLength);
  putU16(page, off + 2, val.byteLength);
  page.set(key, off + 4);
  if (val.byteLength > 0) page.set(val, off + 4 + key.byteLength);
  return true;
}

// dropSlot removes slot i and leaves its cell bytes behind.
export function dropSlot(page: Uint8Array, i: number): void {
  const n = nOf(page);
  for (let s = i; s < n - 1; s++) {
    putU16(page, headBytes + 2 * s, readU16(page, headBytes + 2 * (s + 1)));
  }
  setN(page, n - 1);
}

// scratch holds one page of cell bytes while compact repacks. compact does not await.
const scratch = new Uint8Array(pageBytes);

// offs is the packed page offset of each live cell, one entry per slot.
const offs = new Uint16Array((pageBytes - headBytes) >> 1);

// compact packs live cells at the end of the page.
export function compact(page: Uint8Array): void {
  const n = nOf(page);
  // A slot directory bigger than the page is already corrupt.
  if (n > offs.length) return;

  // Copy live cells to the end of scratch.
  let lo = page.byteLength;
  for (let i = n - 1; i >= 0; i--) {
    const off = slotAt(page, i);
    const sz = 4 + readU16(page, off) + readU16(page, off + 2);
    lo -= sz;
    scratch.set(page.subarray(off, off + sz), lo);
    offs[i] = lo;
  }

  // Rebuild the header, the slots, and the packed cells.
  const kind = page[0] ?? 0;
  const side = sideOf(page);
  const prev = prevOf(page);
  page.fill(0);
  page[0] = kind;
  setN(page, n);
  putU32(page, 8, side);
  putU32(page, 12, prev);
  for (let i = 0; i < n; i++) {
    putU16(page, headBytes + 2 * i, offs[i] ?? 0);
  }
  if (lo < page.byteLength) page.set(scratch.subarray(lo, page.byteLength), lo);
  putU16(page, 4, lo);

  // Drop the copied cells so scratch does not keep them.
  scratch.fill(0, lo);
}
