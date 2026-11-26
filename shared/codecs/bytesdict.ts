// Encodes a BytesDict as packed fixed-width entries.

import { BytesDict } from "../blockpile/bytesdict.ts";
import { ICodecStruct } from "../codec.ts";
import { Status } from "../consts.ts";
import { err } from "../valstat.ts";

// bytesDictCodec reads and writes a BytesDict of the given width.
// The bytes are the entries, back to back, with no count prefix.
// A length that is not a multiple of width is InvalidMessage.
export function bytesDictCodec(width: number): ICodecStruct<BytesDict> {
  return {
    encode(enc, dict) {
      if (width < 1 || dict.width !== width) return Status.InvalidParam;
      enc.writeBytes(dict.bytes());
      return Status.Success;
    },

    decode(dec) {
      if (width < 1) return err(Status.InvalidParam);
      const n = dec.remaining();
      if (n % width !== 0) return err(Status.InvalidMessage);

      // View the packed entries. open keeps that view.
      const [raw, st] = dec.readBytes(n, { zeroCopy: true });
      if (st !== Status.Success) return err(st);
      return BytesDict.open(width, raw);
    },
  };
}
