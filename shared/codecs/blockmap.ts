// Encodes a BlockMap as a block count, then each pair.

import { BlockMap } from "../blockpile/blockmap.ts";
import { ICodecStruct } from "../codec.ts";
import { Status } from "../consts.ts";
import { err } from "../valstat.ts";

// blockMapCodec reads and writes one BlockMap.
export function blockMapCodec(): ICodecStruct<BlockMap> {
  return {
    encode(enc, map) {
      enc.writeBytes(map.bytes());
      return Status.Success;
    },

    decode(dec) {
      const n = dec.remaining();
      const [raw, st] = dec.readBytes(n, { zeroCopy: true });
      if (st !== Status.Success) return err(st);
      if (raw === undefined) return err(Status.InvalidMessage);
      return BlockMap.open(raw);
    },
  };
}
