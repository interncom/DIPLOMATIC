// Caps for a TagMap, and the pile chunk sizes.

// tagMapEntMaxNum is the most ents one map holds.
export const tagMapEntMaxNum = 1_048_576;

// tagIdxBytes is the width of one ent's tag count.
// One byte indexes 255 tags. Two bytes indexes 65535.
export const tagIdxBytes = 1;

// tagMapTagsMaxNum is the most tag codes one ent holds.
export const tagMapTagsMaxNum = (1 << (8 * tagIdxBytes)) - 1;

// chunkBytes is the pile chunk size.
// Edit it to resize eid, column, and tag chunks together.
// Point one name below at another number to try that file alone.
export const chunkBytes = 128 * 1024;

// eidChunkBytes is the packed bytes one eid chunk holds.
export const eidChunkBytes = chunkBytes;

// colChunkBytes is the packed bytes one column chunk holds.
export const colChunkBytes = chunkBytes;

// tagChunkBytes is the count bytes one tag chunk holds.
// That range's codes follow the counts.
export const tagChunkBytes = chunkBytes;
