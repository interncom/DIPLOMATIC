// StrDict files for a pile, one file per string dict.

import { Decoder, encodeStruct } from "../../codec.ts";
import { strDictCodec } from "../../codecs/strdict.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { StrDict } from "../strdict.ts";
import { IPileStorage } from "./block.ts";
import { pilePath } from "./name.ts";

// strdictCodec reads and writes one StrDict.
const strdictCodec = strDictCodec();

// strdictPath is the filename for name, like strdict-typ.str.
function strdictPath(name: string): ValStat<string> {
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
  if (path === undefined) return err(Status.InvalidParam);

  // Encode the dict, then write those bytes under the name.
  const [bytes, st] = encodeStruct(strdictCodec, dict);
  if (st !== Status.Success) return err(st);
  if (bytes === undefined) return err(Status.InvalidMessage);
  return await storage.write(path, bytes);
}

// loadStrDict reads the file for name and returns that dict.
export async function loadStrDict(
  storage: IPileStorage,
  name: string,
): Promise<ValStat<StrDict>> {
  const [path, pst] = strdictPath(name);
  if (pst !== Status.Success) return err(pst);
  if (path === undefined) return err(Status.InvalidParam);

  // Read the file and open the dict. soft is not in the file.
  const [bytes, st] = await storage.read(path);
  if (st !== Status.Success) return err(st);
  if (bytes === undefined) return err(Status.InvalidMessage);
  const dec = new Decoder(bytes);
  const [dict, dst] = dec.readStruct(strdictCodec);
  if (dst !== Status.Success) return err(dst);
  if (dict === undefined) return err(Status.InvalidMessage);
  if (!dec.done()) return err(Status.ExtraBodyContent);
  return ok(dict);
}
