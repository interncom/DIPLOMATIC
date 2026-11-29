// BytesDict files for a pile, one file per byte dict.

import { Decoder, encodeStruct } from "../../codec.ts";
import { bytesDictCodec } from "../../codecs/bytesdict.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { BytesDict } from "../bytesdict.ts";
import { IPileStorage } from "./block.ts";
import { pilePath } from "./name.ts";

// bytesdictCodec reads and writes one BytesDict.
const bytesdictCodec = bytesDictCodec();

// bytesdictPath is the filename for name, like bytesdict-eids.byt.
function bytesdictPath(name: string): ValStat<string> {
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
  if (path === undefined) return err(Status.InvalidParam);

  // Encode the directory, the entries, and the key order, then write those bytes.
  const [bytes, st] = encodeStruct(bytesdictCodec, dict);
  if (st !== Status.Success) return err(st);
  if (bytes === undefined) return err(Status.InvalidMessage);
  return await storage.write(path, bytes);
}

// loadBytesDict reads the file for name and returns that dict.
export async function loadBytesDict(
  storage: IPileStorage,
  name: string,
): Promise<ValStat<BytesDict>> {
  const [path, pst] = bytesdictPath(name);
  if (pst !== Status.Success) return err(pst);
  if (path === undefined) return err(Status.InvalidParam);

  // Read the file and open the dict.
  const [bytes, st] = await storage.read(path);
  if (st !== Status.Success) return err(st);
  if (bytes === undefined) return err(Status.InvalidMessage);
  const dec = new Decoder(bytes);
  const [dict, dst] = dec.readStruct(bytesdictCodec);
  if (dst !== Status.Success) return err(dst);
  if (dict === undefined) return err(Status.InvalidMessage);
  if (!dec.done()) return err(Status.ExtraBodyContent);
  return ok(dict);
}
