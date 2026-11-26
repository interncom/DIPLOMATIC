// Encodes a StrDict as a sequence of varstrings.

import { StrDict } from "../blockpile/strdict.ts";
import { ICodecStruct } from "../codec.ts";
import { Status } from "../consts.ts";
import { err, ok } from "../valstat.ts";

// strDictStrMaxLen is the limit on length of a string entry, in UTF-8 bytes.
export const strDictStrMaxLen = 10_000;

// strDictCodec writes each string in index order, with no count prefix.
// A string past the byte cap is VarLimitExceeded.
// A duplicate string on decode is InvalidMessage.
export const strDictCodec: ICodecStruct<StrDict> = {
  encode(enc, dict) {
    // Write each string in index order.
    for (const s of dict) {
      const st = enc.writeVarString(s, strDictStrMaxLen);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  },

  decode(dec) {
    const dict = new StrDict();
    let num = 0;
    while (!dec.done()) {
      // Read one varstring.
      const [s, s1] = dec.readVarString(strDictStrMaxLen);
      if (s1 !== Status.Success) return err(s1);

      // Append s. A duplicate returns an earlier index.
      const i = dict.add(s);
      if (i !== num) return err(Status.InvalidMessage);
      num++;
    }
    return ok(dict);
  },
};
