// TagMap maps an ent index to its tag codes and a tag code back to ent indexes.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { readN, varU32Bytes, writeVarU32 } from "./bytes.ts";
import { tagMapEntMaxNum, tagMapTagsMaxNum } from "./consts.ts";
import { EntIndex, TagCode } from "./types.ts";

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
      const next = readN(raw, p, n, codes);
      if (next === undefined || map.setTags(e, codes) === undefined) {
        return err(Status.InvalidMessage);
      }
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

  // setTags stores the tag codes on ent e, appending when e is num.
  setTags(e: EntIndex, t: TagCode[]): EntIndex | undefined {
    if (!Number.isInteger(e) || e < 0 || e > this.#numEnts) return undefined;
    if (e === this.#numEnts && this.#numEnts >= this.maxEnts) return undefined;
    if (t.length > this.maxTags) return undefined;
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
    return e;
  }
}
