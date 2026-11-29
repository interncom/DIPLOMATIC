// Encodes a StrDict as the block codec of its strings.

import { Block, blockSoftMaxLen } from "../blockpile/block.ts";
import { StrDict, strDictMaxNum } from "../blockpile/strdict.ts";
import { ICodecStruct } from "../codec.ts";
import { Status } from "../consts.ts";
import { err, ValStat } from "../valstat.ts";
import { blockCodec } from "./block.ts";

// dictFromBlock indexes the strings in block.
function dictFromBlock(block: Block): ValStat<StrDict> {
  const lengths: number[] = [];
  let sum = 0;
  for (let i = 0; i < block.num; i++) {
    const n = block.len(i);
    if (n === undefined) return err(Status.InvalidMessage);
    lengths.push(n);
    sum += n;
  }

  // Pack the entries. A 0-length string has no bytes.
  const raw = new Uint8Array(sum);
  let off = 0;
  for (let i = 0; i < lengths.length; i++) {
    const n = lengths[i] ?? 0;
    if (n === 0) continue;
    const entry = block.get(i);
    if (entry === undefined) return err(Status.InvalidMessage);
    raw.set(entry, off);
    off += n;
  }
  return StrDict.open(lengths, raw, block.soft, block.maxEntries);
}

// strDictCodec reads and writes one StrDict as its string block.
export function strDictCodec(
  soft: number = blockSoftMaxLen,
  maxEntries: number = strDictMaxNum,
): ICodecStruct<StrDict> {
  const blocks = blockCodec(soft, maxEntries);
  return {
    encode(enc, dict) {
      return blocks.encode(enc, dict.block);
    },

    decode(dec) {
      // soft is not on the wire. This decode applies the codec soft.
      const [block, st] = blocks.decode(dec);
      if (st !== Status.Success) return err(st);
      if (block === undefined) return err(Status.InvalidMessage);
      return dictFromBlock(block);
    },
  };
}
