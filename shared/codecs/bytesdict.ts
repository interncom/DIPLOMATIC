// Encodes a BytesDict as a length directory, the packed entries, then the key order.

import { varU32MaxBytes, writeVarU32 } from "../blockpile/bytes.ts";
import { BytesDict } from "../blockpile/bytesdict.ts";
import { ICodecStruct } from "../codec.ts";
import { Status } from "../consts.ts";
import { err } from "../valstat.ts";

// bytesDictCodec reads and writes one BytesDict.
// The directory is a count, then each entry's byte length.
// The payload is the entries, back to back.
// The key order is num little-endian u32s. Load packs them into leaves.
export function bytesDictCodec(): ICodecStruct<BytesDict> {
  return {
    encode(enc, dict) {
      // One buffer for the directory. Each varint is at most varU32MaxBytes.
      const dir = new Uint8Array((dict.num + 1) * varU32MaxBytes);
      let p = writeVarU32(dir, 0, dict.num);
      for (let i = 0; i < dict.num; i++) {
        const n = dict.len(i);
        if (n === undefined) return Status.InvalidMessage;
        p += writeVarU32(dir, p, n);
      }

      enc.writeBytes(dir.subarray(0, p));
      enc.writeBytes(dict.bytes(), { zeroCopy: true });
      enc.writeBytes(dict.keyOrder(), { zeroCopy: true });
      return Status.Success;
    },

    decode(dec) {
      const [num, sn] = dec.readVarInt(varU32MaxBytes);
      if (sn !== Status.Success) return err(sn);
      if (num === undefined || !Number.isInteger(num) || num < 0) {
        return err(Status.InvalidMessage);
      }

      // Read the directory and sum the entry lengths.
      const lengths: number[] = [];
      let sum = 0;
      for (let i = 0; i < num; i++) {
        const [n, st] = dec.readVarInt(varU32MaxBytes);
        if (st !== Status.Success) return err(st);
        if (n === undefined || !Number.isInteger(n) || n < 0) {
          return err(Status.InvalidMessage);
        }
        lengths.push(n);
        sum += n;
      }

      // View the packed entries. open keeps that view.
      const [raw, st] = dec.readBytes(sum, { zeroCopy: true });
      if (st !== Status.Success) return err(st);
      if (raw === undefined) return err(Status.InvalidMessage);

      // The key order is one u32 per entry.
      const [ord, ost] = dec.readBytes(num * 4, { zeroCopy: true });
      if (ost !== Status.Success) return err(ost);
      if (ord === undefined) return err(Status.InvalidMessage);
      return BytesDict.open(lengths, raw, ord);
    },
  };
}
