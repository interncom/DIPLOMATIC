// Block is a soft-limited list of byte entries.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";

// blockEntryMaxNum is the most entries one block holds.
export const blockEntryMaxNum = 16_384;

// blockSoftMaxLen is the default soft cap, 16KB, where secretbox load flattens.
export const blockSoftMaxLen = 16_384;

// Block holds byte entries. A zero-length entry keeps its index and stores nothing.
export class Block {
  // entries holds each entry's bytes. A zero-length slot is undefined.
  #entries: (Uint8Array | undefined)[] = [];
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

    // Walk lengths. A 0 stores no view.
    const entries: (Uint8Array | undefined)[] = [];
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
      if (n === 0) entries.push(undefined);
      else entries.push(raw.subarray(off, next));
      off = next;
    }
    if (off !== raw.length) return err(Status.InvalidMessage);

    const block = new Block(soft, maxEntries);
    block.#entries = entries;
    block.#len = off;
    return ok(block);
  }

  // len returns the byte length of entry i, or undefined when i is unset.
  len(i: number): number | undefined {
    if (!Number.isInteger(i) || i < 0 || i >= this.#entries.length) {
      return undefined;
    }
    return this.#entries[i]?.byteLength ?? 0;
  }

  // get returns entry i, or undefined when i is unset or the entry is empty.
  get(i: number): Uint8Array | undefined {
    if (!Number.isInteger(i) || i < 0 || i >= this.#entries.length) {
      return undefined;
    }
    return this.#entries[i];
  }

  // [Symbol.iterator] yields each entry in order. A zero-length entry is undefined.
  *[Symbol.iterator](): IterableIterator<Uint8Array | undefined> {
    yield* this.#entries;
  }

  // append stores bytes at the end and returns that index. No bytes is length 0.
  append(bytes?: Uint8Array): ValStat<number> {
    if (this.#entries.length >= this.maxEntries) {
      return err(Status.VarLimitExceeded);
    }

    // A non-empty buffer stays as given. A later write shows through.
    const i = this.#entries.length;
    if (bytes === undefined || bytes.byteLength === 0) {
      this.#entries.push(undefined);
    } else {
      this.#entries.push(bytes);
      this.#len += bytes.byteLength;
    }
    return ok(i);
  }

  // modify replaces entry i. No bytes clears it. A missing i is OutOfBounds.
  modify(i: number, bytes?: Uint8Array): ValStat<number> {
    if (!Number.isInteger(i) || i < 0 || i >= this.#entries.length) {
      return err(Status.OutOfBounds);
    }
    const prev = this.#entries[i]?.byteLength ?? 0;
    const next = bytes === undefined || bytes.byteLength === 0
      ? undefined
      : bytes;

    // A larger entry may pass soft. It stays at i.
    this.#len += (next?.byteLength ?? 0) - prev;
    this.#entries[i] = next;
    return ok(i);
  }

  // full reports whether entry bytes have reached soft.
  full(): boolean {
    return this.#len >= this.soft;
  }
}
