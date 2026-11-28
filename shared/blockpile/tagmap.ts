// TagMap maps an ent index to its tag codes and a tag code back to ent indexes.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { readN, varU32Bytes, writeVarU32 } from "./bytes.ts";
import { tagMapEntMaxNum, tagMapTagsMaxNum } from "./consts.ts";
import { StrDict } from "./strdict.ts";
import { EntIndex, TagCode } from "./types.ts";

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

// TagMap holds each ent's tag codes and the ents that carry each code.
export class TagMap {
  // byEnt is the tag codes on each ent.
  #byEnt = new Map<EntIndex, TagCode[]>();
  // byTag is the ents that carry each tag code.
  #byTag = new Map<TagCode, EntIndex[]>();
  #numEnts = 0;

  // constructor sets maxEnts and maxTags, the caps open and setTags enforce.
  constructor(
    readonly maxEnts: number = tagMapEntMaxNum,
    readonly maxTags: number = tagMapTagsMaxNum,
  ) {}

  // num is how many ents the map holds.
  get num(): number {
    return this.#numEnts;
  }

  // open loads each ent's varints from raw and builds both maps.
  static open(
    counts: ArrayLike<number>,
    raw: Uint8Array,
    maxEnts: number = tagMapEntMaxNum,
    maxTags: number = tagMapTagsMaxNum,
  ): ValStat<TagMap> {
    if (counts.length > maxEnts) return err(Status.VarLimitExceeded);
    const map = new TagMap(maxEnts, maxTags);
    map.#numEnts = counts.length;
    let p = 0;
    for (let e: EntIndex = 0; e < map.#numEnts; e++) {
      const n = counts[e];
      if (n === undefined || !Number.isInteger(n) || n < 0) {
        return err(Status.InvalidMessage);
      }
      if (n > maxTags) return err(Status.VarLimitExceeded);
      const codes = new Array<TagCode>(n);
      const [next, readSt] = readN(raw, p, n, codes);
      if (readSt !== Status.Success) return err(readSt);
      const [, tagSt] = map.setTags(e, codes);
      if (tagSt !== Status.Success) return err(tagSt);
      p = next;
    }
    if (p !== raw.length) return err(Status.InvalidMessage);
    return ok(map);
  }

  // getTags returns the tag codes stored for ent i, or undefined when i has none.
  getTags(i: EntIndex): TagCode[] | undefined {
    return this.#byEnt.get(i);
  }

  // count returns ent i's tag count, 0 when i has none, or undefined when i is unset.
  count(i: EntIndex): number | undefined {
    if (!Number.isInteger(i) || i < 0 || i >= this.#numEnts) return undefined;
    return this.#byEnt.get(i)?.length ?? 0;
  }

  // bytes returns every ent's codes as unsigned varints, in ent order.
  bytes(): Uint8Array {
    let n = 0;
    for (let e: EntIndex = 0; e < this.#numEnts; e++) {
      const codes = this.#byEnt.get(e);
      for (const c of codes ?? []) n += varU32Bytes(c);
    }
    const raw = new Uint8Array(n);
    let p = 0;
    for (let e: EntIndex = 0; e < this.#numEnts; e++) {
      const codes = this.#byEnt.get(e);
      for (const c of codes ?? []) p += writeVarU32(raw, p, c);
    }
    return raw;
  }

  // getEnts returns the ents that carry tag code t, or undefined when none do.
  // The list is the map's. A later setTags changes it.
  getEnts(t: TagCode): EntIndex[] | undefined {
    return this.#byTag.get(t);
  }

  // grow sets num to at least n. A gap has no tags, and n past maxEnts is VarLimitExceeded.
  grow(n: number): Status {
    if (!Number.isInteger(n) || n < 0) return Status.InvalidParam;
    if (n > this.maxEnts) return Status.VarLimitExceeded;
    if (n > this.#numEnts) this.#numEnts = n;
    return Status.Success;
  }

  // setTags stores the codes on ent e, appending when e is num. A bad e is OutOfBounds, and past a cap is VarLimitExceeded.
  setTags(e: EntIndex, t: TagCode[]): ValStat<EntIndex> {
    if (!Number.isInteger(e) || e < 0 || e > this.#numEnts) {
      return err(Status.OutOfBounds);
    }
    if (e === this.#numEnts && this.#numEnts >= this.maxEnts) {
      return err(Status.VarLimitExceeded);
    }
    if (t.length > this.maxTags) return err(Status.VarLimitExceeded);
    const next: TagCode[] = [];
    for (const c of t) {
      if (next.indexOf(c) < 0) next.push(c);
    }
    if (e === this.#numEnts) this.#numEnts = e + 1;

    // Drop e from its current tags.
    const cur = this.#byEnt.get(e);
    for (const c of cur ?? []) {
      const ents = this.#byTag.get(c);
      if (ents === undefined) continue;
      const at = ents.indexOf(e);
      if (at >= 0) ents.splice(at, 1);
      if (ents.length === 0) this.#byTag.delete(c);
    }

    // Store the new codes and record e on each one.
    // An ent with no codes has no map entry.
    if (next.length === 0) this.#byEnt.delete(e);
    else this.#byEnt.set(e, next);
    for (const c of next) {
      let ents = this.#byTag.get(c);
      if (ents === undefined) {
        ents = [];
        this.#byTag.set(c, ents);
      }
      ents.push(e);
    }
    return ok(e);
  }

  // internTags maps tag values to codes in dict. Non-strings, empties, and later duplicates are dropped.
  internTags(tags: unknown, dict: StrDict): ValStat<TagCode[]> {
    const names = tagNames(tags);
    if (names.length > this.maxTags) return err(Status.VarLimitExceeded);

    // A full dict is VarLimitExceeded. Names already stored keep their codes.
    const codes: TagCode[] = [];
    for (const s of names) {
      const [c, addSt] = dict.add(s);
      if (addSt !== Status.Success) return err(addSt);
      codes.push(c);
    }
    return ok(codes);
  }
}
