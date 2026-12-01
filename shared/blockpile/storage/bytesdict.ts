// BytesDict files for a pile, one file per byte dict.

import { Decoder, encodeStruct, ICodecStruct } from "../../codec.ts";
import { bytesDictCodec as dictCodec } from "../../codecs/bytesdict.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { BytesDict } from "../bytesdict.ts";
import { IPileStorage } from "./block.ts";
import { pilePath } from "./name.ts";

const slots = dictCodec();

// bytesDictCodec reads and writes one BytesDict file.
export const bytesDictCodec: ICodecStruct<BytesDict> = {
  encode(enc, dict) {
    return slots.encode(enc, dict);
  },

  decode(dec) {
    const [dict, st] = slots.decode(dec);
    if (st !== Status.Success) return err(st);

    // A file is one dict. Bytes after it are ExtraBodyContent.
    if (!dec.done()) return err(Status.ExtraBodyContent);
    return ok(dict);
  },
};

// bytesdictPath is the filename for name, like bytesdict-eids.byt.
export function bytesdictPath(name: string): ValStat<string> {
  return pilePath("bytesdict", name, "byt");
}

// saveBytesDict writes dict to the file for name.
export async function saveBytesDict(
  storage: IPileStorage,
  name: string,
  dict: BytesDict,
): Promise<ValStat<void>> {
  const [path, pst] = bytesdictPath(name);
  if (pst !== Status.Success) return err(pst);
  const [bytes, st] = encodeStruct(bytesDictCodec, dict);
  if (st !== Status.Success) return err(st);
  return storage.write(path, bytes);
}

// loadBytesDict reads the file for name and returns that dict.
export async function loadBytesDict(
  storage: IPileStorage,
  name: string,
): Promise<ValStat<BytesDict>> {
  const [path, pst] = bytesdictPath(name);
  if (pst !== Status.Success) return err(pst);

  // Read the file and open the dict.
  const [bytes, st] = await storage.read(path);
  if (st !== Status.Success) return err(st);
  return new Decoder(bytes).readStruct(bytesDictCodec);
}
