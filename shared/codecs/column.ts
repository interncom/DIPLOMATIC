// Encodes a Column as packed fixed-width slots.

import { Column } from "../blockpile/column.ts";
import { ICodecStruct } from "../codec.ts";
import { Status } from "../consts.ts";
import { err } from "../valstat.ts";

// columnCodec reads and writes a Column of the given width.
// The bytes are the slots, back to back, with no count prefix.
// A length that is not a multiple of width is InvalidMessage.
export function columnCodec(width: number): ICodecStruct<Column> {
  return {
    encode(enc, col) {
      if (width < 1 || col.width !== width) return Status.InvalidParam;
      enc.writeBytes(col.bytes());
      return Status.Success;
    },

    decode(dec) {
      if (width < 1) return err(Status.InvalidParam);
      const n = dec.remaining();
      if (n % width !== 0) return err(Status.InvalidMessage);

      // View the packed slots. open keeps that view.
      const [raw, st] = dec.readBytes(n, { zeroCopy: true });
      if (st !== Status.Success) return err(st);
      return Column.open(width, raw);
    },
  };
}
