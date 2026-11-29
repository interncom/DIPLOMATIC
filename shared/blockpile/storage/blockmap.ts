// BlockMap files for a pile, one file per body-block map.

import { Decoder, encodeStruct } from "../../codec.ts";
import { blockMapCodec } from "../../codecs/blockmap.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { BlockMap } from "../blockmap.ts";
import { IPileStorage } from "./block.ts";
import { pilePath } from "./name.ts";

// blockmapCodec reads and writes one BlockMap.
const blockmapCodec = blockMapCodec();

// blockmapPath is the filename for name, like blockmap-bodies.map.
function blockmapPath(name: string): ValStat<string> {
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
  if (path === undefined) return err(Status.InvalidParam);

  // Encode the block count and pairs, then write those bytes.
  const [bytes, st] = encodeStruct(blockmapCodec, map);
  if (st !== Status.Success) return err(st);
  if (bytes === undefined) return err(Status.InvalidMessage);
  return await storage.write(path, bytes);
}

// loadBlockMap reads the file for name and returns that map.
export async function loadBlockMap(
  storage: IPileStorage,
  name: string,
): Promise<ValStat<BlockMap>> {
  const [path, pst] = blockmapPath(name);
  if (pst !== Status.Success) return err(pst);
  if (path === undefined) return err(Status.InvalidParam);

  // Read the file and open the map.
  const [bytes, st] = await storage.read(path);
  if (st !== Status.Success) return err(st);
  if (bytes === undefined) return err(Status.InvalidMessage);
  const dec = new Decoder(bytes);
  const [map, mst] = dec.readStruct(blockmapCodec);
  if (mst !== Status.Success) return err(mst);
  if (map === undefined) return err(Status.InvalidMessage);
  return ok(map);
}
