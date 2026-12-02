// TagMap stores each tag as run lengths and maps an ent index back to its codes.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { putU32, readU32, readVarU32, uvar } from "./bytes.ts";
import { tagMapEntMaxNum, tagMapTagsMaxNum } from "./consts.ts";
import { StrDict } from "./strdict.ts";
import { EntIndex, TagCode } from "./types.ts";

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

// sameCodes reports whether a and b hold the same codes in the same order.
function sameCodes(
  a: readonly number[] | undefined,
  b: readonly number[],
): boolean {
  if (a === undefined) return b.length === 0;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// Runs is one tag's membership. sum[i] is the first ent past run i.
// phase is 0 when run 0 is out and 1 when run 0 is in.
// A trailing out-run is omitted. Ents at and after the last sum are out.
class Runs {
  sum = new Uint32Array(0);
  n = 0;
  phase = 0;

  // has reports whether ent e carries this tag.
  has(e: number): boolean {
    if (this.n === 0 || e < 0 || e >= this.#end()) return false;
    return this.#on(this.#find(e));
  }

  // turn sets whether ent e carries this tag. e is below the map's ent count.
  turn(e: number, on: boolean) {
    const end = this.#end();
    if (e >= end) {
      if (!on) return;
      this.#turnTail(e, end);
      return;
    }
    const lo = this.#find(e);
    if (this.#on(lo) === on) return;
    const start = lo === 0 ? 0 : (this.sum[lo - 1] ?? 0);
    const runEnd = this.sum[lo] ?? 0;
    if (on) this.#turnOn(lo, e, start, runEnd);
    else this.#turnOff(lo, e, start, runEnd);
    this.#trim();
  }

  // ents returns each ent index that carries this tag, in order.
  ents(): Uint32Array | undefined {
    if (this.n === 0) return undefined;
    let n = 0;
    for (let i = 0; i < this.n; i++) {
      if (!this.#on(i)) continue;
      const start = i === 0 ? 0 : (this.sum[i - 1] ?? 0);
      n += (this.sum[i] ?? 0) - start;
    }
    const out = new Uint32Array(n);
    let p = 0;
    for (let i = 0; i < this.n; i++) {
      if (!this.#on(i)) continue;
      const start = i === 0 ? 0 : (this.sum[i - 1] ?? 0);
      const runEnd = this.sum[i] ?? 0;
      for (let e = start; e < runEnd; e++) {
        out[p] = e;
        p++;
      }
    }
    return out;
  }

  // tally adds one to counts for each member.
  // tally returns the highest count it wrote, or undefined when one passes cap.
  tally(counts: Uint32Array, cap: number): number | undefined {
    let hi = 0;
    for (let i = 0; i < this.n; i++) {
      if (!this.#on(i)) continue;
      const start = i === 0 ? 0 : (this.sum[i - 1] ?? 0);
      const runEnd = this.sum[i] ?? 0;
      for (let e = start; e < runEnd; e++) {
        const n = (counts[e] ?? 0) + 1;
        if (n > cap) return undefined;
        counts[e] = n;
        if (n > hi) hi = n;
      }
    }
    return hi;
  }

  // fromMembers builds runs from n sorted unique indexes in idx.
  static fromMembers(idx: ArrayLike<number>, n: number): Runs | undefined {
    if (n < 1) return undefined;
    const first = idx[0] ?? 0;
    if (!Number.isInteger(first) || first < 0) return undefined;
    const runs = new Runs();
    let prev = 0;

    // A leading gap is an out-run. The first member starts an in-run.
    if (first > 0) {
      runs.phase = 0;
      runs.#push(first);
      prev = first;
    } else {
      runs.phase = 1;
    }
    let i = 0;
    while (i < n) {
      const start = idx[i] ?? 0;
      if (!Number.isInteger(start) || start < prev) return undefined;

      // Each later gap is an out-run between two in-runs.
      if (start > prev) {
        runs.#push(start - prev);
        prev = start;
      }
      let j = i;
      while (j + 1 < n && (idx[j + 1] ?? 0) === (idx[j] ?? 0) + 1) j++;
      const end = (idx[j] ?? 0) + 1;
      if (end <= start) return undefined;
      runs.#push(end - start);
      prev = end;
      i = j + 1;
    }
    return runs;
  }

  // write puts phase, the run count, and each run length at off.
  // write returns the next offset.
  write(raw: Uint8Array, off: number): number {
    putU32(raw, off, this.phase);
    putU32(raw, off + 4, this.n);
    let prev = 0;
    let p = off + 8;
    for (let i = 0; i < this.n; i++) {
      const end = this.sum[i] ?? 0;
      putU32(raw, p, end - prev);
      prev = end;
      p += 4;
    }
    return p;
  }

  // read builds runs from lengths at off. num is how many ents the map holds.
  // read returns the runs and the next offset, or undefined when the bytes are bad.
  static read(
    raw: Uint8Array,
    off: number,
    num: number,
  ): [Runs, number] | undefined {
    if (off + 8 > raw.byteLength) return undefined;
    const phase = readU32(raw, off);
    const n = readU32(raw, off + 4);
    if (phase > 1 || n < 1 || n > num) return undefined;
    if (off + 8 + n * 4 > raw.byteLength) return undefined;

    // Lengths become prefix sums. The last run is in, and it ends by num.
    const runs = new Runs();
    runs.phase = phase;
    runs.#fit(n);
    let end = 0;
    let p = off + 8;
    for (let i = 0; i < n; i++) {
      const len = readU32(raw, p);
      p += 4;
      if (len < 1 || end + len > num) return undefined;
      end += len;
      runs.sum[i] = end;
    }
    runs.n = n;
    if ((n & 1) !== phase) return undefined;
    return [runs, p];
  }

  // end is the first ent of the implicit trailing out-run.
  #end(): number {
    if (this.n === 0) return 0;
    return this.sum[this.n - 1] ?? 0;
  }

  // on reports whether run lo carries the tag.
  #on(lo: number): boolean {
    return (lo & 1) !== this.phase;
  }

  // find returns the run that contains e. e is below end.
  #find(e: number): number {
    let lo = 0;
    let hi = this.n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.sum[mid] ?? 0) > e) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  // turnTail sets an ent in the implicit out suffix.
  #turnTail(e: number, end: number) {
    if (this.n === 0) {
      if (e > 0) {
        this.phase = 0;
        this.#push(e);
      } else {
        this.phase = 1;
      }
      this.#push(1);
      return;
    }
    if (e === end) {
      this.sum[this.n - 1] = e + 1;
      return;
    }
    this.#push(e - end);
    this.#push(1);
  }

  // turnOn splits an out-run so e carries the tag.
  #turnOn(lo: number, e: number, start: number, runEnd: number) {
    if (e === start && lo > 0) {
      this.sum[lo - 1] = e + 1;
      if (runEnd !== e + 1) return;
      if (lo + 1 < this.n) {
        this.sum[lo - 1] = this.sum[lo + 1] ?? 0;
        this.#remove(lo, 2);
      } else {
        this.#remove(lo, 1);
      }
      return;
    }
    if (e === start) {
      this.phase = 1;
      if (runEnd === e + 1) {
        this.#remove(0, 1);
        return;
      }
      this.#insert(0, e + 1);
      return;
    }
    if (e === runEnd - 1) {
      this.sum[lo] = e;
      if (lo + 1 >= this.n) this.#push(1);
      return;
    }
    this.sum[lo] = e;
    this.#insert(lo + 1, e + 1);
    this.#insert(lo + 2, runEnd);
  }

  // turnOff splits an in-run so e does not carry the tag.
  #turnOff(lo: number, e: number, start: number, runEnd: number) {
    if (runEnd === start + 1) {
      const left = lo > 0;
      const right = lo + 1 < this.n;
      if (left && right) {
        this.sum[lo - 1] = this.sum[lo + 1] ?? 0;
        this.#remove(lo, 2);
      } else if (left) {
        this.sum[lo - 1] = runEnd;
        this.#remove(lo, 1);
      } else if (right) {
        this.phase = 0;
        this.#remove(0, 1);
      } else {
        this.n = 0;
      }
      return;
    }
    if (e === start) {
      if (lo > 0) {
        this.sum[lo - 1] = e + 1;
        return;
      }
      this.phase = 0;
      this.#insert(0, e + 1);
      return;
    }
    if (e === runEnd - 1) {
      this.sum[lo] = e;
      return;
    }
    this.sum[lo] = e;
    this.#insert(lo + 1, e + 1);
    this.#insert(lo + 2, runEnd);
  }

  // trim drops a trailing out-run. Ents past the last in-run stay out.
  #trim() {
    while (this.n > 0 && !this.#on(this.n - 1)) this.n--;
    if (this.n === 0) this.phase = 0;
  }

  // push appends a run of len ents.
  #push(len: number) {
    this.#fit(this.n + 1);
    const prev = this.n === 0 ? 0 : (this.sum[this.n - 1] ?? 0);
    this.sum[this.n] = prev + len;
    this.n++;
  }

  // insert opens a run at at whose end is endAbs.
  #insert(at: number, endAbs: number) {
    this.#fit(this.n + 1);
    this.sum.copyWithin(at + 1, at, this.n);
    this.sum[at] = endAbs;
    this.n++;
  }

  // remove drops k runs at at.
  #remove(at: number, k: number) {
    this.sum.copyWithin(at, at + k, this.n);
    this.n -= k;
  }

  // fit doubles sum until it can hold n runs.
  #fit(n: number) {
    if (this.sum.length >= n) return;
    let cap = this.sum.length === 0 ? 1 : this.sum.length;
    while (cap < n) cap *= 2;
    const next = new Uint32Array(cap);
    next.set(this.sum.subarray(0, this.n));
    this.sum = next;
  }
}

// TagMap holds one run-length bitmap per tag code.
// getTags returns codes in ascending order. A binary search finds an ent's run.
export class TagMap {
  // runs is the bitmap for each tag code that at least one ent carries.
  #runs = new Map<TagCode, Runs>();
  // totalEnts is how many ents the map holds, including ones with no tags.
  #totalEnts = 0;
  // peak is the most codes any ent holds.
  #peak = 0;
  // dirty is set when the bitmap file changed since the last take.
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

  // chunkCount is 1 when the map has ents, because every tag shares one file.
  get chunkCount(): number {
    return this.#totalEnts === 0 ? 0 : 1;
  }

  // chunkOf returns 0 for an ent the map holds. One file covers every ent.
  chunkOf(e: number): number | undefined {
    if (!Number.isInteger(e) || e < 0 || e >= this.#totalEnts) return undefined;
    return 0;
  }

  // hasDirty reports whether the bitmap changed since the last take.
  hasDirty(): boolean {
    return this.#dirty.size > 0;
  }

  // takeDirty returns the dirty file index and clears it.
  takeDirty(): number[] {
    const xs = [...this.#dirty];
    xs.sort((a, b) => a - b);
    this.#dirty.clear();
    return xs;
  }

  // keepDirty marks these files dirty again. A failed save calls it.
  keepDirty(xs: readonly number[]) {
    for (const i of xs) this.#dirty.add(i);
  }

  // open loads each ent's varints from raw and builds one bitmap per code.
  // A zero count takes no codes. A bad count or a short raw is InvalidMessage.
  static open(
    counts: ArrayLike<number>,
    raw: Uint8Array,
    maxEnts: number = tagMapEntMaxNum,
    maxTags: number = tagMapTagsMaxNum,
  ): ValStat<TagMap> {
    if (counts.length > maxEnts) return err(Status.VarLimitExceeded);
    const map = new TagMap(maxEnts, maxTags);
    map.#totalEnts = counts.length;
    const lists = new Map<number, number[]>();
    const slot = uvar;
    let p = 0;
    let peak = 0;

    // Read each ent's codes. A repeated code on one ent is stored once.
    for (let e = 0; e < counts.length; e++) {
      const need = counts[e];
      if (need === undefined || !Number.isInteger(need) || need < 0) {
        return err(Status.InvalidMessage);
      }
      if (need > maxTags || need > tagMapTagsMaxNum) {
        return err(Status.VarLimitExceeded);
      }
      const seen: number[] = [];
      for (let j = 0; j < need; j++) {
        p = readVarU32(raw, p);
        if (p < 0) return err(Status.InvalidMessage);
        const v = slot[0] ?? 0;
        if (seen.indexOf(v) >= 0) continue;
        seen.push(v);
        const list = lists.get(v);
        if (list === undefined) lists.set(v, [e]);
        else list.push(e);
      }
      if (seen.length > peak) peak = seen.length;
    }
    if (p !== raw.length) return err(Status.InvalidMessage);

    // One bitmap per code. Members were appended in ent order.
    for (const [code, list] of lists) {
      const runs = Runs.fromMembers(list, list.length);
      if (runs === undefined) return err(Status.InvalidMessage);
      map.#runs.set(code, runs);
    }
    map.#peak = peak;
    return ok(map);
  }

  // openBytes reads the bitmap file bytes returns.
  // num, when passed, is the ent count from the count file.
  static openBytes(
    raw: Uint8Array,
    maxEnts: number = tagMapEntMaxNum,
    maxTags: number = tagMapTagsMaxNum,
    num?: number,
  ): ValStat<TagMap> {
    if (raw.byteLength < 8) return err(Status.InvalidMessage);
    const ents = readU32(raw, 0);
    const tags = readU32(raw, 4);
    if (ents > maxEnts || ents > tagMapEntMaxNum) {
      return err(Status.VarLimitExceeded);
    }
    if (num !== undefined && num !== ents) return err(Status.InvalidMessage);
    const cap = maxTags < tagMapTagsMaxNum ? maxTags : tagMapTagsMaxNum;
    if (ents === 0 && tags !== 0) return err(Status.InvalidMessage);
    if (ents > 0 && tags > ents * cap) return err(Status.VarLimitExceeded);
    if (raw.byteLength < 8 + tags * 16) return err(Status.InvalidMessage);

    // Each tag is a code, then its runs. Codes ascend.
    const map = new TagMap(maxEnts, maxTags);
    map.#totalEnts = ents;
    const counts = ents === 0 ? undefined : new Uint32Array(ents);
    let p = 8;
    let prev = -1;
    for (let t = 0; t < tags; t++) {
      if (p + 4 > raw.byteLength) return err(Status.InvalidMessage);
      const code = readU32(raw, p);
      p += 4;
      if (code <= prev) return err(Status.InvalidMessage);
      prev = code;
      const read = Runs.read(raw, p, ents);
      if (read === undefined) return err(Status.InvalidMessage);
      const [runs, next] = read;
      p = next;
      if (counts !== undefined) {
        const hi = runs.tally(counts, cap);
        if (hi === undefined) return err(Status.VarLimitExceeded);
        if (hi > map.#peak) map.#peak = hi;
      }
      map.#runs.set(code, runs);
    }
    if (p < raw.byteLength) return err(Status.ExtraBodyContent);
    return ok(map);
  }

  // getTags returns ent i's codes in ascending order, or undefined when i has none.
  getTags(i: EntIndex): TagCode[] | undefined {
    if (!Number.isInteger(i) || i < 0 || i >= this.#totalEnts) return undefined;
    const out: TagCode[] = [];
    for (const [code, runs] of this.#runs) {
      if (runs.has(i)) out.push(code);
    }
    if (out.length === 0) return undefined;
    out.sort((a, b) => a - b);
    return out;
  }

  // count returns ent i's tag count, 0 when i has none, or undefined when i is unset.
  count(i: EntIndex): number | undefined {
    if (!Number.isInteger(i) || i < 0 || i >= this.#totalEnts) return undefined;
    let n = 0;
    for (const runs of this.#runs.values()) {
      if (runs.has(i)) n++;
    }
    return n;
  }

  // bytes returns the ent count, then each tag's runs, codes ascending.
  bytes(): Uint8Array {
    const codes: number[] = [];
    for (const code of this.#runs.keys()) codes.push(code);
    codes.sort((a, b) => a - b);
    let runs = 0;
    for (const code of codes) runs += this.#runs.get(code)?.n ?? 0;
    const raw = new Uint8Array(8 + codes.length * 12 + runs * 4);
    putU32(raw, 0, this.#totalEnts);
    putU32(raw, 4, codes.length);
    let p = 8;
    for (const code of codes) {
      const bitmap = this.#runs.get(code);
      if (bitmap === undefined) continue;
      putU32(raw, p, code);
      p = bitmap.write(raw, p + 4);
    }
    return raw;
  }

  // getEnts returns the ents that carry tag code t, or undefined when none do.
  // The list is a copy.
  getEnts(t: TagCode): Uint32Array | undefined {
    if (!u32(t)) return undefined;
    return this.#runs.get(t)?.ents();
  }

  // setTags stores the codes on ent e and extends the map through e.
  setTags(e: EntIndex, t: TagCode[]): ValStat<EntIndex> {
    // A bad index is OutOfBounds. Past the cap is VarLimitExceeded.
    if (!Number.isInteger(e) || e < 0) return err(Status.OutOfBounds);
    if (e >= this.maxEnts) return err(Status.VarLimitExceeded);
    if (t.length > this.maxTags || t.length > tagMapTagsMaxNum) {
      return err(Status.VarLimitExceeded);
    }

    // Keep the first of each code, then store them in ascending order.
    const next: TagCode[] = [];
    for (const c of t) {
      if (!u32(c)) return err(Status.InvalidParam);
      if (next.indexOf(c) < 0) next.push(c);
    }
    next.sort((a, b) => a - b);

    // The same codes leave the file clean. Ents in a grown gap have no tags.
    const prev = e < this.#totalEnts ? this.getTags(e) : undefined;
    if (e < this.#totalEnts && sameCodes(prev, next)) return ok(e);
    const prevN = prev?.length ?? 0;
    if (e >= this.#totalEnts) this.#totalEnts = e + 1;

    // Drop codes e lost, then add the ones it gained.
    const had = prev ?? [];
    for (const c of had) {
      if (next.indexOf(c) < 0) this.#set(c, e, false);
    }
    for (const c of next) {
      if (had.indexOf(c) < 0) this.#set(c, e, true);
    }
    if (next.length > this.#peak) this.#peak = next.length;
    else if (prevN === this.#peak && next.length < prevN) {
      this.#peak = this.#repeak();
    }
    this.#dirty.add(0);
    return ok(e);
  }

  // over reports whether some ent holds more than cap codes.
  over(cap: number): boolean {
    return this.#peak > cap;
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

  // writeChunk encodes the bitmap file. The only index is 0.
  writeChunk(i: number): ValStat<Uint8Array> {
    if (this.chunkCount !== 1 || i !== 0) return err(Status.InvalidParam);
    return ok(this.bytes());
  }

  // set turns code on or off for ent e.
  #set(code: TagCode, e: number, on: boolean) {
    let runs = this.#runs.get(code);
    if (!on) {
      if (runs === undefined) return;
      runs.turn(e, false);
      if (runs.n === 0) this.#runs.delete(code);
      return;
    }
    if (runs === undefined) {
      runs = new Runs();
      this.#runs.set(code, runs);
    }
    runs.turn(e, true);
  }

  // repeak is the most codes one ent carries now.
  #repeak(): number {
    let hi = 0;
    for (let e = 0; e < this.#totalEnts; e++) {
      let n = 0;
      for (const runs of this.#runs.values()) {
        if (runs.has(e)) n++;
      }
      if (n > hi) hi = n;
    }
    return hi;
  }
}
