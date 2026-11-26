// BytesDict maps fixed-width byte strings onto dense indexes.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";

// latin1 turns each byte into one character, for map keys.
const latin1 = new TextDecoder("latin1");

// byteKey means the map key for these bytes.
function byteKey(b: Uint8Array): string {
  return latin1.decode(b);
}

// BytesDict assigns each distinct byte string an index.
// The first entry is 0. A repeat keeps its index.
// width is the byte length of one entry. EIDs are 16.
// Iteration yields a view of each entry, in index order.
// The saved form is the packed entries. The reverse map is built in memory.
export class BytesDict implements Iterable<Uint8Array> {
  // buf holds the packed entries. Spare bytes past num are unused.
  #buf: Uint8Array;
  // num is how many entries buf holds.
  #num = 0;
  // byBytes means the index of each entry.
  #byBytes = new Map<string, number>();

  // constructor sets width, the byte length of one entry.
  constructor(readonly width: number) {
    this.#buf = new Uint8Array(0);
  }

  // open builds a dict from packed entries and keeps raw as that storage.
  // A length that is not a multiple of width, or a duplicate, is InvalidMessage.
  static open(width: number, raw: Uint8Array): ValStat<BytesDict> {
    if (width < 1) return err(Status.InvalidParam);
    if (raw.byteLength % width !== 0) return err(Status.InvalidMessage);

    // Index each entry. One latin1 string covers the whole buffer.
    const num = raw.byteLength / width;
    const all = latin1.decode(raw);
    const byBytes = new Map<string, number>();
    for (let i = 0; i < num; i++) {
      const key = all.substring(i * width, (i + 1) * width);
      if (byBytes.get(key) !== undefined) return err(Status.InvalidMessage);
      byBytes.set(key, i);
    }

    const dict = new BytesDict(width);
    dict.#buf = raw;
    dict.#num = num;
    dict.#byBytes = byBytes;
    return ok(dict);
  }

  // idx returns the index of b, or undefined when b is unset.
  // A length other than width is unset.
  idx(b: Uint8Array): number | undefined {
    if (b.byteLength !== this.width) return undefined;
    return this.#byBytes.get(byteKey(b));
  }

  // get returns a view of the entry at index i, or undefined when i is unset.
  // The view aliases buf.
  get(i: number): Uint8Array | undefined {
    if (!Number.isInteger(i) || i < 0 || i >= this.#num) return undefined;
    const off = i * this.width;
    return this.#buf.subarray(off, off + this.width);
  }

  // bytes returns the packed entries. It aliases buf.
  bytes(): Uint8Array {
    return this.#buf.subarray(0, this.#num * this.width);
  }

  // add inserts b and returns its index.
  // add returns the existing index when b is already present.
  // add returns undefined when b is not width bytes.
  add(b: Uint8Array): number | undefined {
    if (b.byteLength !== this.width) return undefined;
    const key = byteKey(b);

    // Return the index when b is already present.
    const hit = this.#byBytes.get(key);
    if (hit !== undefined) return hit;

    // Append a copy of b at the next index.
    const i = this.#num;
    const off = i * this.width;
    this.#fit(off + this.width);
    this.#buf.set(b, off);
    this.#byBytes.set(key, i);
    this.#num = i + 1;
    return i;
  }

  // [Symbol.iterator] yields a view of each entry in index order.
  *[Symbol.iterator](): IterableIterator<Uint8Array> {
    for (let i = 0; i < this.#num; i++) {
      const off = i * this.width;
      yield this.#buf.subarray(off, off + this.width);
    }
  }

  // fit grows buf so it can hold need bytes.
  #fit(need: number) {
    if (this.#buf.length >= need) return;
    let cap = this.#buf.length === 0 ? this.width : this.#buf.length;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.#buf.subarray(0, this.#num * this.width));
    this.#buf = next;
  }
}
