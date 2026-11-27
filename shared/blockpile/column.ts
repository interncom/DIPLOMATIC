// Column is one fixed-width ent-head field, in eid-index order.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { eqAt, scanWords, word4, words4 } from "./bytes.ts";

// Column holds one slot per eid index.
// Slot i belongs to eid index i. Slots may repeat.
// width is the byte length of one slot.
// The saved form is the packed slots.
export class Column {
  // buf holds the packed slots. Spare bytes past num are unused.
  #buf: Uint8Array;
  // num is how many slots buf holds.
  #num = 0;

  // constructor sets width, the byte length of one slot.
  constructor(readonly width: number) {
    this.#buf = new Uint8Array(0);
  }

  // open builds a column from packed slots and keeps raw as that storage.
  // A length that is not a multiple of width is InvalidMessage.
  static open(width: number, raw: Uint8Array): ValStat<Column> {
    if (width < 1) return err(Status.InvalidParam);
    if (raw.byteLength % width !== 0) return err(Status.InvalidMessage);

    const col = new Column(width);
    col.#buf = raw;
    col.#num = raw.byteLength / width;
    return ok(col);
  }

  // get returns a view of the slot at index i, or undefined when i is unset.
  // The view aliases buf.
  get(i: number): Uint8Array | undefined {
    if (!Number.isInteger(i) || i < 0 || i >= this.#num) return undefined;
    const off = i * this.width;
    return this.#buf.subarray(off, off + this.width);
  }

  // bytes returns the packed slots. It aliases buf.
  bytes(): Uint8Array {
    return this.#buf.subarray(0, this.#num * this.width);
  }

  // add appends a copy of v and returns its index.
  // add returns undefined when v is not width bytes.
  add(v: Uint8Array): number | undefined {
    if (v.byteLength !== this.width) return undefined;
    const i = this.#num;
    const off = i * this.width;
    this.#fit(off + this.width);
    this.#buf.set(v, off);
    this.#num = i + 1;
    return i;
  }

  // set writes a copy of v over the slot at i.
  // set returns undefined when i is unset or v is not width bytes.
  set(i: number, v: Uint8Array): number | undefined {
    if (v.byteLength !== this.width) return undefined;
    if (!Number.isInteger(i) || i < 0 || i >= this.#num) return undefined;
    this.#buf.set(v, i * this.width);
    return i;
  }

  // scan returns each index whose slot equals v, in index order.
  // A length other than width matches nothing.
  // Four-byte slots compare as one word when buf is aligned.
  scan(v: Uint8Array): number[] {
    if (v.byteLength !== this.width) return [];
    if (this.width === 4) {
      const words = words4(this.#buf, this.#num);
      if (words !== undefined) return scanWords(words, word4(v));
    }

    // Walk the slots a byte run at a time.
    // A 1-byte column can instead load four slots as one word. Repeat the
    // needle in each byte, skip a word whose xor has no zero byte, and
    // recheck those four when it might. That was about 0.4 ms at 1e6.
    const hits: number[] = [];
    const w = this.width;
    const buf = this.#buf;
    const n = this.#num;
    for (let i = 0; i < n; i++) {
      if (eqAt(buf, i * w, v)) hits.push(i);
    }
    return hits;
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
