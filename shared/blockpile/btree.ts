// Btree is a B+ tree of byte keys stored in pager pages.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { pageBytes, Pager } from "./pager.ts";

// kindLeaf is a page of keys and values. kindBranch is a page of separators.
const kindLeaf = 1;
const kindBranch = 2;

// headBytes is the node header: counts, the next leaf, and the previous leaf.
const headBytes = 16;

// maxKey is the longest key, in bytes.
const maxKey = 1024;

// Split is a separator pushed to the parent, and the new right page.
type Split = { sep: Uint8Array; right: number };

// Btree maps a byte key to a byte value. Keys are ordered lexicographically.
export class Btree {
  #pager: Pager;
  #root: number;

  // constructor opens the tree rooted at root. create allocates that page.
  private constructor(pager: Pager, root: number) {
    this.#pager = pager;
    this.#root = root;
  }

  // create allocates an empty leaf and returns the tree rooted there.
  static create(pager: Pager): ValStat<Btree> {
    const id = pager.alloc();
    const [page, st] = pager.page(id);
    if (st !== Status.Success || page === undefined) return err(st);
    init(page, kindLeaf, 0);
    pager.dirty(id);
    return ok(new Btree(pager, id));
  }

  // open returns the tree rooted at root.
  static open(pager: Pager, root: number): Btree {
    return new Btree(pager, root);
  }

  // root is the page id of the root. It changes when the root splits.
  get root(): number {
    return this.#root;
  }

  // get returns the value for key, or undefined when the key is absent.
  get(key: Uint8Array): ValStat<Uint8Array | undefined> {
    return this.#get(this.#root, key);
  }

  // remove drops key and leaves its leaf in place, so a later insert can reuse the hole.
  remove(key: Uint8Array): Status {
    return this.#del(this.#root, key);
  }

  // put inserts key or replaces its value. edge splits a full leaf at key.
  put(key: Uint8Array, val: Uint8Array, edge = false): Status {
    if (key.byteLength > maxKey) return Status.VarLimitExceeded;
    if (4 + key.byteLength + val.byteLength + 2 > pageBytes - headBytes) {
      return Status.VarLimitExceeded;
    }
    const [up, st] = this.#ins(this.#root, key, val, edge);
    if (st !== Status.Success) return st;
    if (up === undefined) return Status.Success;

    // The root split. The new root has one separator and two children.
    const id = this.#pager.alloc();
    const [page, pst] = this.#pager.page(id);
    if (pst !== Status.Success || page === undefined) return pst;
    init(page, kindBranch, this.#root);
    if (!place(page, 0, up.sep, idBytes(up.right))) {
      return Status.DatabaseError;
    }
    this.#pager.dirty(id);
    this.#root = id;
    return Status.Success;
  }

  // scan visits keys from the first key >= prefix, while the key has that prefix.
  // fn returns false to stop. key and val alias the page until fn returns.
  scan(
    prefix: Uint8Array,
    fn: (key: Uint8Array, val: Uint8Array) => boolean,
  ): Status {
    const [found, st] = this.#seek(this.#root, prefix);
    if (st !== Status.Success) return st;
    if (found === undefined) return Status.DatabaseError;
    let id = found[0];
    let i = found[1];
    while (id !== 0) {
      const [page, pst] = this.#pager.page(id);
      if (pst !== Status.Success || page === undefined) return pst;
      if ((page[0] ?? 0) !== kindLeaf) return Status.DatabaseError;
      const n = nOf(page);
      while (i < n) {
        const key = keyAt(page, i);
        if (!hasPrefix(key, prefix)) return Status.Success;
        if (!fn(key, valAt(page, i))) return Status.Success;
        i++;
      }
      id = sideOf(page);
      i = 0;
    }
    return Status.Success;
  }

  // rscan visits keys with prefix backward, from the last key before end.
  rscan(
    prefix: Uint8Array,
    end: Uint8Array,
    fn: (key: Uint8Array, val: Uint8Array) => boolean,
  ): Status {
    const [found, st] = this.#seek(this.#root, end);
    if (st !== Status.Success) return st;
    if (found === undefined) return Status.DatabaseError;
    let id = found[0];
    const [first, fst] = this.#pager.page(id);
    if (fst !== Status.Success || first === undefined) return fst;
    let page = first;
    let i = found[1];

    // The slot is the first key >= end. Start on the key before it.
    if (i === 0) {
      id = prevOf(page);
      if (id === 0) return Status.Success;
      const [prev, pst] = this.#pager.page(id);
      if (pst !== Status.Success || prev === undefined) return pst;
      page = prev;
      i = nOf(page);
    }
    while (id !== 0) {
      while (i > 0) {
        i--;
        const key = keyAt(page, i);
        if (!hasPrefix(key, prefix)) return Status.Success;
        if (!fn(key, valAt(page, i))) return Status.Success;
      }
      id = prevOf(page);
      if (id === 0) return Status.Success;
      const [prev, pst] = this.#pager.page(id);
      if (pst !== Status.Success || prev === undefined) return pst;
      page = prev;
      i = nOf(page);
    }
    return Status.Success;
  }

  // get walks to the leaf that would hold key.
  #get(id: number, key: Uint8Array): ValStat<Uint8Array | undefined> {
    const [page, st] = this.#pager.page(id);
    if (st !== Status.Success || page === undefined) return err(st);
    if ((page[0] ?? 0) === kindLeaf) {
      const i = lower(page, key);
      if (i < nOf(page) && cmp(keyAt(page, i), key) === 0) {
        return ok(valAt(page, i).slice());
      }
      return ok(undefined);
    }
    if ((page[0] ?? 0) !== kindBranch) return err(Status.DatabaseError);
    const child = childAt(page, descend(page, key));
    if (child < 0) return err(Status.DatabaseError);
    return this.#get(child, key);
  }

  // del drops key under id. A missing key is success.
  #del(id: number, key: Uint8Array): Status {
    const [page, st] = this.#pager.page(id);
    if (st !== Status.Success) return st;
    if (page === undefined) return Status.DatabaseError;
    if ((page[0] ?? 0) === kindLeaf) {
      const i = lower(page, key);
      if (i < nOf(page) && cmp(keyAt(page, i), key) === 0) {
        dropSlot(page, i);
        compact(page);
        this.#pager.dirty(id);
      }
      return Status.Success;
    }
    if ((page[0] ?? 0) !== kindBranch) return Status.DatabaseError;
    const child = childAt(page, descend(page, key));
    if (child < 0) return Status.DatabaseError;
    return this.#del(child, key);
  }

  // ins inserts key under id. A split returns the separator for the parent.
  #ins(
    id: number,
    key: Uint8Array,
    val: Uint8Array,
    edge: boolean,
  ): ValStat<Split | undefined> {
    const [page, st] = this.#pager.page(id);
    if (st !== Status.Success || page === undefined) return err(st);
    if ((page[0] ?? 0) === kindLeaf) {
      return this.#insLeaf(id, page, key, val, edge);
    }
    if ((page[0] ?? 0) !== kindBranch) return err(Status.DatabaseError);

    // Descend into the child that covers key. A key equal to a separator sits on the right.
    const i = descend(page, key);
    const child = childAt(page, i);
    if (child < 0) return err(Status.DatabaseError);
    const [up, ust] = this.#ins(child, key, val, edge);
    if (ust !== Status.Success) return err(ust);
    if (up === undefined) return ok(undefined);

    // The child split. Insert its separator at this slot.
    if (insertCell(page, i, up.sep, idBytes(up.right))) {
      this.#pager.dirty(id);
      return ok(undefined);
    }
    const [split, sst] = this.#split(id, page, kindBranch);
    if (sst !== Status.Success || split === undefined) return err(sst);
    const dest = cmp(up.sep, split.sep) < 0 ? id : split.right;
    const [into, dst] = this.#pager.page(dest);
    if (dst !== Status.Success || into === undefined) return err(dst);
    const j = lower(into, up.sep);
    if (!insertCell(into, j, up.sep, idBytes(up.right))) {
      return err(Status.DatabaseError);
    }
    this.#pager.dirty(dest);
    return ok(split);
  }

  // insLeaf inserts key into a leaf, splitting when the page is full.
  #insLeaf(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
    edge: boolean,
  ): ValStat<Split | undefined> {
    const i = lower(page, key);
    if (i < nOf(page) && cmp(keyAt(page, i), key) === 0) {
      if (replace(page, i, key, val)) {
        this.#pager.dirty(id);
        return ok(undefined);
      }
      dropSlot(page, i);
      compact(page);
    }
    if (insertCell(page, lower(page, key), key, val)) {
      this.#pager.dirty(id);
      return ok(undefined);
    }
    // An ordered insert lands at an edge. Keep that full page and open a sibling.
    const [split, st] = this.#splitLeaf(id, page, key, edge);
    if (st !== Status.Success || split === undefined) return err(st);
    const dest = cmp(key, split.sep) < 0 ? id : split.right;
    const [into, dst] = this.#pager.page(dest);
    if (dst !== Status.Success || into === undefined) return err(dst);
    if (!insertCell(into, lower(into, key), key, val)) {
      return err(Status.DatabaseError);
    }
    this.#pager.dirty(dest);
    return ok(split);
  }

  // seek finds the leaf and slot of the first key >= probe.
  #seek(
    id: number,
    probe: Uint8Array,
  ): ValStat<[number, number]> {
    const [page, st] = this.#pager.page(id);
    if (st !== Status.Success || page === undefined) return err(st);
    if ((page[0] ?? 0) === kindLeaf) return ok([id, lower(page, probe)]);
    if ((page[0] ?? 0) !== kindBranch) return err(Status.DatabaseError);
    const child = childAt(page, descend(page, probe));
    if (child < 0) return err(Status.DatabaseError);
    return this.#seek(child, probe);
  }

  // splitLeaf splits a full leaf. edge cuts at key so the next prefix stays apart.
  #splitLeaf(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    edge: boolean,
  ): ValStat<Split> {
    const n = nOf(page);
    if (n < 1) return err(Status.DatabaseError);
    if (cmp(key, keyAt(page, 0)) < 0) return this.#shiftRight(id, page);
    if (cmp(key, keyAt(page, n - 1)) > 0) {
      return this.#spillRight(id, page, key);
    }
    const at = lower(page, key);
    if (edge && at > 0 && at < n) return this.#splitAt(id, page, at);
    return this.#split(id, page, kindLeaf);
  }

  // splitAt moves keys from slot at onto a new right page. The new key stays here.
  #splitAt(id: number, page: Uint8Array, at: number): ValStat<Split> {
    const n = nOf(page);
    if (at <= 0 || at >= n) return err(Status.DatabaseError);
    const sep = keyAt(page, at).slice();
    const rightId = this.#pager.alloc();
    const [right, st] = this.#pager.page(rightId);
    if (st !== Status.Success || right === undefined) return err(st);
    init(right, kindLeaf, 0);
    for (let i = at; i < n; i++) {
      const k = keyAt(page, i).slice();
      const v = valAt(page, i).slice();
      if (!place(right, i - at, k, v)) return err(Status.DatabaseError);
    }
    setN(page, at);
    const tst = this.#tie(id, page, rightId, right);
    if (tst !== Status.Success) return err(tst);
    compact(page);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep, right: rightId });
  }

  // shiftRight moves every cell onto a new right sibling. The smaller key lands here.
  #shiftRight(id: number, page: Uint8Array): ValStat<Split> {
    const n = nOf(page);
    const rightId = this.#pager.alloc();
    const [right, st] = this.#pager.page(rightId);
    if (st !== Status.Success || right === undefined) return err(st);
    init(right, kindLeaf, 0);
    for (let i = 0; i < n; i++) {
      const k = keyAt(page, i).slice();
      const v = valAt(page, i).slice();
      if (!place(right, i, k, v)) return err(Status.DatabaseError);
    }
    const sep = keyAt(right, 0).slice();
    setN(page, 0);
    const tst = this.#tie(id, page, rightId, right);
    if (tst !== Status.Success) return err(tst);
    compact(page);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep, right: rightId });
  }

  // spillRight opens an empty right sibling for a key past the last one.
  #spillRight(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
  ): ValStat<Split> {
    const rightId = this.#pager.alloc();
    const [right, st] = this.#pager.page(rightId);
    if (st !== Status.Success || right === undefined) return err(st);
    const sep = key.slice();
    init(right, kindLeaf, 0);
    const tst = this.#tie(id, page, rightId, right);
    if (tst !== Status.Success) return err(tst);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep, right: rightId });
  }

  // tie links right after left and points the old next leaf back at right.
  #tie(
    leftId: number,
    left: Uint8Array,
    rightId: number,
    right: Uint8Array,
  ): Status {
    const oldNext = sideOf(left);
    putU32(left, 8, rightId);
    putU32(right, 8, oldNext);
    putU32(right, 12, leftId);
    if (oldNext === 0) return Status.Success;
    const [nxt, st] = this.#pager.page(oldNext);
    if (st !== Status.Success || nxt === undefined) return st;
    putU32(nxt, 12, rightId);
    this.#pager.dirty(oldNext);
    return Status.Success;
  }

  // split moves the upper half of id into a new page and returns the separator.
  #split(id: number, page: Uint8Array, kind: number): ValStat<Split> {
    const n = nOf(page);
    if (n < 2) return err(Status.DatabaseError);
    const mid = n >>> 1;
    const sep = keyAt(page, mid).slice();
    const rightId = this.#pager.alloc();
    const [right, st] = this.#pager.page(rightId);
    if (st !== Status.Success || right === undefined) return err(st);

    // A leaf keeps the separator key. A branch pushes it up.
    const from = kind === kindLeaf ? mid : mid + 1;
    const rightSide = kind === kindLeaf ? sideOf(page) : childAt(page, mid + 1);
    if (rightSide < 0) return err(Status.DatabaseError);
    init(right, kind, rightSide);
    for (let i = from; i < n; i++) {
      const key = keyAt(page, i).slice();
      const val = valAt(page, i).slice();
      if (!place(right, i - from, key, val)) return err(Status.DatabaseError);
    }
    setN(page, mid);
    if (kind === kindLeaf) {
      const tst = this.#tie(id, page, rightId, right);
      if (tst !== Status.Success) return err(tst);
    }
    compact(page);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep, right: rightId });
  }
}

// init writes an empty node. side is the leaf's next page, or the branch's first child.
function init(page: Uint8Array, kind: number, side: number, prev = 0): void {
  page.fill(0);
  page[0] = kind;
  putU16(page, 4, pageBytes);
  putU32(page, 8, side);
  putU32(page, 12, prev);
}

// nOf returns how many keys the node holds.
function nOf(page: Uint8Array): number {
  return readU16(page, 2);
}

// setN sets how many keys the node holds.
function setN(page: Uint8Array, n: number): void {
  putU16(page, 2, n);
}

// cellLo returns the first byte of the cell region.
function cellLo(page: Uint8Array): number {
  return readU16(page, 4);
}

// sideOf returns the leaf sibling or the branch's first child.
function sideOf(page: Uint8Array): number {
  return readU32(page, 8);
}

// prevOf returns the previous leaf. 0 means this is the first leaf.
function prevOf(page: Uint8Array): number {
  return readU32(page, 12);
}

// slotAt returns the page offset of cell i.
function slotAt(page: Uint8Array, i: number): number {
  return readU16(page, headBytes + 2 * i);
}

// keyAt returns the key of cell i. The view aliases the page.
function keyAt(page: Uint8Array, i: number): Uint8Array {
  const off = slotAt(page, i);
  const n = readU16(page, off);
  return page.subarray(off + 4, off + 4 + n);
}

// valAt returns the value of cell i. The view aliases the page.
function valAt(page: Uint8Array, i: number): Uint8Array {
  const off = slotAt(page, i);
  const klen = readU16(page, off);
  const vlen = readU16(page, off + 2);
  const at = off + 4 + klen;
  return page.subarray(at, at + vlen);
}

// descend returns the child index that covers key.
// A key equal to a separator belongs to that separator's right child.
function descend(page: Uint8Array, key: Uint8Array): number {
  const i = lower(page, key);
  if (i < nOf(page) && cmp(keyAt(page, i), key) === 0) return i + 1;
  return i;
}

// lower returns the first slot whose key is >= key.
function lower(page: Uint8Array, key: Uint8Array): number {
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
function cmp(a: Uint8Array, b: Uint8Array): number {
  const n = a.length < b.length ? a.length : b.length;
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

// hasPrefix reports whether key begins with prefix.
function hasPrefix(key: Uint8Array, prefix: Uint8Array): boolean {
  if (key.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if ((key[i] ?? 0) !== (prefix[i] ?? 0)) return false;
  }
  return true;
}

// childAt returns child i of a branch. Child 0 is the side pointer.
function childAt(page: Uint8Array, i: number): number {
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
function idBytes(id: number): Uint8Array {
  const buf = new Uint8Array(4);
  buf[0] = (id >>> 24) & 0xff;
  buf[1] = (id >>> 16) & 0xff;
  buf[2] = (id >>> 8) & 0xff;
  buf[3] = id & 0xff;
  return buf;
}

// insertCell inserts key at slot i, compacting once when the free gap is short.
function insertCell(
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
function place(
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
function replace(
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
function dropSlot(page: Uint8Array, i: number): void {
  const n = nOf(page);
  for (let s = i; s < n - 1; s++) {
    putU16(page, headBytes + 2 * s, readU16(page, headBytes + 2 * (s + 1)));
  }
  setN(page, n - 1);
}

// compact packs live cells at the end of the page.
function compact(page: Uint8Array): void {
  const n = nOf(page);
  const cells: Uint8Array[] = [];
  for (let i = 0; i < n; i++) {
    const off = slotAt(page, i);
    const sz = 4 + readU16(page, off) + readU16(page, off + 2);
    cells.push(page.subarray(off, off + sz).slice());
  }
  const kind = page[0] ?? 0;
  const side = sideOf(page);
  const prev = prevOf(page);
  page.fill(0);
  page[0] = kind;
  setN(page, n);
  putU32(page, 8, side);
  putU32(page, 12, prev);
  let lo = pageBytes;
  for (let i = n - 1; i >= 0; i--) {
    const cell = cells[i];
    if (cell === undefined) continue;
    lo -= cell.byteLength;
    page.set(cell, lo);
    putU16(page, headBytes + 2 * i, lo);
  }
  putU16(page, 4, lo);
}

// putU16 writes n at off as a little-endian u16.
function putU16(buf: Uint8Array, off: number, n: number): void {
  buf[off] = n & 0xff;
  buf[off + 1] = (n >>> 8) & 0xff;
}

// readU16 reads a little-endian u16 at off.
function readU16(buf: Uint8Array, off: number): number {
  const b0 = buf[off] ?? 0;
  const b1 = buf[off + 1] ?? 0;
  return b0 | (b1 << 8);
}

// putU32 writes n at off as a little-endian u32.
function putU32(buf: Uint8Array, off: number, n: number): void {
  buf[off] = n & 0xff;
  buf[off + 1] = (n >>> 8) & 0xff;
  buf[off + 2] = (n >>> 16) & 0xff;
  buf[off + 3] = (n >>> 24) & 0xff;
}

// readU32 reads a little-endian u32 at off.
function readU32(buf: Uint8Array, off: number): number {
  const b0 = buf[off] ?? 0;
  const b1 = buf[off + 1] ?? 0;
  const b2 = buf[off + 2] ?? 0;
  const b3 = buf[off + 3] ?? 0;
  return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
}
