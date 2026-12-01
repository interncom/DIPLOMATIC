// BlockMap files for a pile, one file per body-block map.

import { Decoder, encodeStruct } from "../../codec.ts";
import { blockMapCodec as mapCodec } from "../../codecs/blockmap.ts";
import { Status } from "../../consts.ts";
import { err, ValStat } from "../../valstat.ts";
import { BlockMap } from "../blockmap.ts";
import { IPileStorage } from "./block.ts";
import { pilePath } from "./name.ts";

// blockMapCodec reads and writes one BlockMap file.
export const blockMapCodec = mapCodec();

// blockmapPath is the filename for name, like blockmap-bodies.map.
export function blockmapPath(name: string): ValStat<string> {
  return pilePath("blockmap", name, "map");
}

// saveBlockMap writes map to the file for name.
export async function saveBlockMap(
  storage: IPileStorage,
  name: string,
  map: BlockMap,
): Promise<ValStat<void>> {
  const [path, pst] = blockmapPath(name);
  if (pst !== Status.Success) return err(pst);
  const [bytes, st] = encodeStruct(blockMapCodec, map);
  if (st !== Status.Success) return err(st);
  return storage.write(path, bytes);
}

// loadBlockMap reads the file for name and returns that map.
export async function loadBlockMap(
  storage: IPileStorage,
  name: string,
): Promise<ValStat<BlockMap>> {
  const [path, pst] = blockmapPath(name);
  if (pst !== Status.Success) return err(pst);

  // Read the file and open the map.
  const [bytes, st] = await storage.read(path);
  if (st !== Status.Success) return err(st);
  return new Decoder(bytes).readStruct(blockMapCodec);
}
