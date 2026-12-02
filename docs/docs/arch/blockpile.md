# BlockPile

BlockPile is the in-memory ent store behind a future persistent [EntDB](./entdb). The screen reads this store. A durable copy is written in the background, so apply latency is not the time the UI waits on. The time that matters is how long it takes to get the bytes into memory and answer the first query.

A browser cannot map a file. The load is one read into an `ArrayBuffer`. After that, the head columns and the body bytes are already the in-memory layout. A scan does not turn each row into an object.

## Layout

`PileDB` keeps one slot per eid index. Slot `i` of every column, and of the tag map, is the same ent. The eid bytes themselves live in `eids`, a `BytesDict`. Columns store indexes into the dicts, not the strings or the eid bytes.

| Column | Width | Holds |
| --- | --- | --- |
| `crds` | 8 | Created time, milliseconds, taken from the eid. |
| `upds` | 8 | Updated time, milliseconds. `created + off`. |
| `pids` | 4 | Parent eid index. `0xffffffff` means no parent. |
| `typs` | 4 | Type index in `typDict`. `0xffffffff` means absent. |
| `ctrs` | 4 | Message counter. |
| `tags` | — | Tag codes. A code is an index in `tagDict`. |

`typDict` and `tagDict` are `StrDict`s. Bodies sit in `blocks`, and `blockMap` records `[block, entry]` for each eid index that has a body. A parent eid can be interned when a child names it. That parent has no head, and no body, until an op for that eid is applied. Columns are not grown ahead of that write.

An ent cap of 1,048,576 matches the tag map. One ent holds at most 255 tag codes, counted in one byte. A two-byte count would cover 65535.

## Pieces

**Column.** Fixed-width little-endian numbers in one buffer. `open` aliases that buffer. `setNum(i, n)` extends the column through `i`. A gap is the column's blank: `0` for times and the counter, `0xffffffff` for parent and type. A zero blank leaves the spare bytes unset.

**BytesDict.** Variable-length byte strings packed in one buffer, plus a map from bytes to index. The map key is the bytes as characters `U+0000` through `U+00FF`. A 15-byte or 16-byte key is one `fromCharCode` call. `add` returns the existing index when the bytes are already stored.

**StrDict.** The same idea for strings. The UTF-8 lives in a `Block`. The map is the string itself.

**Block.** A directory of entries. A length of 0 keeps the index and stores no bytes. A non-empty entry aliases the buffer it was given, so `PileDB` copies a body before it stores one. A block takes entries until it reaches 16KB or 16,384 entries, then the next body starts a new block. One oversized entry stays put. The next one spills.

**BlockMap.** Eid index to `[block, entry]`. An index with no body is `0xffffffff`. `get` of a missing index is `undefined`.

**TagMap.** One run-length bitmap per tag code. A binary search on the run lengths finds whether an ent index carries that code. `getTags` searches each tag and returns the codes in ascending order. `setTags` extends through the ent it writes. The gap has no tags.

## Apply

`apply` takes the same ops as EntDB. For each op:

1. Read the created time from the eid bytes. Check the offset, the updated time, and the counter before the eid is interned. A bad op does not consume an index.
2. Intern the eid. A repeat keeps its index.
3. Drop the op when its updated time is older than the stored time. An equal time applies only when its counter is greater.
4. Store the body, the type, the tags, and the parent. Then store the created time, the counter, and, last, the updated time.

The updated time is last so a failure before that write can be applied again. An earlier updated time would make the retry `NoChange` and leave the row half-written.

A delete stores a 0-length body, sets the type and the parent to absent, and clears the tags. A live ent may also have an empty body. The type sentinel is what makes a row a tombstone. Omitting `pid` clears the parent. Omitting `tags` clears the tags.

The ent eid is interned before its parent, so the ent takes the lower index.

## Load

Head columns and body blocks are the bytes a future file would hold. `Column.open` and `Block.open` view those bytes. The first list can scan `upds` and `typs`, then view the bodies it draws.

Three structures are rebuilt in memory and are not required for that scan:

- `BytesDict` builds a key and a map entry per eid.
- `StrDict` decodes each type and tag name into its map.
- `TagMap` reads each tag's run lengths.

Those maps can wait until a lookup by eid or by tag needs them. That split is how a cold load stays a buffer read plus a column scan, rather than a pass that materializes every ent before the first row can render.
