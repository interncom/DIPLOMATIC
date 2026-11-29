// Encodes a TagMap as a tag count per ent, a payload length, then the varints.

import { varU32MaxBytes, writeVarU32 } from "../blockpile/bytes.ts";
import { tagMapEntMaxNum, tagMapTagsMaxNum } from "../blockpile/consts.ts";
import { TagMap } from "../blockpile/tagmap.ts";
import { EntIndex } from "../blockpile/types.ts";
import { ICodecStruct } from "../codec.ts";
import { Status } from "../consts.ts";
import { err } from "../valstat.ts";

// varMaxLen is the longest varint encoding, in bytes.
const varMaxLen = 8;

// tagMapCodec reads and writes one TagMap.
// maxEnts caps how many ents the directory may list.
// maxTags caps how many codes one ent may list.
export function tagMapCodec(
  maxEnts: number = tagMapEntMaxNum,
  maxTags: number = tagMapTagsMaxNum,
): ICodecStruct<TagMap> {
  return {
    encode(enc, map) {
      if (map.num > map.maxEnts || map.num > maxEnts) {
        return Status.VarLimitExceeded;
      }
      // writeVarU32 keeps 32 bits. A longer count does not fit.
      if (
        map.num > 0xffffffff || maxTags > 0xffffffff ||
        map.maxTags > 0xffffffff
      ) {
        return Status.VarLimitExceeded;
      }

      // One buffer for the directory. Each varint is at most varU32MaxBytes.
      const dir = new Uint8Array((map.num + 1) * varU32MaxBytes);
      let p = writeVarU32(dir, 0, map.num);
      for (let i: EntIndex = 0; i < map.num; i++) {
        const n = map.count(i);
        if (n === undefined) return Status.InvalidMessage;
        if (n > map.maxTags || n > maxTags) return Status.VarLimitExceeded;
        p += writeVarU32(dir, p, n);
      }
      enc.writeBytes(dir.subarray(0, p));

      // Write the payload length, then the packed varints.
      const raw = map.bytes();
      const ln = enc.writeVarInt(raw.byteLength, varMaxLen);
      if (ln !== Status.Success) return ln;
      enc.writeBytes(raw, { zeroCopy: true });
      return Status.Success;
    },

    decode(dec) {
      const [num, sn] = dec.readVarInt(varMaxLen);
      if (sn !== Status.Success) return err(sn);
      if (num === undefined || !Number.isInteger(num) || num < 0) {
        return err(Status.InvalidMessage);
      }
      if (num > maxEnts) return err(Status.VarLimitExceeded);

      // Read the directory.
      const counts: number[] = [];
      for (let i: EntIndex = 0; i < num; i++) {
        const [n, st] = dec.readVarInt(varMaxLen);
        if (st !== Status.Success) return err(st);
        if (n === undefined || !Number.isInteger(n) || n < 0) {
          return err(Status.InvalidMessage);
        }
        if (n > maxTags) return err(Status.VarLimitExceeded);
        counts.push(n);
      }

      // View the packed varints. open keeps that view only while it decodes.
      const [len, lst] = dec.readVarInt(varMaxLen);
      if (lst !== Status.Success) return err(lst);
      if (len === undefined || !Number.isInteger(len) || len < 0) {
        return err(Status.InvalidMessage);
      }
      const byteCap = maxEnts * maxTags * varU32MaxBytes;
      if (!Number.isSafeInteger(byteCap) || len > byteCap) {
        return err(Status.VarLimitExceeded);
      }
      const [raw, st] = dec.readBytes(len, { zeroCopy: true });
      if (st !== Status.Success) return err(st);
      if (raw === undefined) return err(Status.InvalidMessage);
      return TagMap.open(counts, raw, maxEnts, maxTags);
    },
  };
}
