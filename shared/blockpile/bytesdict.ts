// BytesDict maps byte strings of any length onto dense indexes.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { ByteOrder, cmpBytes, type OrderLeaf } from "./byteorder.ts";
import { eidChunkBytes } from "./consts.ts";

// u32Max is the largest length or start that fits in one slot.
const u32Max = 0xffffffff;

// eidChunkBytes is the packed bytes one eid chunk holds. Edit it in consts.ts.
export { eidChunkBytes };

// BytesDict assigns each distinct byte string an index.
// The first entry is 0. A repeat keeps its index.
// Entries may differ in length, including empty.
// Iteration yields a view of each entry, in index order.
// The saved form is a length directory, the packed bytes, then the key order.
export class BytesDict implements Iterable<Uint8Array> {
  // buf holds the packed entries. Spare bytes past end are unused.
  #buf: Uint8Array = new Uint8Array(0);
  // off is the start of each entry in buf. The next start, or end, bounds it.
  #off: Uint32Array = new Uint32Array(0);
  // num is how many entries buf holds.
  #num = 0;
  // end is the next free byte in buf.
  #end = 0;
  // order is the index of each entry, sorted by its bytes.
  #order = new ByteOrder();
  // cuts is the entry index where each eid chunk starts.
  #cuts: number[] = [];
  // keyAt reads entry i for the order. The order stores indexes, not copies.
  #keyAt = (i: number): Uint8Array | undefined => this.get(i);

  // num is how many entries the dict holds.
  get num(): number {
    return this.#num;
  }

  // open views each entry in raw and installs order. A missing order is rebuilt.
  // A bad length, a short raw, or a bad index is InvalidMessage. Past a u32 is VarLimitExceeded.
  static open(
    lengths: readonly number[],
    raw: Uint8Array,
    order?: Uint8Array,
  ): ValStat<BytesDict> {
    const [dict, st] = BytesDict.openCuts(lengths, raw);
    if (st !== Status.Success) return err(st);

    // Install the saved key order, or sort one from the entries.
    if (order === undefined) {
      const bst = dict.buildOrder();
      if (bst !== Status.Success) return err(bst);
      return ok(dict);
    }
    const [tree, tst] = ByteOrder.open(order, dict.num);
    if (tst !== Status.Success) return err(tst);
    const ust = dict.useOrder(tree);
    if (ust !== Status.Success) return err(ust);
    return ok(dict);
  }

  // openCuts views each entry in raw and leaves the key order empty.
  static openCuts(
    lengths: readonly number[],
    raw: Uint8Array,
  ): ValStat<BytesDict> {
    const num = lengths.length;
    const off = new Uint32Array(num);
    const cuts: number[] = [];
    let cutAt = 0;
    let p = 0;
    if (num > 0) cuts.push(0);
    for (let i = 0; i < num; i++) {
      const n = lengths[i];
      if (n === undefined || !Number.isInteger(n) || n < 0) {
        return err(Status.InvalidMessage);
      }
      if (n > u32Max || p > u32Max) return err(Status.VarLimitExceeded);
      const next = p + n;
      if (!Number.isSafeInteger(next) || next > raw.length) {
        return err(Status.InvalidMessage);
      }

      // A chunk that already holds bytes closes before the entry that would pass the cap.
      if (i > cutAt) {
        const at = off[cutAt];
        if (at === undefined) return err(Status.InvalidMessage);
        if (p > at && p - at + n > eidChunkBytes) {
          cuts.push(i);
          cutAt = i;
        }
      }
      off[i] = p;
      p = next;
    }
    if (p !== raw.length) return err(Status.InvalidMessage);

    const dict = new BytesDict();
    dict.#buf = raw;
    dict.#off = off;
    dict.#num = num;
    dict.#end = p;
    dict.#cuts = cuts;
    return ok(dict);
  }

  // useOrder installs order. Its index count must match the dict.
  useOrder(order: ByteOrder): Status {
    if (order.num !== this.#num) return Status.InvalidMessage;
    this.#order = order;
    return Status.Success;
  }

  // buildOrder sorts the entries by their bytes and installs that key order.
  buildOrder(): Status {
    const n = this.#num;
    if (n === 0) return Status.Success;
    const idxs = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      if (this.get(i) === undefined) return Status.InvalidMessage;
      idxs[i] = i;
    }

    // Sort, then reject two entries with the same bytes.
    const keyAt = this.#keyAt;
    idxs.sort((a, b) => {
      const x = keyAt(a);
      const y = keyAt(b);
      if (x === undefined || y === undefined) return 0;
      return cmpBytes(x, y);
    });
    for (let i = 1; i < n; i++) {
      const x = keyAt(idxs[i - 1] ?? 0);
      const y = keyAt(idxs[i] ?? 0);
      if (x === undefined || y === undefined) return Status.InvalidMessage;
      if (cmpBytes(x, y) === 0) return Status.InvalidMessage;
    }
    const [tree, st] = ByteOrder.openIndexes(idxs);
    if (st !== Status.Success) return st;
    if (tree === undefined) return Status.InvalidMessage;
    this.#order = tree;
    return Status.Success;
  }

  // len returns the byte length of entry i, or undefined when i is unset.
  len(i: number): number | undefined {
    const span = this.#span(i);
    if (span === undefined) return undefined;
    return span[1] - span[0];
  }

  // idx returns the index of b, or undefined when b is unset.
  idx(b: Uint8Array): number | undefined {
    return this.#order.find(b, this.#keyAt);
  }

  // get returns a view of the entry at index i, or undefined when i is unset.
  // The view aliases buf.
  get(i: number): Uint8Array | undefined {
    const span = this.#span(i);
    if (span === undefined) return undefined;
    return this.#buf.subarray(span[0], span[1]);
  }

  // bytes returns the packed entries. It aliases buf.
  bytes(): Uint8Array {
    return this.#buf.subarray(0, this.#end);
  }

  // keyOrder returns the indexes sorted by entry bytes, as little-endian u32s.
  keyOrder(): Uint8Array {
    return this.#order.indexes();
  }

  // orderLeafCount is how many key-order leaves the dict holds.
  get orderLeafCount(): number {
    return this.#order.leafCount;
  }

  // orderLeafNext is the next leaf id. Issued ids are 0 through this minus 1.
  get orderLeafNext(): number {
    return this.#order.leafNext;
  }

  // orderLeafIds returns leaf ids in key order.
  orderLeafIds(): Uint32Array {
    return this.#order.leafIds();
  }

  // orderLeaves copies leaves whose ids lie in [lo, hi).
  orderLeaves(lo: number, hi: number): OrderLeaf[] {
    return this.#order.leavesBetween(lo, hi);
  }

  // takeOrderDirty returns leaf ids changed since the last take and clears them.
  takeOrderDirty(): number[] {
    return this.#order.takeDirty();
  }

  // keepOrderDirty marks these leaf ids dirty again. A failed save calls it.
  keepOrderDirty(ids: readonly number[]): void {
    this.#order.keepDirty(ids);
  }

  // chunkCount is how many eid chunks the packed entries fill.
  get chunkCount(): number {
    return this.#cuts.length;
  }

  // chunkAt returns the entry index where chunk i starts.
  chunkAt(i: number): number | undefined {
    return this.#cuts[i];
  }

  // chunkOf returns the chunk that holds entry i.
  chunkOf(i: number): number | undefined {
    if (!Number.isInteger(i) || i < 0 || i >= this.#num) return undefined;
    let lo = 0;
    let hi = this.#cuts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      const at = this.#cuts[mid];
      if (at === undefined || at > i) hi = mid - 1;
      else lo = mid;
    }
    return lo;
  }

  // chunkBytes returns a view of the packed bytes in chunk i.
  chunkBytes(i: number): Uint8Array | undefined {
    const lo = this.#cuts[i];
    if (lo === undefined) return undefined;
    const hi = this.#cuts[i + 1] ?? this.#num;
    const a = this.#off[lo];
    const b = hi === this.#num ? this.#end : this.#off[hi];
    if (a === undefined || b === undefined || b < a) return undefined;
    return this.#buf.subarray(a, b);
  }

  // add inserts b and returns its index. A repeat keeps its index. Past a u32 is VarLimitExceeded.
  add(b: Uint8Array): ValStat<number> {
    const n = b.byteLength;

    // Return the index when b is already present.
    const hit = this.#order.find(b, this.#keyAt);
    if (hit !== undefined) return ok(hit);
    if (n > u32Max || this.#end > u32Max - n) {
      return err(Status.VarLimitExceeded);
    }

    // Append a copy of b at the next index.
    const i = this.#num;
    const start = this.#end;
    this.#fitIdx(i + 1);
    this.#fitBuf(start + n);
    this.#buf.set(b, start);
    this.#off[i] = start;
    this.#end = start + n;
    this.#num = i + 1;

    // Index the new entry. A failure drops the append.
    const [stored, st] = this.#order.add(i, b, this.#keyAt);
    if (st !== Status.Success || stored !== i) {
      this.#num = i;
      this.#end = start;
      if (st !== Status.Success) return err(st);
      if (stored === undefined) return err(Status.InvalidMessage);
      return ok(stored);
    }
    this.#keepChunk(i, n);
    return ok(i);
  }

  // keepChunk starts a new chunk when entry i would pass eidChunkBytes.
  #keepChunk(i: number, n: number) {
    if (this.#num === 1) {
      this.#cuts = [0];
      return;
    }
    const start = this.#cuts[this.#cuts.length - 1];
    const from = this.#off[i];
    if (start === undefined || from === undefined) return;
    const at = this.#off[start];
    if (at === undefined) return;

    // No packed bytes yet, so this entry stays in the chunk. A long entry stays whole.
    if (from > at && from - at + n > eidChunkBytes) this.#cuts.push(i);
  }

  // [Symbol.iterator] yields a view of each entry in index order.
  *[Symbol.iterator](): IterableIterator<Uint8Array> {
    for (let i = 0; i < this.#num; i++) {
      const span = this.#span(i);
      if (span === undefined) continue;
      yield this.#buf.subarray(span[0], span[1]);
    }
  }

  // span returns the start and end of entry i, or undefined when i is unset.
  #span(i: number): [number, number] | undefined {
    if (!Number.isInteger(i) || i < 0 || i >= this.#num) return undefined;
    const start = this.#off[i];
    const end = i + 1 === this.#num ? this.#end : this.#off[i + 1];
    if (start === undefined || end === undefined) return undefined;
    return [start, end];
  }

  // fitIdx grows the start table so it can hold num entries.
  #fitIdx(num: number) {
    if (this.#off.length >= num) return;
    let cap = this.#off.length === 0 ? 2 : this.#off.length;
    while (cap < num) cap *= 2;
    const off = new Uint32Array(cap);
    off.set(this.#off.subarray(0, this.#num));
    this.#off = off;
  }

  // fitBuf grows buf so it can hold need bytes.
  #fitBuf(need: number) {
    if (this.#buf.length >= need) return;
    let cap = this.#buf.length === 0 ? Math.max(need, 16) : this.#buf.length;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.#buf.subarray(0, this.#end));
    this.#buf = next;
  }
}
