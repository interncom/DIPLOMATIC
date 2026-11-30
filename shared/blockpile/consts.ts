// Caps on how many ents and tag codes a TagMap holds.

// tagMapEntMaxNum is the most ents one map holds.
export const tagMapEntMaxNum = 1_048_576;

// tagIdxBytes is the width of one ent's tag count.
// One byte indexes 255 tags. Two bytes indexes 65535.
export const tagIdxBytes = 1;

// tagMapTagsMaxNum is the most tag codes one ent holds.
export const tagMapTagsMaxNum = (1 << (8 * tagIdxBytes)) - 1;
