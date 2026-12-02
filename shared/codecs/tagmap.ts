// Encodes a TagMap as one run-length bitmap per tag code.

import { tagMapEntMaxNum, tagMapTagsMaxNum } from "../blockpile/consts.ts";
import { TagMap } from "../blockpile/tagmap.ts";
import { ICodecStruct } from "../codec.ts";
import { Status } from "../consts.ts";
import { err } from "../valstat.ts";

// tagMapCodec reads and writes one TagMap.
// maxEnts caps how many ents the map may hold.
// maxTags caps how many codes one ent may hold.
export function tagMapCodec(
  maxEnts: number = tagMapEntMaxNum,
  maxTags: number = tagMapTagsMaxNum,
): ICodecStruct<TagMap> {
  return {
    encode(enc, map) {
      if (map.num > maxEnts || map.num > map.maxEnts) {
        return Status.VarLimitExceeded;
      }
      if (map.over(maxTags) || map.over(map.maxTags)) {
        return Status.VarLimitExceeded;
      }
      enc.writeBytes(map.bytes());
      return Status.Success;
    },

    decode(dec) {
      const n = dec.remaining();
      const [raw, st] = dec.readBytes(n, { zeroCopy: true });
      if (st !== Status.Success) return err(st);
      if (raw === undefined) return err(Status.InvalidMessage);
      return TagMap.openBytes(raw, maxEnts, maxTags);
    },
  };
}
