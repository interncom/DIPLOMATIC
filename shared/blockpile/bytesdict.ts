// BytesDict maps byte strings of any length onto dense indexes.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { ByteOrder } from "./byteorder.ts";

// u32Max is the largest length or start that fits in one slot.
const u32Max = 0xffffffff;

// BytesDict assigns each distinct byte string an index.
// The first entry is 0. A repeat keeps its index.
// Entries may differ in length, including empty.
// Iteration yields a view of each entry, in index order.
// The saved form is a length directory, the packed bytes, then the key order.
export class BytesDict implements Iterable<Uint8Array> {
  // buf holds the packed entries. Spare bytes past end are unused.
  #buf: Uint8Array = new Uint8Array(0);
  // off is the start of each entry in buf.
  #off: Uint32Array = new Uint32Array(0);
  // lens is the byte length of each entry.
  #lens: Uint32Array = new Uint32Array(0);
  // num is how many entries buf holds.
  #num = 0;
  // end is the next free byte in buf.
  #end = 0;
  // order is the index of each entry, sorted by its bytes.
  #order = new ByteOrder();
  // keyAt reads entry i for the order. The order stores indexes, not copies.
  #keyAt = (i: number): Uint8Array | undefined => this.get(i);

  // num is how many entries the dict holds.
  get num(): number {
    return this.#num;
  }

  // open views each entry in raw and installs order, the key order as little-endian u32s.
  // A bad length, a short raw, or a bad index is InvalidMessage. Past a u32 is VarLimitExceeded.
  static open(
    lengths: readonly number[],
    raw: Uint8Array,
    order: Uint8Array,
  ): ValStat<BytesDict> {
    const num = lengths.length;
    const off = new Uint32Array(num);
    const lens = new Uint32Array(num);
    let p = 0;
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
      off[i] = p;
      lens[i] = n;
      p = next;
    }
    if (p !== raw.length) return err(Status.InvalidMessage);

    const dict = new BytesDict();
    dict.#buf = raw;
    dict.#off = off;
    dict.#lens = lens;
    dict.#num = num;
    dict.#end = p;

    // Install the saved key order.
    const [tree, tst] = ByteOrder.open(order, num);
    if (tst !== Status.Success) return err(tst);
    if (tree === undefined) return err(Status.InvalidMessage);
    dict.#order = tree;
    return ok(dict);
  }

  // len returns the byte length of entry i, or undefined when i is unset.
  len(i: number): number | undefined {
    if (!Number.isInteger(i) || i < 0 || i >= this.#num) return undefined;
    return this.#lens[i];
  }

  // idx returns the index of b, or undefined when b is unset.
  idx(b: Uint8Array): number | undefined {
    return this.#order.find(b, this.#keyAt);
  }

  // get returns a view of the entry at index i, or undefined when i is unset.
  // The view aliases buf.
  get(i: number): Uint8Array | undefined {
    if (!Number.isInteger(i) || i < 0 || i >= this.#num) return undefined;
    const start = this.#off[i];
    const n = this.#lens[i];
    if (start === undefined || n === undefined) return undefined;
    return this.#buf.subarray(start, start + n);
  }

  // bytes returns the packed entries. It aliases buf.
  bytes(): Uint8Array {
    return this.#buf.subarray(0, this.#end);
  }

  // keyOrder returns the indexes sorted by entry bytes, as little-endian u32s.
  keyOrder(): Uint8Array {
    return this.#order.indexes();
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
    this.#lens[i] = n;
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
    return ok(i);
  }

  // [Symbol.iterator] yields a view of each entry in index order.
  *[Symbol.iterator](): IterableIterator<Uint8Array> {
    for (let i = 0; i < this.#num; i++) {
      const start = this.#off[i];
      const n = this.#lens[i];
      if (start === undefined || n === undefined) continue;
      yield this.#buf.subarray(start, start + n);
    }
  }

  // fitIdx grows the start and length tables so they can hold num entries.
  #fitIdx(num: number) {
    if (this.#off.length >= num) return;
    let cap = this.#off.length === 0 ? 2 : this.#off.length;
    while (cap < num) cap *= 2;
    const off = new Uint32Array(cap);
    const lens = new Uint32Array(cap);
    off.set(this.#off.subarray(0, this.#num));
    lens.set(this.#lens.subarray(0, this.#num));
    this.#off = off;
    this.#lens = lens;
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
