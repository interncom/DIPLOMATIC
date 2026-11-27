// GrowU32 is a Uint32Array that doubles to fit a write past its end.

// GrowU32 stores uint32 values and grows by doubling.
export class GrowU32 {
  // buf is the storage. Spare slots past the last write are 0.
  #buf: Uint32Array;

  // constructor allocates size slots. The default is 128.
  constructor(size: number = 128) {
    this.#buf = new Uint32Array(size);
  }

  // length is how many slots are allocated.
  get length(): number {
    return this.#buf.length;
  }

  // at returns the value at i, or undefined when i is past the buffer.
  at(i: number): number | undefined {
    if (i < 0 || i >= this.#buf.length) return undefined;
    return this.#buf[i];
  }

  // set stores n at i, growing when i is past the end.
  set(i: number, n: number) {
    this.#grow(i + 1);
    this.#buf[i] = n;
  }

  // grow doubles buf until it holds need slots.
  #grow(need: number) {
    if (this.#buf.length >= need) return;
    let cap = this.#buf.length === 0 ? 2 : this.#buf.length;
    while (cap < need) cap *= 2;
    const next = new Uint32Array(cap);
    next.set(this.#buf);
    this.#buf = next;
  }
}
