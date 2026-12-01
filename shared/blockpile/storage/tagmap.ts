// TagMap files for a pile, one file per tag map.

import { Decoder, encodeStruct, ICodecStruct } from "../../codec.ts";
import { tagMapCodec as mapCodec } from "../../codecs/tagmap.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { TagMap } from "../tagmap.ts";
import { IPileStorage } from "./block.ts";
import { pilePath } from "./name.ts";

const slots = mapCodec();

// tagMapCodec reads and writes one TagMap file.
export const tagMapCodec: ICodecStruct<TagMap> = {
  encode(enc, map) {
    return slots.encode(enc, map);
  },

  decode(dec) {
    const [map, st] = slots.decode(dec);
    if (st !== Status.Success) return err(st);

    // A file is one map. Bytes after it are ExtraBodyContent.
    if (!dec.done()) return err(Status.ExtraBodyContent);
    return ok(map);
  },
};

// tagmapPath is the filename for name, like tagmap-tags.tag.
export function tagmapPath(name: string): ValStat<string> {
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
  const [bytes, st] = encodeStruct(tagMapCodec, map);
  if (st !== Status.Success) return err(st);
  return storage.write(path, bytes);
}

// loadTagMap reads the file for name and returns that map.
export async function loadTagMap(
  storage: IPileStorage,
  name: string,
): Promise<ValStat<TagMap>> {
  const [path, pst] = tagmapPath(name);
  if (pst !== Status.Success) return err(pst);

  // Read the file and open the map. Caps are not in the file.
  const [bytes, st] = await storage.read(path);
  if (st !== Status.Success) return err(st);
  return new Decoder(bytes).readStruct(tagMapCodec);
}
