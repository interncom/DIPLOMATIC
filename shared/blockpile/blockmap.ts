// BlockMap assigns each eid index to a body block.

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
  load(lengths: readonly number[]): number | undefined {
    for (let i = 0; i < lengths.length; i++) {
      const n = lengths[i];
      if (n === undefined || !Number.isInteger(n) || n < 0) return undefined;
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
    return block;
  }

  // get returns BlockCoords for idx, or undefined when idx is unset.
  get(idx: number): BlockCoords | undefined {
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.#num) return undefined;
    const at = idx * 2;
    const block = this.#slot[at];
    const entry = this.#slot[at + 1];
    if (block === undefined || entry === undefined) return undefined;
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
