// ByteOrder is a sorted index of packed byte strings.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { putU32, readU32 } from "./bytes.ts";

// byteOrderCap is how many indexes one leaf holds before it splits.
export const byteOrderCap = 1024;

// OrderLeaf is one leaf's id and its indexes, in key order within the leaf.
export type OrderLeaf = {
  id: number;
  idxs: Uint32Array;
};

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

// Leaf is one sorted run of indexes. id stays put when the leaf splits.
class Leaf {
  n = 0;
  id = 0;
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
  #byId: Leaf[] = [];
  #next = 0;
  #dirty = new Set<number>();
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
      this.#mint(leaf);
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
      this.#dirty.add(leaf.id);
      return ok(idx);
    }

    // Split a full leaf, then put the key in the half that owns it.
    const right = split(leaf, this.#cap);
    if (right === undefined) return err(Status.InvalidMessage);
    this.#mint(right);
    this.#dirty.add(leaf.id);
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

  // leafCount is how many leaves the order holds.
  get leafCount(): number {
    return this.#leaves.length;
  }

  // leafNext is the next leaf id. Issued ids are 0 through leafNext - 1.
  get leafNext(): number {
    return this.#next;
  }

  // leafIds returns leaf ids in key order.
  leafIds(): Uint32Array {
    const ids = new Uint32Array(this.#leaves.length);
    for (let i = 0; i < this.#leaves.length; i++) {
      const leaf = this.#leaves[i];
      if (leaf === undefined) continue;
      ids[i] = leaf.id;
    }
    return ids;
  }

  // leavesBetween copies leaves whose ids lie in [lo, hi).
  leavesBetween(lo: number, hi: number): OrderLeaf[] {
    const out: OrderLeaf[] = [];
    const end = hi < this.#byId.length ? hi : this.#byId.length;
    for (let id = lo; id < end; id++) {
      const leaf = this.#byId[id];
      if (leaf === undefined) continue;
      const idxs = new Uint32Array(leaf.n);
      for (let k = 0; k < leaf.n; k++) idxs[k] = leaf.idx[k] ?? 0;
      out.push({ id, idxs });
    }
    return out;
  }

  // takeDirty returns leaf ids changed since the last take and clears them.
  takeDirty(): number[] {
    const xs = [...this.#dirty];
    xs.sort((a, b) => a - b);
    this.#dirty.clear();
    return xs;
  }

  // keepDirty marks these leaf ids dirty again. A failed save calls it.
  keepDirty(ids: readonly number[]): void {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (id === undefined) continue;
      this.#dirty.add(id);
    }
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
    return ByteOrder.openIndexes(idxs, cap);
  }

  // openIndexes packs idxs into leaves. idxs is key order, one each of 0..length-1.
  // A hole or a repeated index is InvalidMessage. The key order is trusted.
  static openIndexes(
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
      order.#mint(leaf);
      order.#leaves.push(leaf);
    }
    order.#num = num;
    return ok(order);
  }

  // openLeaves installs parts in directory order. A bad leaf is InvalidMessage.
  static openLeaves(
    parts: readonly OrderLeaf[],
    ids: Uint32Array,
    cap?: number,
  ): ValStat<ByteOrder> {
    const order = new ByteOrder(cap);
    const nLeaves = ids.length;
    if (parts.length !== nLeaves) return err(Status.InvalidMessage);
    if (nLeaves === 0) return ok(order);

    // Each directory id once, and each id is one of 0 .. nLeaves-1.
    const dirSeen = new Uint8Array(nLeaves);
    for (let i = 0; i < nLeaves; i++) {
      const id = ids[i];
      if (id === undefined || id >= nLeaves || dirSeen[id] !== 0) {
        return err(Status.InvalidMessage);
      }
      dirSeen[id] = 1;
    }

    // Park each part by id. A repeat or a leaf past cap is InvalidMessage.
    const byId: (OrderLeaf | undefined)[] = new Array(nLeaves);
    let num = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part === undefined) return err(Status.InvalidMessage);
      if (!Number.isInteger(part.id) || part.id < 0 || part.id >= nLeaves) {
        return err(Status.InvalidMessage);
      }
      if (byId[part.id] !== undefined) return err(Status.InvalidMessage);
      const n = part.idxs.length;
      if (n < 1 || n > order.#cap) return err(Status.InvalidMessage);
      byId[part.id] = part;
      num += n;
    }
    if (num === 0) return err(Status.InvalidMessage);

    // Install in directory order. Each index once.
    const seen = new Uint8Array(num);
    for (let i = 0; i < nLeaves; i++) {
      const id = ids[i];
      if (id === undefined) return err(Status.InvalidMessage);
      const part = byId[id];
      if (part === undefined) return err(Status.InvalidMessage);
      const leaf = new Leaf(order.#cap);
      leaf.id = id;
      leaf.n = part.idxs.length;
      for (let k = 0; k < part.idxs.length; k++) {
        const idx = part.idxs[k];
        if (idx === undefined || idx >= num || seen[idx] !== 0) {
          return err(Status.InvalidMessage);
        }
        seen[idx] = 1;
        leaf.idx[k] = idx;
      }
      order.#leaves.push(leaf);
      order.#byId[id] = leaf;
    }
    for (let i = 0; i < num; i++) {
      if (seen[i] !== 1) return err(Status.InvalidMessage);
    }
    order.#num = num;
    order.#next = nLeaves;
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

  // mint gives leaf its id and marks that id dirty.
  #mint(leaf: Leaf): void {
    const id = this.#next;
    this.#next = id + 1;
    leaf.id = id;
    this.#byId[id] = leaf;
    this.#dirty.add(id);
  }
}
