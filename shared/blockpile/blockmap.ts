// BlockMap assigns each eid index to a body block.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { putU32, readU32 } from "./bytes.ts";
import { tagMapEntMaxNum } from "./consts.ts";

// unsetBlock marks an eid index that has no body yet.
const unsetBlock = 0xffffffff;

// BlockCoords is [block, entry].
export type BlockCoords = [block: number, entry: number];

// BlockMap maps each eid index to the block and slot that hold it.
export class BlockMap {
  // slot is block, entry, block, entry, ... Spare entries past num are unused.
  #slot: Uint32Array;
  // num is how many eid indexes are placed.
  #num = 0;
  // blocks is how many length directories have been loaded.
  #blocks = 0;

  // constructor allocates size slots. The default is 1024.
  constructor(size: number = 1024) {
    this.#slot = new Uint32Array(size);
  }

  // load records the next block. lengths is each entry's byte length, in order.
  // A bad length is InvalidMessage.
  load(lengths: readonly number[]): ValStat<number> {
    for (let i = 0; i < lengths.length; i++) {
      const n = lengths[i];
      if (n === undefined || !Number.isInteger(n) || n < 0) {
        return err(Status.InvalidMessage);
      }
    }

    // Write this block's pairs straight into slot.
    const block = this.#blocks;
    const n = lengths.length;
    this.#fit(this.#num + n);
    for (let entry = 0; entry < n; entry++) {
      const at = (this.#num + entry) * 2;
      this.#slot[at] = block;
      this.#slot[at + 1] = entry;
    }
    this.#num += n;
    this.#blocks++;
    return ok(block);
  }

  // place records idx at block, entry.
  // Bad coords, or an index that already has a body, are InvalidParam.
  // Indexes skipped up to idx stay unset.
  place(idx: number, block: number, entry: number): ValStat<number> {
    if (!Number.isInteger(idx) || idx < 0 || idx > unsetBlock) {
      return err(Status.InvalidParam);
    }
    if (!Number.isInteger(block) || block < 0 || block >= unsetBlock) {
      return err(Status.InvalidParam);
    }
    if (!Number.isInteger(entry) || entry < 0 || entry > unsetBlock) {
      return err(Status.InvalidParam);
    }

    // A placed index keeps its coords.
    this.#fit(idx + 1);
    if (idx < this.#num) {
      const prev = this.#slot[idx * 2];
      if (prev !== unsetBlock) return err(Status.InvalidParam);
      this.#slot[idx * 2] = block;
      this.#slot[idx * 2 + 1] = entry;
      return ok(idx);
    }

    // Fill the hole so a later get does not read zeros as block 0.
    for (let i = this.#num; i < idx; i++) {
      this.#slot[i * 2] = unsetBlock;
      this.#slot[i * 2 + 1] = 0;
    }
    this.#slot[idx * 2] = block;
    this.#slot[idx * 2 + 1] = entry;
    this.#num = idx + 1;
    return ok(idx);
  }

  // bytes returns the saved form: a little-endian block count, then each pair.
  bytes(): Uint8Array {
    // An unset index is 0xffffffff.
    const raw = new Uint8Array(4 + this.#num * 8);
    putU32(raw, 0, this.#blocks);
    for (let i = 0; i < this.#num; i++) {
      const off = 4 + i * 8;
      putU32(raw, off, this.#slot[i * 2] ?? 0);
      putU32(raw, off + 4, this.#slot[i * 2 + 1] ?? 0);
    }
    return raw;
  }

  // open builds a map from the saved form bytes returns.
  static open(raw: Uint8Array): ValStat<BlockMap> {
    // A short file or a bad length is InvalidMessage.
    if (raw.byteLength < 4 || (raw.byteLength - 4) % 8 !== 0) {
      return err(Status.InvalidMessage);
    }
    const blocks = readU32(raw, 0);
    const num = (raw.byteLength - 4) / 8;
    if (blocks > tagMapEntMaxNum || num > tagMapEntMaxNum) {
      return err(Status.VarLimitExceeded);
    }

    // Copy each pair. Spare slots past num stay unused.
    const map = new BlockMap(num * 2);
    map.#blocks = blocks;
    map.#num = num;
    for (let i = 0; i < num; i++) {
      const off = 4 + i * 8;
      map.#slot[i * 2] = readU32(raw, off);
      map.#slot[i * 2 + 1] = readU32(raw, off + 4);
    }
    return ok(map);
  }

  // blockHi returns the highest block index stored, or undefined when none are set.
  blockHi(): number | undefined {
    // An unset index is 0xffffffff and is not a block.
    let hi: number | undefined;
    for (let i = 0; i < this.#num; i++) {
      const block = this.#slot[i * 2];
      if (block === undefined || block === unsetBlock) continue;
      if (hi === undefined || block > hi) hi = block;
    }
    return hi;
  }

  // get returns BlockCoords for idx, or undefined when idx is unset.
  get(idx: number): BlockCoords | undefined {
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.#num) return undefined;
    const at = idx * 2;
    const block = this.#slot[at];
    const entry = this.#slot[at + 1];
    if (block === undefined || entry === undefined || block === unsetBlock) {
      return undefined;
    }
    return [block, entry];
  }

  // fit doubles slot until it can hold num pairs.
  #fit(num: number) {
    const need = num * 2;
    if (this.#slot.length >= need) return;
    let cap = this.#slot.length === 0 ? 2 : this.#slot.length;
    while (cap < need) cap *= 2;
    const next = new Uint32Array(cap);
    next.set(this.#slot);
    this.#slot = next;
  }
}
