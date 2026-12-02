// Column is one fixed-width ent-head field, in eid-index order.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import {
  eqAt,
  putU32,
  putU64,
  readU32,
  readU64,
  scanWords,
  word4,
  words4,
} from "./bytes.ts";
import { colChunkBytes } from "./consts.ts";

// unsetClk is a created or updated time that means the row was never written.
// Apply only stores a safe integer, so this value stays free.
export const unsetClk = 2 ** 53;

// colChunkBytes is the packed bytes one column chunk holds. Edit it in consts.ts.
export { colChunkBytes };

// colChunkSlots is how many slots fit in one column chunk.
export function colChunkSlots(width: number): number {
  if (!Number.isInteger(width) || width < 1) return 0;
  const n = Math.floor(colChunkBytes / width);
  return n > 0 ? n : 1;
}

// Column holds one slot per eid index.
// Slot i belongs to eid index i. Slots may repeat.
// width is the byte length of one slot.
// blank is the number a gap slot holds when setNum extends the column. Zero leaves the bytes unset.
// An index past the stored slots reads as blank. setNum leaves that tail unstored.
// The saved form is the packed slots.
export class Column {
  // buf holds the packed slots. Spare bytes past num are unused.
  #buf: Uint8Array;
  // num is how many slots buf holds.
  #num = 0;
  // dirty is the chunk indexes changed since the last take.
  #dirty = new Set<number>();

  // constructor sets width, the byte length of one slot, and blank.
  constructor(readonly width: number, readonly blank: number = 0) {
    this.#buf = new Uint8Array(0);
  }

  // num is how many slots the column holds.
  get num(): number {
    return this.#num;
  }

  // cover grows the column to n slots. A new slot is blank.
  cover(n: number): Status {
    return this.#cover(n);
  }

  // open builds a column from packed slots and keeps raw as that storage.
  // A length that is not a multiple of width is InvalidMessage.
  static open(
    width: number,
    raw: Uint8Array,
    blank: number = 0,
  ): ValStat<Column> {
    if (width < 1) return err(Status.InvalidParam);
    if (raw.byteLength % width !== 0) return err(Status.InvalidMessage);

    const col = new Column(width, blank);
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

  // chunkCount is how many chunks the slots fill.
  get chunkCount(): number {
    if (this.#num === 0) return 0;
    const per = colChunkSlots(this.width);
    if (per < 1) return 0;
    return Math.floor((this.#num - 1) / per) + 1;
  }

  // chunkOf returns the chunk that holds slot i.
  chunkOf(i: number): number | undefined {
    if (!Number.isInteger(i) || i < 0 || i >= this.#num) return undefined;
    const per = colChunkSlots(this.width);
    if (per < 1) return undefined;
    return Math.floor(i / per);
  }

  // chunkBytes returns a view of the packed slots in chunk i.
  chunkBytes(i: number): Uint8Array | undefined {
    const per = colChunkSlots(this.width);
    if (per < 1 || !Number.isInteger(i) || i < 0) return undefined;
    const lo = i * per;
    if (lo >= this.#num) return undefined;
    const hi = Math.min(this.#num, lo + per);
    return this.#buf.subarray(lo * this.width, hi * this.width);
  }

  // hasDirty reports whether a chunk changed since the last take.
  hasDirty(): boolean {
    return this.#dirty.size > 0;
  }

  // takeDirty returns the dirty chunk indexes and clears them.
  takeDirty(): number[] {
    const xs = [...this.#dirty];
    xs.sort((a, b) => a - b);
    this.#dirty.clear();
    return xs;
  }

  // keepDirty marks these chunks dirty again. A failed save calls it.
  keepDirty(xs: readonly number[]) {
    for (const i of xs) this.#dirty.add(i);
  }

  // add appends a copy of v and returns its index.
  // A length other than width is InvalidParam.
  add(v: Uint8Array): ValStat<number> {
    if (v.byteLength !== this.width) return err(Status.InvalidParam);
    const i = this.#num;
    const off = i * this.width;
    this.#fit(off + this.width);
    this.#buf.set(v, off);
    this.#num = i + 1;
    this.#touch(i);
    return ok(i);
  }

  // cover extends the column to n slots, writing blank into each new one.
  #cover(n: number): Status {
    if (n <= this.#num) return Status.Success;

    // Zero blank is already the spare bytes. Any other blank is written per slot.
    const blank = this.blank;
    const width = this.width;
    const u32 = width === 4 && Number.isInteger(blank) && blank > 0 &&
      blank <= 0xffffffff;
    const u64 = width === 8 && Number.isInteger(blank) && blank > 0 &&
      blank <= unsetClk;
    if (blank !== 0 && !u32 && !u64) return Status.InvalidParam;
    this.#fit(n * width);
    const from = this.#num;
    if (blank !== 0) {
      const buf = this.#buf;
      for (let i = from; i < n; i++) {
        const off = i * width;
        if (u32) putU32(buf, off, blank);
        else putU64(buf, off, blank);
      }
    }
    this.#num = n;
    this.#touchSpan(from, n);
    return Status.Success;
  }

  // getNum reads the number at i, or undefined when i is unset or width is not 4 or 8.
  getNum(i: number | undefined): number | undefined {
    if (i === undefined) return undefined;
    if (!Number.isInteger(i) || i < 0 || i >= this.#num) return undefined;
    const off = i * this.width;
    if (this.width === 4) return readU32(this.#buf, off);
    if (this.width === 8) return readU64(this.#buf, off);
    return undefined;
  }

  // numAt returns the number at i. An index past the stored slots is blank.
  numAt(i: number): number | undefined {
    const n = this.getNum(i);
    if (n !== undefined) return n;
    if (!Number.isInteger(i) || i < 0) return undefined;
    if (this.width !== 4 && this.width !== 8) return undefined;
    return this.blank;
  }

  // setNum writes n at i, extending through i. The gap is blank. A bad i is OutOfBounds.
  setNum(i: number, n: number): ValStat<number> {
    if (!Number.isInteger(i) || i < 0) return err(Status.OutOfBounds);
    if (this.width === 4) {
      if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) {
        return err(Status.InvalidParam);
      }
    } else if (this.width === 8) {
      if (!Number.isSafeInteger(n) || n < 0) return err(Status.InvalidParam);
    } else {
      return err(Status.InvalidParam);
    }

    // A stored slot, or the blank inferred past the tail, already holds n.
    const held = i < this.#num ? this.getNum(i) : this.blank;
    if (held === n) return ok(i);

    // Extend through i, then write n over that slot.
    const st = this.#cover(i + 1);
    if (st !== Status.Success) return err(st);
    const off = i * this.width;
    if (this.width === 4) putU32(this.#buf, off, n);
    else putU64(this.#buf, off, n);
    this.#touch(i);
    return ok(i);
  }

  // set writes a copy of v over the slot at i.
  // A length other than width is InvalidParam. An unset i is OutOfBounds.
  set(i: number, v: Uint8Array): ValStat<number> {
    if (v.byteLength !== this.width) return err(Status.InvalidParam);
    if (!Number.isInteger(i) || i < 0 || i >= this.#num) {
      return err(Status.OutOfBounds);
    }

    // The slot already holds v, so the chunk stays clean.
    if (eqAt(this.#buf, i * this.width, v)) return ok(i);
    this.#buf.set(v, i * this.width);
    this.#touch(i);
    return ok(i);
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

  // touchSpan marks each chunk that holds a slot in from .. to-1.
  #touchSpan(from: number, to: number) {
    if (to <= from) return;
    const per = colChunkSlots(this.width);
    if (per < 1) return;
    const a = Math.floor(from / per);
    const b = Math.floor((to - 1) / per);
    for (let c = a; c <= b; c++) this.#dirty.add(c);
  }

  // touch marks the chunk that holds slot i.
  #touch(i: number) {
    this.#touchSpan(i, i + 1);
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
