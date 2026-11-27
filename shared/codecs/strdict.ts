// Encodes a StrDict as a Block directory of UTF-8 lengths, then the bytes.

import { Block, blockSoftMaxLen } from "../blockpile/block.ts";
import { StrDict } from "../blockpile/strdict.ts";
import { ICodecStruct } from "../codec.ts";
import { Status } from "../consts.ts";
import { err, ok } from "../valstat.ts";
import { blockCodec } from "./block.ts";

// strDictStrMaxLen is the limit on length of a string entry, in UTF-8 bytes.
export const strDictStrMaxLen = 10_000;

// strDictMaxNum is the most strings one dict encodes. A body block stays smaller.
export const strDictMaxNum = 1_048_576;

const utf8 = new TextEncoder();
const text = new TextDecoder();
const entries = blockCodec(blockSoftMaxLen, strDictMaxNum);

// strDictCodec writes each string in index order.
// A string past the byte cap, or a dict past strDictMaxNum, is VarLimitExceeded.
// A duplicate string on decode is InvalidMessage.
export const strDictCodec: ICodecStruct<StrDict> = {
  encode(enc, dict) {
    // Pack each string into a Block so the directory codec can write it.
    const block = new Block(blockSoftMaxLen, strDictMaxNum);
    for (const s of dict) {
      const bytes = utf8.encode(s);
      if (bytes.byteLength > strDictStrMaxLen) return Status.VarLimitExceeded;
      if (block.append(bytes) === undefined) return Status.VarLimitExceeded;
    }
    return entries.encode(enc, block);
  },

  decode(dec) {
    const [block, bst] = entries.decode(dec);
    if (bst !== Status.Success) return err(bst);

    // Turn each entry's bytes into a string. A repeat is not a new index.
    const dict = new StrDict();
    for (let i = 0; i < block.num; i++) {
      const entry = block.get(i);
      if (entry === undefined) return err(Status.InvalidMessage);
      if (entry.byteLength > strDictStrMaxLen) {
        return err(Status.VarLimitExceeded);
      }
      const s = text.decode(entry);
      if (dict.add(s) !== i) return err(Status.InvalidMessage);
    }
    return ok(dict);
  },
};
