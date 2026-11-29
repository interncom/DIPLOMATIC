// Encodes a Block as entry lengths, then the entry bytes.

import {
  Block,
  blockEntryMaxNum,
  blockSoftMaxLen,
} from "../blockpile/block.ts";
import { varU32MaxBytes, writeVarU32 } from "../blockpile/bytes.ts";
import { ICodecStruct } from "../codec.ts";
import { Status } from "../consts.ts";
import { err } from "../valstat.ts";

// varMaxLen is the longest varint encoding, in bytes.
const varMaxLen = 8;

// blockCodec reads and writes one Block.
// maxEntries caps how many entries the directory may list.
export function blockCodec(
  soft: number = blockSoftMaxLen,
  maxEntries: number = blockEntryMaxNum,
): ICodecStruct<Block> {
  return {
    encode(enc, block) {
      if (block.num > block.maxEntries || block.num > maxEntries) {
        return Status.VarLimitExceeded;
      }
      // writeVarU32 keeps 32 bits. A longer count does not fit.
      if (block.num > 0xffffffff) return Status.VarLimitExceeded;

      // One buffer for the directory. Each varint is at most varU32MaxBytes.
      const dir = new Uint8Array((block.num + 1) * varU32MaxBytes);
      let p = writeVarU32(dir, 0, block.num);
      for (let i = 0; i < block.num; i++) {
        const n = block.len(i);
        if (n === undefined) return Status.InvalidMessage;
        // writeVarU32 keeps 32 bits. A longer entry does not fit.
        if (n > 0xffffffff) return Status.VarLimitExceeded;
        p += writeVarU32(dir, p, n);
      }
      enc.writeBytes(dir.subarray(0, p));

      // Write each entry's bytes, in order. A 0-length entry has none.
      for (let i = 0; i < block.num; i++) {
        const n = block.len(i);
        if (n === undefined || n === 0) continue;
        const entry = block.get(i);
        if (entry === undefined) return Status.InvalidMessage;
        enc.writeBytes(entry, { zeroCopy: true });
      }
      return Status.Success;
    },

    decode(dec) {
      // soft is not on the wire. This decode applies the codec soft.
      const [num, sn] = dec.readVarInt(varMaxLen);
      if (sn !== Status.Success) return err(sn);
      if (num === undefined || !Number.isInteger(num) || num < 0) {
        return err(Status.InvalidMessage);
      }
      if (num > maxEntries) return err(Status.VarLimitExceeded);

      // Read the directory and sum the entry lengths.
      const lengths: number[] = [];
      let sum = 0;
      for (let i = 0; i < num; i++) {
        const [n, st] = dec.readVarInt(varMaxLen);
        if (st !== Status.Success) return err(st);
        if (n === undefined || !Number.isInteger(n) || n < 0) {
          return err(Status.InvalidMessage);
        }
        lengths.push(n);
        sum += n;
      }

      // View the payloads. open keeps a view of each entry.
      const [raw, st] = dec.readBytes(sum, { zeroCopy: true });
      if (st !== Status.Success) return err(st);
      if (raw === undefined) return err(Status.InvalidMessage);
      return Block.open(lengths, raw, soft, maxEntries);
    },
  };
}
