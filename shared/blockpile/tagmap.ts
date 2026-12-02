// TagMap maps an ent index to its tag codes and a tag code back to ent indexes.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import {
  putWidth,
  readVarU32,
  readWidth,
  uvar,
  varU32Bytes,
  writeVarU32,
} from "./bytes.ts";
import {
  tagChunkBytes,
  tagIdxBytes,
  tagMapEntMaxNum,
  tagMapTagsMaxNum,
} from "./consts.ts";
import { StrDict } from "./strdict.ts";
import { EntIndex, TagCode } from "./types.ts";

// tagChunkSlots is how many ents fit in one tag chunk.
export function tagChunkSlots(): number {
  if (!Number.isInteger(tagIdxBytes) || tagIdxBytes < 1) return 0;
  const n = Math.floor(tagChunkBytes / tagIdxBytes);
  return n > 0 ? n : 1;
}

// u32Max is the largest tag code.
const u32Max = 0xffffffff;

// u32 reports whether n is a tag code.
function u32(n: number): boolean {
  return Number.isInteger(n) && n >= 0 && n <= u32Max;
}

// tagNames drops non-strings, empty strings, and later duplicates.
function tagNames(tags: unknown): string[] {
  if (!Array.isArray(tags) || tags.length === 0) return [];
  const out: string[] = [];
  for (const t of tags) {
    if (typeof t !== "string" || t.length === 0) continue;
    if (out.indexOf(t) >= 0) continue;
    out.push(t);
  }
  return out;
}

// Post is the ents that carry one tag code. n is how many idx holds.
class Post {
  idx = new Uint32Array(0);
  n = 0;
}

// TagMap holds each ent's tag codes and the ents that carry each code.
// Tagged ents are sorted. Codes are packed in that order. An empty ent has no slot.
export class TagMap {
  // entIdxs is the tagged ent indexes, in order.
  #entIdxs = new Uint32Array(0);
  // offsets is the start of each tagged ent's codes. The next start, or numCodes, bounds it.
  #offsets = new Uint32Array(0);
  // counts is each tagged ent's tag count, tagIdxBytes wide.
  #counts = new Uint8Array(0);
  // numEnts is how many tagged ents are stored.
  #numEnts = 0;
  // ent2tags is every tagged ent's codes, packed in ent order.
  #ent2tags = new Uint32Array(0);
  // numCodes is how many codes are packed.
  #numCodes = 0;
  // tag2ents is the ent list for each tag code.
  #tag2ents = new Map<TagCode, Post>();
  // totalEnts is how many ents the map holds, including ones with no tags.
  #totalEnts = 0;
  // dirty is the chunk indexes changed since the last take.
  #dirty = new Set<number>();

  // constructor sets maxEnts and maxTags, the caps open and setTags enforce.
  constructor(
    readonly maxEnts: number = tagMapEntMaxNum,
    readonly maxTags: number = tagMapTagsMaxNum,
  ) {}

  // num is how many ents the map holds.
  get num(): number {
    return this.#totalEnts;
  }

  // chunkCount is how many ent-index chunks the map fills.
  get chunkCount(): number {
    if (this.#totalEnts === 0) return 0;
    const per = tagChunkSlots();
    if (per < 1) return 0;
    return Math.floor((this.#totalEnts - 1) / per) + 1;
  }

  // chunkOf returns the chunk that holds ent e.
  chunkOf(e: number): number | undefined {
    if (!Number.isInteger(e) || e < 0 || e >= this.#totalEnts) return undefined;
    const per = tagChunkSlots();
    if (per < 1) return undefined;
    return Math.floor(e / per);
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

  // open loads each ent's varints from raw and builds both lists.
  // A zero count takes no slot. A bad count or a short raw is InvalidMessage.
  static open(
    counts: ArrayLike<number>,
    raw: Uint8Array,
    maxEnts: number = tagMapEntMaxNum,
    maxTags: number = tagMapTagsMaxNum,
  ): ValStat<TagMap> {
    if (counts.length > maxEnts) return err(Status.VarLimitExceeded);

    // Sum tagged ents and the codes the file claims, repeats included.
    let tagged = 0;
    let total = 0;
    for (let e = 0; e < counts.length; e++) {
      const n = counts[e];
      if (n === undefined || !Number.isInteger(n) || n < 0) {
        return err(Status.InvalidMessage);
      }
      if (n > maxTags || n > tagMapTagsMaxNum) {
        return err(Status.VarLimitExceeded);
      }
      if (n === 0) continue;
      tagged++;
      total += n;
    }

    // Pack codes in ent order. A repeated code on one ent is stored once.
    const map = new TagMap(maxEnts, maxTags);
    map.#totalEnts = counts.length;
    const ent = new Uint32Array(tagged);
    const off = new Uint32Array(tagged);
    const cnt = new Uint8Array(tagged * tagIdxBytes);
    const codes = new Uint32Array(total);
    map.#entIdxs = ent;
    map.#offsets = off;
    map.#counts = cnt;
    map.#ent2tags = codes;
    const tally = new Map<number, number>();
    const slot = uvar;
    let p = 0;
    let k = 0;
    let c = 0;

    // Read each ent's varints. k is the next tagged slot. c is the next code.
    for (let e = 0; e < counts.length; e++) {
      const need = counts[e] ?? 0;
      if (need === 0) continue;
      const start = c;
      for (let j = 0; j < need; j++) {
        p = readVarU32(raw, p);
        if (p < 0) return err(Status.InvalidMessage);
        const v = slot[0] ?? 0;

        // Skip a code already stored on this ent.
        let dup = false;
        for (let d = start; d < c; d++) {
          if (codes[d] === v) {
            dup = true;
            break;
          }
        }
        if (dup) continue;
        codes[c] = v;
        c++;
        tally.set(v, (tally.get(v) ?? 0) + 1);
      }

      // Store the ent, its start, and how many codes were kept.
      ent[k] = e;
      off[k] = start;
      putWidth(cnt, k * tagIdxBytes, c - start, tagIdxBytes);
      k++;
    }
    if (p !== raw.length) return err(Status.InvalidMessage);
    map.#numEnts = k;
    map.#numCodes = c;

    // One exact posting list per code. n is how many ents carry it.
    for (const [code, n] of tally) {
      const post = new Post();
      post.idx = new Uint32Array(n);
      map.#tag2ents.set(code, post);
    }

    // Append each ent onto the lists of the codes it kept.
    for (let i = 0; i < k; i++) {
      const e = ent[i] ?? 0;
      const start = off[i] ?? 0;
      const end = i + 1 < k ? (off[i + 1] ?? start) : c;
      for (let j = start; j < end; j++) {
        const code = codes[j] ?? 0;
        const post = map.#tag2ents.get(code);
        if (post === undefined) return err(Status.InvalidMessage);
        post.idx[post.n] = e;
        post.n++;
      }
    }
    return ok(map);
  }

  // getTags returns the tag codes stored for ent i, or undefined when i has none.
  getTags(i: EntIndex): TagCode[] | undefined {
    const [at, found] = this.#seek(i);
    if (!found) return undefined;
    const start = this.#offsets[at] ?? 0;
    const n = readWidth(this.#counts, at * tagIdxBytes, tagIdxBytes);

    // Copy the span. The caller can keep the array.
    const out: TagCode[] = [];
    for (let j = 0; j < n; j++) out.push(this.#ent2tags[start + j] ?? 0);
    return out;
  }

  // count returns ent i's tag count, 0 when i has none, or undefined when i is unset.
  count(i: EntIndex): number | undefined {
    if (!Number.isInteger(i) || i < 0 || i >= this.#totalEnts) return undefined;
    const [at, found] = this.#seek(i);
    if (!found) return 0;
    return readWidth(this.#counts, at * tagIdxBytes, tagIdxBytes);
  }

  // writeCounts writes a varint count for each ent from 0 through num-1 into dst at off.
  // A count above cap is VarLimitExceeded.
  writeCounts(dst: Uint8Array, off: number, cap: number): ValStat<number> {
    let p = off;
    let e = 0;

    // Each tagged ent is preceded by a zero count for every untagged ent.
    for (let k = 0; k < this.#numEnts; k++) {
      const ent = this.#entIdxs[k] ?? 0;
      const n = readWidth(this.#counts, k * tagIdxBytes, tagIdxBytes);
      if (n > this.maxTags || n > cap) return err(Status.VarLimitExceeded);
      while (e < ent) {
        p += writeVarU32(dst, p, 0);
        e++;
      }
      p += writeVarU32(dst, p, n);
      e++;
    }

    // Ents after the last tagged one are zero counts too.
    while (e < this.#totalEnts) {
      p += writeVarU32(dst, p, 0);
      e++;
    }
    return ok(p);
  }

  // bytes returns every ent's codes as unsigned varints, in ent order.
  bytes(): Uint8Array {
    // Measure the varint width of every packed code.
    let n = 0;
    for (let i = 0; i < this.#numCodes; i++) {
      n += varU32Bytes(this.#ent2tags[i] ?? 0);
    }

    // Write those codes in ent order.
    const raw = new Uint8Array(n);
    let p = 0;
    for (let i = 0; i < this.#numCodes; i++) {
      p += writeVarU32(raw, p, this.#ent2tags[i] ?? 0);
    }
    return raw;
  }

  // getEnts returns the ents that carry tag code t, or undefined when none do.
  // The list is a view. A later setTags rewrites it.
  getEnts(t: TagCode): Uint32Array | undefined {
    const post = this.#tag2ents.get(t);
    if (post === undefined || post.n === 0) return undefined;
    return post.idx.subarray(0, post.n);
  }

  // setTags stores the codes on ent e, extending through e. The gap has no tags. A bad e is OutOfBounds, a code that is not a u32 is InvalidParam, and past a cap is VarLimitExceeded.
  setTags(e: EntIndex, t: TagCode[]): ValStat<EntIndex> {
    if (!Number.isInteger(e) || e < 0) return err(Status.OutOfBounds);
    if (e >= this.maxEnts) return err(Status.VarLimitExceeded);
    if (t.length > this.maxTags || t.length > tagMapTagsMaxNum) {
      return err(Status.VarLimitExceeded);
    }

    // Keep the first of each code.
    const next: TagCode[] = [];
    for (const c of t) {
      if (!u32(c)) return err(Status.InvalidParam);
      if (next.indexOf(c) < 0) next.push(c);
    }

    // The same codes leave this chunk clean. A new ent still grows the map.
    if (e < this.#totalEnts && this.#same(e, next)) return ok(e);
    const from = this.#totalEnts;
    if (e >= from) {
      this.#totalEnts = e + 1;
      this.#touchSpan(from, e + 1);
    }
    if (e < from) this.#touch(e);

    // Drop e from its current tags, then store the new list.
    const [at, found] = this.#seek(e);
    if (found) {
      const start = this.#offsets[at] ?? 0;
      const n = readWidth(this.#counts, at * tagIdxBytes, tagIdxBytes);
      for (let j = 0; j < n; j++) {
        this.#unlink(this.#ent2tags[start + j] ?? 0, e);
      }
    }
    if (next.length === 0) {
      if (found) this.#remove(at);
      return ok(e);
    }
    if (found) this.#replace(at, next);
    else this.#insert(at, e, next);

    // Append e to each code it now carries.
    for (const c of next) this.#link(c, e);
    return ok(e);
  }

  // internTags maps tag values to codes and reports whether a new string was stored.
  internTags(tags: unknown, dict: StrDict): ValStat<[TagCode[], boolean]> {
    const names = tagNames(tags);
    if (names.length > this.maxTags) return err(Status.VarLimitExceeded);

    // A full dict is VarLimitExceeded. Names already stored keep their codes.
    const before = dict.block.num;
    const codes: TagCode[] = [];
    for (const s of names) {
      const [c, addSt] = dict.add(s);
      if (addSt !== Status.Success) return err(addSt);
      codes.push(c);
    }
    return ok([codes, dict.block.num !== before]);
  }

  // writeChunk encodes chunk i. Counts are fixed width, then that range's codes.
  writeChunk(i: number): ValStat<Uint8Array> {
    const per = tagChunkSlots();
    if (per < 1 || !Number.isInteger(i) || i < 0 || i >= this.chunkCount) {
      return err(Status.InvalidParam);
    }
    const lo = i * per;
    const hi = Math.min(this.#totalEnts, lo + per);
    const n = hi - lo;
    const width = tagIdxBytes;
    const counts = new Uint8Array(n * width);

    // Measure the codes of tagged ents in this range. A missing ent counts as zero.
    const [k0] = this.#seek(lo);
    let k1 = k0;
    let codeBytes = 0;
    while (k1 < this.#numEnts) {
      const ent = this.#entIdxs[k1] ?? 0;
      if (ent >= hi) break;
      const cnt = readWidth(this.#counts, k1 * width, width);
      putWidth(counts, (ent - lo) * width, cnt, width);
      const start = this.#offsets[k1] ?? 0;
      for (let j = 0; j < cnt; j++) {
        codeBytes += varU32Bytes(this.#ent2tags[start + j] ?? 0);
      }
      k1++;
    }
    if (codeBytes > 0xffffffff) return err(Status.VarLimitExceeded);

    // Counts, the payload length, then the codes.
    const lenBytes = varU32Bytes(codeBytes);
    const out = new Uint8Array(counts.byteLength + lenBytes + codeBytes);
    out.set(counts, 0);
    let p = counts.byteLength + writeVarU32(out, counts.byteLength, codeBytes);
    for (let k = k0; k < k1; k++) {
      const start = this.#offsets[k] ?? 0;
      const cnt = readWidth(this.#counts, k * width, width);
      for (let j = 0; j < cnt; j++) {
        p += writeVarU32(out, p, this.#ent2tags[start + j] ?? 0);
      }
    }
    return ok(out);
  }

  // same reports whether ent e already stores next, in this order.
  #same(e: number, next: TagCode[]): boolean {
    const [at, found] = this.#seek(e);
    if (!found) return next.length === 0;
    const n = readWidth(this.#counts, at * tagIdxBytes, tagIdxBytes);
    if (n !== next.length) return false;
    const start = this.#offsets[at] ?? 0;
    for (let j = 0; j < n; j++) {
      if ((this.#ent2tags[start + j] ?? 0) !== next[j]) return false;
    }
    return true;
  }

  // touchSpan marks each chunk that holds an ent in from .. to-1.
  #touchSpan(from: number, to: number) {
    if (to <= from) return;
    const per = tagChunkSlots();
    if (per < 1) return;
    const a = Math.floor(from / per);
    const b = Math.floor((to - 1) / per);
    for (let c = a; c <= b; c++) this.#dirty.add(c);
  }

  // touch marks the chunk that holds ent e.
  #touch(e: number) {
    this.#touchSpan(e, e + 1);
  }

  // seek returns the tagged slot of e, and whether that slot is e.
  #seek(e: number): [number, boolean] {
    if (!Number.isInteger(e) || e < 0) return [0, false];

    // Binary search the sorted ent indexes.
    let lo = 0;
    let hi = this.#numEnts;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const v = this.#entIdxs[mid] ?? 0;
      if (v < e) lo = mid + 1;
      else hi = mid;
    }
    return [lo, lo < this.#numEnts && this.#entIdxs[lo] === e];
  }

  // fit grows the tagged-ent slots to hold n of them.
  #fit(n: number) {
    if (this.#entIdxs.length >= n) return;

    // Double until n fits, then copy the live prefix of each table.
    let cap = this.#entIdxs.length === 0 ? 2 : this.#entIdxs.length;
    while (cap < n) cap *= 2;
    const ent = new Uint32Array(cap);
    ent.set(this.#entIdxs.subarray(0, this.#numEnts));
    const off = new Uint32Array(cap);
    off.set(this.#offsets.subarray(0, this.#numEnts));
    const cnt = new Uint8Array(cap * tagIdxBytes);
    cnt.set(this.#counts.subarray(0, this.#numEnts * tagIdxBytes));
    this.#entIdxs = ent;
    this.#offsets = off;
    this.#counts = cnt;
  }

  // fitCodes grows the packed codes to hold n of them.
  #fitCodes(n: number) {
    if (this.#ent2tags.length >= n) return;

    // Double until n fits, then copy the live prefix.
    let cap = this.#ent2tags.length === 0 ? 2 : this.#ent2tags.length;
    while (cap < n) cap *= 2;
    const codes = new Uint32Array(cap);
    codes.set(this.#ent2tags.subarray(0, this.#numCodes));
    this.#ent2tags = codes;
  }

  // insert puts e and its codes at tagged slot at.
  #insert(at: number, e: EntIndex, codes: TagCode[]) {
    const n = codes.length;
    const dest = at === this.#numEnts
      ? this.#numCodes
      : (this.#offsets[at] ?? 0);

    // Grow both tables, then shift the index rows up to open slot at.
    this.#fit(this.#numEnts + 1);
    this.#fitCodes(this.#numCodes + n);
    this.#entIdxs.copyWithin(at + 1, at, this.#numEnts);
    this.#offsets.copyWithin(at + 1, at, this.#numEnts);
    this.#counts.copyWithin(
      (at + 1) * tagIdxBytes,
      at * tagIdxBytes,
      this.#numEnts * tagIdxBytes,
    );

    // Shift the packed codes up and write the new list into the gap.
    this.#ent2tags.copyWithin(dest + n, dest, this.#numCodes);
    for (let j = 0; j < n; j++) this.#ent2tags[dest + j] = codes[j] ?? 0;
    this.#entIdxs[at] = e;
    this.#offsets[at] = dest;
    putWidth(this.#counts, at * tagIdxBytes, n, tagIdxBytes);

    // Later starts, including the row just shifted up, move by n codes.
    for (let k = at + 1; k <= this.#numEnts; k++) {
      this.#offsets[k] = (this.#offsets[k] ?? 0) + n;
    }
    this.#numEnts++;
    this.#numCodes += n;
  }

  // replace stores codes on the tagged ent at slot at.
  #replace(at: number, codes: TagCode[]) {
    const start = this.#offsets[at] ?? 0;
    const old = readWidth(this.#counts, at * tagIdxBytes, tagIdxBytes);
    const n = codes.length;
    const delta = n - old;

    // Slide codes after this ent when the new list is longer or shorter.
    if (delta > 0) this.#fitCodes(this.#numCodes + delta);
    if (delta !== 0) {
      this.#ent2tags.copyWithin(start + n, start + old, this.#numCodes);
      for (let k = at + 1; k < this.#numEnts; k++) {
        this.#offsets[k] = (this.#offsets[k] ?? 0) + delta;
      }
      this.#numCodes += delta;
    }

    // Write the new codes and store the new count.
    for (let j = 0; j < n; j++) this.#ent2tags[start + j] = codes[j] ?? 0;
    putWidth(this.#counts, at * tagIdxBytes, n, tagIdxBytes);
  }

  // remove drops the tagged ent at slot at.
  #remove(at: number) {
    const start = this.#offsets[at] ?? 0;
    const n = readWidth(this.#counts, at * tagIdxBytes, tagIdxBytes);

    // Close the gap in the packed codes.
    this.#ent2tags.copyWithin(start, start + n, this.#numCodes);
    this.#numCodes -= n;

    // Close the gap in the index tables.
    this.#entIdxs.copyWithin(at, at + 1, this.#numEnts);
    this.#offsets.copyWithin(at, at + 1, this.#numEnts);
    this.#counts.copyWithin(
      at * tagIdxBytes,
      (at + 1) * tagIdxBytes,
      this.#numEnts * tagIdxBytes,
    );
    this.#numEnts--;

    // Later starts move back by the codes removed.
    for (let k = at; k < this.#numEnts; k++) {
      this.#offsets[k] = (this.#offsets[k] ?? 0) - n;
    }
  }

  // link appends e to the list for code.
  #link(code: TagCode, e: EntIndex) {
    let post = this.#tag2ents.get(code);
    if (post === undefined) {
      post = new Post();
      post.idx = new Uint32Array(2);
      this.#tag2ents.set(code, post);
    }

    // Double the buffer when the next append would pass its end.
    if (post.n === post.idx.length) {
      const grown = new Uint32Array(
        post.idx.length === 0 ? 2 : post.idx.length * 2,
      );
      grown.set(post.idx.subarray(0, post.n));
      post.idx = grown;
    }
    post.idx[post.n] = e;
    post.n++;
  }

  // unlink drops e from the list for code.
  #unlink(code: TagCode, e: EntIndex) {
    const post = this.#tag2ents.get(code);
    if (post === undefined) return;

    // Scan for e. The list stays in append order, so this is linear.
    let at = -1;
    for (let i = 0; i < post.n; i++) {
      if (post.idx[i] === e) {
        at = i;
        break;
      }
    }
    if (at < 0) return;

    // Close that slot. Drop the code when its list is empty.
    post.idx.copyWithin(at, at + 1, post.n);
    post.n--;
    if (post.n === 0) this.#tag2ents.delete(code);
  }
}
