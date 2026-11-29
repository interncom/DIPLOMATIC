// TagMap files for a pile, one file per tag map.

import { Decoder, encodeStruct } from "../../codec.ts";
import { tagMapCodec } from "../../codecs/tagmap.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { TagMap } from "../tagmap.ts";
import { IPileStorage } from "./block.ts";
import { pilePath } from "./name.ts";

// tagmapCodec reads and writes one TagMap at the default caps.
const tagmapCodec = tagMapCodec();

// tagmapPath is the filename for name, like tagmap-tags.tag.
function tagmapPath(name: string): ValStat<string> {
  return pilePath("tagmap", name, "tag");
}

// saveTagMap writes map to the file for name.
export async function saveTagMap(
  storage: IPileStorage,
  name: string,
  map: TagMap,
): Promise<ValStat<void>> {
  const [path, pst] = tagmapPath(name);
  if (pst !== Status.Success) return err(pst);
  if (path === undefined) return err(Status.InvalidParam);

  // Encode the tag counts and varints, then write those bytes.
  const [bytes, st] = encodeStruct(tagmapCodec, map);
  if (st !== Status.Success) return err(st);
  if (bytes === undefined) return err(Status.InvalidMessage);
  return await storage.write(path, bytes);
}

// loadTagMap reads the file for name and returns that map.
export async function loadTagMap(
  storage: IPileStorage,
  name: string,
): Promise<ValStat<TagMap>> {
  const [path, pst] = tagmapPath(name);
  if (pst !== Status.Success) return err(pst);
  if (path === undefined) return err(Status.InvalidParam);

  // Read the file and open the map. Caps are not in the file.
  const [bytes, st] = await storage.read(path);
  if (st !== Status.Success) return err(st);
  if (bytes === undefined) return err(Status.InvalidMessage);
  const dec = new Decoder(bytes);
  const [map, mst] = dec.readStruct(tagmapCodec);
  if (mst !== Status.Success) return err(mst);
  if (map === undefined) return err(Status.InvalidMessage);
  if (!dec.done()) return err(Status.ExtraBodyContent);
  return ok(map);
}
