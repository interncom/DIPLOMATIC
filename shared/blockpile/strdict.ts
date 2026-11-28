// StrDict maps strings to indexes and stores their UTF-8 in a Block.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { Block, blockSoftMaxLen } from "./block.ts";
import { decodeFast } from "./strs.ts";

// strDictStrMaxLen is the limit on one string, in UTF-8 bytes.
export const strDictStrMaxLen = 10_000;

// strDictMaxNum is the most strings one dict holds. A body block stays smaller.
export const strDictMaxNum = 1_048_576;

const utf8 = new TextEncoder();

// StrDict assigns each distinct string an index.
// The first string is 0. A repeat keeps its index.
// Iteration yields strings in index order.
export class StrDict implements Iterable<string> {
  // block is the UTF-8 bytes of each string, in index order.
  #block: Block;
  // byStr means the index of each string.
  #byStr = new Map<string, number>();

  // constructor sets the block soft cap and maxEntries. maxEntries defaults to strDictMaxNum.
  constructor(
    soft: number = blockSoftMaxLen,
    maxEntries: number = strDictMaxNum,
  ) {
    this.#block = new Block(soft, maxEntries);
  }

  // block is the UTF-8 bytes. Encode it with blockCodec.
  get block(): Block {
    return this.#block;
  }

  // open views each string in raw and indexes it.
  // lengths is each string's byte length, in order.
  // open returns VarLimitExceeded when a length or the count is past the cap.
  // A repeated string is InvalidMessage.
  static open(
    lengths: readonly number[],
    raw: Uint8Array,
    soft: number = blockSoftMaxLen,
    maxEntries: number = strDictMaxNum,
  ): ValStat<StrDict> {
    const [block, st] = Block.open(lengths, raw, soft, maxEntries);
    if (st !== Status.Success) return err(st);
    if (lengths.some((n) => n > strDictStrMaxLen)) {
      return err(Status.VarLimitExceeded);
    }

    // Index each string. A repeat is a duplicate.
    const dict = new StrDict();
    dict.#block = block;
    for (const s of dict) {
      if (dict.#byStr.has(s)) return err(Status.InvalidMessage);
      dict.#byStr.set(s, dict.#byStr.size);
    }
    return ok(dict);
  }

  // idx returns the index of s, or undefined when s is unset.
  idx(s: string): number | undefined {
    return this.#byStr.get(s);
  }

  // get returns the string at index i, or undefined when i is unset.
  get(i: number | undefined): string | undefined {
    if (i === undefined) return undefined;
    const n = this.#block.len(i);
    if (n === undefined) return undefined;
    if (n === 0) return "";
    const entry = this.#block.get(i);
    if (entry === undefined) return undefined;
    return decodeFast(entry);
  }

  // add inserts s and returns its index. A repeat keeps its index. Past a cap is VarLimitExceeded.
  add(s: string): ValStat<number> {
    // Return the index when s is already present.
    const hit = this.#byStr.get(s);
    if (hit !== undefined) return ok(hit);

    // Append the UTF-8 at the next index.
    const bytes = utf8.encode(s);
    if (bytes.byteLength > strDictStrMaxLen) {
      return err(Status.VarLimitExceeded);
    }
    const [i, st] = this.#block.append(bytes);
    if (st !== Status.Success) return err(st);
    this.#byStr.set(s, i);
    return ok(i);
  }

  // [Symbol.iterator] yields each string in index order.
  *[Symbol.iterator](): IterableIterator<string> {
    for (let i = 0; i < this.#block.num; i++) {
      const entry = this.#block.get(i);
      yield entry === undefined ? "" : decodeFast(entry);
    }
  }
}
