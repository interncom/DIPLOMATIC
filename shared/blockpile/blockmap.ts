// BlockMap assigns each eid index to a body block.

import { GrowU32 } from "./growu32.ts";

// BlockCoords is [block, entry].
export type BlockCoords = [block: number, entry: number];

// BlockMap maps each eid index to the block and slot that hold it.
export class BlockMap {
  // slot is block, entry, block, entry, ... Spare entries past num are unused.
  #slot = new GrowU32();
  // num is how many eid indexes are placed.
  #num = 0;
  // blocks is how many length directories have been loaded.
  #blocks = 0;

  // load records the next block. lengths is each entry's byte length, in order.
  load(lengths: readonly number[]): number | undefined {
    for (let i = 0; i < lengths.length; i++) {
      const n = lengths[i];
      if (n === undefined || !Number.isInteger(n) || n < 0) return undefined;
    }

    // Each length is the next eid index in this block.
    const block = this.#blocks;
    for (let entry = 0; entry < lengths.length; entry++) {
      this.#put(block, entry);
    }
    this.#blocks++;
    return block;
  }

  // get returns BlockCoords for idx, or undefined when idx is unset.
  get(idx: number): BlockCoords | undefined {
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.#num) return undefined;
    const at = idx * 2;
    const block = this.#slot.at(at);
    const entry = this.#slot.at(at + 1);
    if (block === undefined || entry === undefined) return undefined;
    return [block, entry];
  }

  // put appends idx as block, entry.
  #put(block: number, entry: number) {
    const at = this.#num * 2;
    this.#slot.set(at, block);
    this.#slot.set(at + 1, entry);
    this.#num++;
  }
}
