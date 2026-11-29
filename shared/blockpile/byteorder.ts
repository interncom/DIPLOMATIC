// ByteOrder is a sorted index of packed byte strings.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { putU32, readU32 } from "./bytes.ts";

// byteOrderCap is how many indexes one leaf holds before it splits.
export const byteOrderCap = 1024;

// KeyAt reads the bytes stored at index i.
export type KeyAt = (i: number) => Uint8Array | undefined;

// cmpBytes compares a and b as unsigned bytes.
// A shared prefix leaves the shorter one first.
export function cmpBytes(a: Uint8Array, b: Uint8Array): number {
  const n = a.length < b.length ? a.length : b.length;
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

// Leaf is one sorted run of indexes.
class Leaf {
  n = 0;
  idx: Uint32Array;

  // constructor allocates room for cap indexes.
  constructor(cap: number) {
    this.idx = new Uint32Array(cap);
  }
}

// readIdxs reads num little-endian u32s.
// A bad num or a length other than num * 4 is InvalidMessage.
function readIdxs(raw: Uint8Array, num: number): ValStat<Uint32Array> {
  if (!Number.isInteger(num) || num < 0) return err(Status.InvalidMessage);
  if (raw.byteLength !== num * 4) return err(Status.InvalidMessage);
  const idxs = new Uint32Array(num);
  for (let i = 0; i < num; i++) idxs[i] = readU32(raw, i * 4);
  return ok(idxs);
}

// seek finds key in leaf. The first number is the stored index, or -1 when absent.
// The second is where an absent key would sit. Undefined means a stored index has no bytes.
function seek(
  leaf: Leaf,
  key: Uint8Array,
  keyAt: KeyAt,
): [number, number] | undefined {
  let lo = 0;
  let hi = leaf.n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const stored = leaf.idx[mid];
    if (stored === undefined) return undefined;
    const got = keyAt(stored);
    if (got === undefined) return undefined;
    const c = cmpBytes(key, got);
    if (c === 0) return [stored, mid];
    if (c > 0) lo = mid + 1;
    else hi = mid;
  }
  return [-1, lo];
}

// insertAt puts idx at at and shifts the tail right.
function insertAt(leaf: Leaf, at: number, idx: number): boolean {
  for (let i = leaf.n; i > at; i--) {
    const prev = leaf.idx[i - 1];
    if (prev === undefined) return false;
    leaf.idx[i] = prev;
  }
  leaf.idx[at] = idx;
  leaf.n++;
  return true;
}

// split cuts leaf in half and returns the right half.
function split(leaf: Leaf, cap: number): Leaf | undefined {
  const mid = leaf.n >>> 1;
  if (mid === 0 || mid >= leaf.n) return undefined;
  const right = new Leaf(cap);
  right.idx.set(leaf.idx.subarray(mid, leaf.n));
  right.n = leaf.n - mid;
  leaf.n = mid;
  return right;
}

// ByteOrder maps byte strings to indexes.
// Each leaf is a sorted run of indexes into the caller's bytes.
// A full leaf splits in half. Search compares through keyAt.
export class ByteOrder {
  #cap: number;
  #leaves: Leaf[] = [];
  #num = 0;

  // constructor sets how many indexes a leaf holds before it splits.
  // A cap below 2 uses byteOrderCap, so a split always frees a slot.
  constructor(cap: number = byteOrderCap) {
    this.#cap = Number.isInteger(cap) && cap >= 2 ? cap : byteOrderCap;
  }

  // num is how many indexes the order holds.
  get num(): number {
    return this.#num;
  }

  // find returns the index of key, or undefined when key is absent.
  find(key: Uint8Array, keyAt: KeyAt): number | undefined {
    if (this.#leaves.length === 0) return undefined;
    const at = this.#findLeaf(key, keyAt);
    if (at === undefined) return undefined;
    const leaf = this.#leaves[at];
    if (leaf === undefined) return undefined;
    const found = seek(leaf, key, keyAt);
    if (found === undefined) return undefined;
    const [hit] = found;
    return hit >= 0 ? hit : undefined;
  }

  // add inserts idx for key. idx is the index whose bytes are key.
  // A repeat returns the stored index and leaves the order. A bad idx is InvalidParam.
  add(idx: number, key: Uint8Array, keyAt: KeyAt): ValStat<number> {
    if (!Number.isInteger(idx) || idx < 0) return err(Status.InvalidParam);

    // The first key starts the only leaf.
    if (this.#leaves.length === 0) {
      const leaf = new Leaf(this.#cap);
      leaf.idx[0] = idx;
      leaf.n = 1;
      this.#leaves.push(leaf);
      this.#num = 1;
      return ok(idx);
    }

    const at = this.#findLeaf(key, keyAt);
    if (at === undefined) return err(Status.InvalidMessage);
    const leaf = this.#leaves[at];
    if (leaf === undefined) return err(Status.InvalidMessage);
    const found = seek(leaf, key, keyAt);
    if (found === undefined) return err(Status.InvalidMessage);
    const [hit, pos] = found;
    if (hit >= 0) return ok(hit);

    // A leaf with room takes the key in place.
    if (leaf.n < this.#cap) {
      if (!insertAt(leaf, pos, idx)) return err(Status.InvalidMessage);
      this.#num++;
      return ok(idx);
    }

    // Split a full leaf, then put the key in the half that owns it.
    const right = split(leaf, this.#cap);
    if (right === undefined) return err(Status.InvalidMessage);
    this.#leaves.splice(at + 1, 0, right);
    const endIdx = leaf.idx[leaf.n - 1];
    if (endIdx === undefined) return err(Status.InvalidMessage);
    const endKey = keyAt(endIdx);
    if (endKey === undefined) return err(Status.InvalidMessage);
    const dest = cmpBytes(key, endKey) < 0 ? leaf : right;
    const again = seek(dest, key, keyAt);
    if (again === undefined) return err(Status.InvalidMessage);
    const [againHit, againPos] = again;
    if (againHit >= 0) return ok(againHit);
    if (!insertAt(dest, againPos, idx)) return err(Status.InvalidMessage);
    this.#num++;
    return ok(idx);
  }

  // indexes returns the key order as little-endian u32s.
  indexes(): Uint8Array {
    const raw = new Uint8Array(this.#num * 4);
    let p = 0;
    for (let b = 0; b < this.#leaves.length; b++) {
      const leaf = this.#leaves[b];
      if (leaf === undefined) continue;
      for (let i = 0; i < leaf.n; i++) {
        putU32(raw, p, leaf.idx[i] ?? 0);
        p += 4;
      }
    }
    return raw;
  }

  // open reads num little-endian u32s and packs them into leaves.
  // The key order is trusted. A bad length is InvalidMessage.
  static open(
    raw: Uint8Array,
    num: number,
    cap?: number,
  ): ValStat<ByteOrder> {
    const [idxs, st] = readIdxs(raw, num);
    if (st !== Status.Success) return err(st);
    if (idxs === undefined) return err(Status.InvalidMessage);
    return ByteOrder.#openIndexes(idxs, cap);
  }

  // openIndexes packs idxs into leaves. idxs is key order, one each of 0..length-1.
  // A hole or a repeated index is InvalidMessage. The key order is trusted.
  static #openIndexes(
    idxs: Uint32Array,
    cap?: number,
  ): ValStat<ByteOrder> {
    const order = new ByteOrder(cap);
    const num = idxs.length;
    if (num === 0) return ok(order);

    // Each index once. A saved order is not compared against the keys.
    const seen = new Uint8Array(num);
    for (let p = 0; p < num; p++) {
      const idx = idxs[p];
      if (idx === undefined || idx >= num || seen[idx] !== 0) {
        return err(Status.InvalidMessage);
      }
      seen[idx] = 1;
    }

    // Pack full leaves. The last leaf holds the remainder.
    const width = order.#cap;
    for (let start = 0; start < num; start += width) {
      const n = Math.min(width, num - start);
      const leaf = new Leaf(width);
      leaf.idx.set(idxs.subarray(start, start + n));
      leaf.n = n;
      order.#leaves.push(leaf);
    }
    order.#num = num;
    return ok(order);
  }

  // findLeaf returns the leaf whose end key is the first end at or past key.
  // A key past every end belongs in the last leaf. Undefined means an end has no bytes.
  #findLeaf(key: Uint8Array, keyAt: KeyAt): number | undefined {
    let lo = 0;
    let hi = this.#leaves.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const leaf = this.#leaves[mid];
      if (leaf === undefined || leaf.n === 0) return undefined;
      const end = leaf.idx[leaf.n - 1];
      if (end === undefined) return undefined;
      const got = keyAt(end);
      if (got === undefined) return undefined;
      if (cmpBytes(key, got) <= 0) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }
}
