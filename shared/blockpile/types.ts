// Types used by BlockPile.

import type { BlockMap } from "./blockmap.ts";
import type { BytesDict } from "./bytesdict.ts";
import type { Column } from "./column.ts";
import type { StrDict } from "./strdict.ts";
import type { TagMap } from "./tagmap.ts";

// TagCode is the dictionary number of one tag on an ent.
export type TagCode = number;

// EntIndex is where an ent sits in a TagMap, starting at 0.
export type EntIndex = number;

// PileHeads is the columns, dicts, and block map, without body blocks.
export type PileHeads = {
  crds: Column;
  upds: Column;
  pids: Column;
  typs: Column;
  ctrs: Column;
  eids: BytesDict;
  typDict: StrDict;
  tagDict: StrDict;
  tags: TagMap;
  blockMap: BlockMap;
};
