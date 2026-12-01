// Caps for a TagMap, and the pile chunk sizes.

import { byteOrderCap } from "./byteorder.ts";

// tagMapEntMaxNum is the most ents one map holds.
export const tagMapEntMaxNum = 1_048_576;

// tagIdxBytes is the width of one ent's tag count.
// One byte indexes 255 tags. Two bytes indexes 65535.
export const tagIdxBytes = 1;

// tagMapTagsMaxNum is the most tag codes one ent holds.
export const tagMapTagsMaxNum = (1 << (8 * tagIdxBytes)) - 1;

// chunkBytes is the pile chunk size.
// Edit it to resize eid, column, tag, and order-leaf chunks together.
// Point one name below at another number to try that file alone.
export const chunkBytes = 16 * 1024;

// orderLeavesPerFile is how many key-order leaves share one file.
// A full leaf is byteOrderCap indexes, four bytes each.
export const orderLeavesPerFile = Math.max(
  1,
  Math.floor(chunkBytes / (byteOrderCap * 4)),
);

// eidChunkBytes is the packed bytes one eid chunk holds.
export const eidChunkBytes = chunkBytes;

// colChunkBytes is the packed bytes one column chunk holds.
export const colChunkBytes = chunkBytes;

// tagChunkBytes is the count bytes one tag chunk holds.
// That range's codes follow the counts.
export const tagChunkBytes = chunkBytes;
