// BlockMap records how many eid indexes each body block holds.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { putU32, readU32 } from "./bytes.ts";
import { tagMapEntMaxNum } from "./consts.ts";

// BlockCoords is [block, entry].
export type BlockCoords = [block: number, entry: number];

// BlockMap maps an eid index to a block by prefix sums of per-block counts.
export class BlockMap {
  // sum[b] is how many eid indexes sit in blocks 0 through b.
  #sum: Uint32Array;
  // blocks is how many counts sum holds.
  #blocks = 0;
  // num is how many eid indexes are placed.
  #num = 0;

  // constructor allocates size block counts. The default is 1024.
  constructor(size: number = 1024) {
    this.#sum = new Uint32Array(size);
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
    return this.#push(lengths.length);
  }

  // place records the next eid index at block, entry. A hole is InvalidParam.
  place(idx: number, block: number, entry: number): ValStat<number> {
    if (!Number.isInteger(idx) || idx < 0 || idx >= tagMapEntMaxNum) {
      return err(Status.InvalidParam);
    }
    if (!Number.isInteger(block) || block < 0 || block >= tagMapEntMaxNum) {
      return err(Status.InvalidParam);
    }
    if (!Number.isInteger(entry) || entry < 0) return err(Status.InvalidParam);
    if (idx !== this.#num) return err(Status.InvalidParam);

    // A new block starts at entry 0.
    if (block === this.#blocks) {
      if (entry !== 0) return err(Status.InvalidParam);
      const [, st] = this.#push(1);
      if (st !== Status.Success) return err(st);
      return ok(idx);
    }

    // Otherwise the index extends the tail block.
    if (block + 1 !== this.#blocks) return err(Status.InvalidParam);
    const prev = block === 0 ? 0 : this.#sum[block - 1] ?? 0;
    const count = (this.#sum[block] ?? 0) - prev;
    if (entry !== count) return err(Status.InvalidParam);
    this.#num++;
    this.#sum[block] = this.#num;
    return ok(idx);
  }

  // bytes returns one little-endian count per block.
  bytes(): Uint8Array {
    const raw = new Uint8Array(this.#blocks * 4);
    let prev = 0;
    for (let b = 0; b < this.#blocks; b++) {
      const end = this.#sum[b] ?? 0;
      putU32(raw, b * 4, end - prev);
      prev = end;
    }
    return raw;
  }

  // open builds a map from the counts bytes returns.
  static open(raw: Uint8Array): ValStat<BlockMap> {
    if (raw.byteLength % 4 !== 0) return err(Status.InvalidMessage);
    const blocks = raw.byteLength / 4;
    if (blocks > tagMapEntMaxNum) return err(Status.VarLimitExceeded);

    // Each count extends the prefix sum. The total is the last sum.
    const map = new BlockMap(blocks);
    let num = 0;
    for (let b = 0; b < blocks; b++) {
      const count = readU32(raw, b * 4);
      if (num + count > tagMapEntMaxNum) return err(Status.VarLimitExceeded);
      num += count;
      map.#sum[b] = num;
    }
    map.#blocks = blocks;
    map.#num = num;
    return ok(map);
  }

  // blockHi returns the highest block index stored, or undefined when none are set.
  blockHi(): number | undefined {
    if (this.#blocks === 0) return undefined;
    return this.#blocks - 1;
  }

  // get returns BlockCoords for idx, or undefined when idx is past the counts.
  get(idx: number): BlockCoords | undefined {
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.#num) return undefined;

    // First sum that passes idx is that index's block.
    let lo = 0;
    let hi = this.#blocks - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const end = this.#sum[mid];
      if (end === undefined) return undefined;
      if (end > idx) hi = mid;
      else lo = mid + 1;
    }
    const prev = lo === 0 ? 0 : this.#sum[lo - 1] ?? 0;
    return [lo, idx - prev];
  }

  // push appends a block that holds count indexes.
  #push(count: number): ValStat<number> {
    if (this.#num + count > tagMapEntMaxNum) {
      return err(Status.VarLimitExceeded);
    }
    this.#fit(this.#blocks + 1);
    this.#num += count;
    this.#sum[this.#blocks] = this.#num;
    const block = this.#blocks;
    this.#blocks++;
    return ok(block);
  }

  // fit doubles sum until it can hold blocks counts.
  #fit(blocks: number) {
    if (this.#sum.length >= blocks) return;
    let cap = this.#sum.length === 0 ? 1 : this.#sum.length;
    while (cap < blocks) cap *= 2;
    const next = new Uint32Array(cap);
    next.set(this.#sum);
    this.#sum = next;
  }
}
