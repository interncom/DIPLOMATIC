// StrDict files for a pile, one file per string dict.

import { Decoder, encodeStruct, ICodecStruct } from "../../codec.ts";
import { strDictCodec as dictCodec } from "../../codecs/strdict.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { StrDict } from "../strdict.ts";
import { IPileStorage } from "./block.ts";
import { pilePath } from "./name.ts";

const slots = dictCodec();

// strDictCodec reads and writes one StrDict file.
export const strDictCodec: ICodecStruct<StrDict> = {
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

// strdictPath is the filename for name, like strdict-typ.str.
export function strdictPath(name: string): ValStat<string> {
  return pilePath("strdict", name, "str");
}

// saveStrDict writes dict to the file for name.
export async function saveStrDict(
  storage: IPileStorage,
  name: string,
  dict: StrDict,
): Promise<ValStat<void>> {
  const [path, pst] = strdictPath(name);
  if (pst !== Status.Success) return err(pst);
  const [bytes, st] = encodeStruct(strDictCodec, dict);
  if (st !== Status.Success) return err(st);
  return storage.write(path, bytes);
}

// loadStrDict reads the file for name and returns that dict.
export async function loadStrDict(
  storage: IPileStorage,
  name: string,
): Promise<ValStat<StrDict>> {
  const [path, pst] = strdictPath(name);
  if (pst !== Status.Success) return err(pst);

  // Read the file and open the dict. soft is not in the file.
  const [bytes, st] = await storage.read(path);
  if (st !== Status.Success) return err(st);
  return new Decoder(bytes).readStruct(strDictCodec);
}
