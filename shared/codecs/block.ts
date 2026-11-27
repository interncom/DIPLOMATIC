// Encodes a Block as entry lengths, then the entry bytes.

import {
  Block,
  blockEntryMaxNum,
  blockSoftMaxLen,
} from "../blockpile/block.ts";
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

      // Write the directory: a count, then each length.
      const sn = enc.writeVarInt(block.num, varMaxLen);
      if (sn !== Status.Success) return sn;
      for (let i = 0; i < block.num; i++) {
        const entry = block.get(i);
        if (entry === undefined) return Status.InvalidMessage;
        const st = enc.writeVarInt(entry.byteLength, varMaxLen);
        if (st !== Status.Success) return st;
      }

      // Write each entry's bytes, in order.
      for (let i = 0; i < block.num; i++) {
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
