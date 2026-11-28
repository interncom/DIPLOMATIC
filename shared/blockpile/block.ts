// Block is a soft-limited list of byte entries.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";

// blockEntryMaxNum is the most entries one block holds.
export const blockEntryMaxNum = 16_384;

// blockSoftMaxLen is the default soft cap, 16KB, where secretbox load flattens.
export const blockSoftMaxLen = 16_384;

// Block holds byte entries. A zero-length entry is a tombstone at that index.
export class Block {
  // entries is each entry. A slot may alias bytes passed in or opened from.
  #entries: Uint8Array[] = [];
  // len is the sum of entry byte lengths.
  #len = 0;

  // constructor sets soft, the soft cap on entry bytes, and maxEntries, the most entries.
  constructor(
    readonly soft: number = blockSoftMaxLen,
    readonly maxEntries: number = blockEntryMaxNum,
  ) {}

  // num is how many entries the block holds.
  get num(): number {
    return this.#entries.length;
  }

  // open views each entry in raw. lengths is each entry's byte length, in order.
  // open returns VarLimitExceeded when lengths is longer than maxEntries.
  static open(
    lengths: readonly number[],
    raw: Uint8Array,
    soft: number = blockSoftMaxLen,
    maxEntries: number = blockEntryMaxNum,
  ): ValStat<Block> {
    if (lengths.length > maxEntries) return err(Status.VarLimitExceeded);

    // Walk lengths and view each entry at the running offset.
    const entries: Uint8Array[] = [];
    let off = 0;
    for (let i = 0; i < lengths.length; i++) {
      const n = lengths[i];
      if (n === undefined || !Number.isInteger(n) || n < 0) {
        return err(Status.InvalidMessage);
      }
      const next = off + n;
      if (!Number.isSafeInteger(next) || next > raw.length) {
        return err(Status.InvalidMessage);
      }
      entries.push(raw.subarray(off, next));
      off = next;
    }
    if (off !== raw.length) return err(Status.InvalidMessage);

    const block = new Block(soft, maxEntries);
    block.#entries = entries;
    block.#len = off;
    return ok(block);
  }

  // get returns entry i, or undefined when i is unset.
  get(i: number): Uint8Array | undefined {
    if (!Number.isInteger(i) || i < 0 || i >= this.#entries.length) {
      return undefined;
    }
    return this.#entries[i];
  }

  // [Symbol.iterator] yields each entry in index order.
  *[Symbol.iterator](): IterableIterator<Uint8Array> {
    yield* this.#entries;
  }

  // append stores bytes at the end and returns its index. A full block is VarLimitExceeded.
  append(bytes: Uint8Array): ValStat<number> {
    if (this.#entries.length >= this.maxEntries) {
      return err(Status.VarLimitExceeded);
    }

    // bytes stays as given. A later write shows through.
    const i = this.#entries.length;
    this.#entries.push(bytes);
    this.#len += bytes.byteLength;
    return ok(i);
  }

  // modify replaces entry i with bytes and returns i. A missing i is OutOfBounds.
  modify(i: number, bytes: Uint8Array): ValStat<number> {
    if (!Number.isInteger(i) || i < 0 || i >= this.#entries.length) {
      return err(Status.OutOfBounds);
    }
    const prev = this.#entries[i];
    if (prev === undefined) return err(Status.InternalError);

    // A larger entry may pass soft. It stays at i.
    this.#len += bytes.byteLength - prev.byteLength;
    this.#entries[i] = bytes;
    return ok(i);
  }

  // full reports whether entry bytes have reached soft.
  full(): boolean {
    return this.#len >= this.soft;
  }
}
