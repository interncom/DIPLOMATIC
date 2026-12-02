# BlockPile

`PileDB` stores one ent per eid index. Slot `i` of every head column, and of the
tag map, is that ent. The eid bytes live in `eids`. A column stores a number, or
an index into a dict, not the string itself.

`apply` updates the in-memory pile and records which files changed. `saveDirty`
writes that set, and the save counter `gen`, in one `writeMany`. A column chunk
is dirty only when a slot in it changed. A value equal to the column's blank,
written at the tail, is left unstored. A read past the stored tail returns the
blank.

## Memory

| Piece                | Holds                                                               |
| -------------------- | ------------------------------------------------------------------- |
| `crds`               | Created time, milliseconds, width 8. Blank is `unsetClk` (`2**53`). |
| `upds`               | Updated time, milliseconds, width 8. Blank is `unsetClk`.           |
| `pids`               | Parent eid index, width 4. Blank is `noneIdx` (`0xffffffff`).       |
| `typs`               | Type index in `typDict`, width 4. Blank is `noneIdx`.               |
| `ctrs`               | Message counter, width 4. Blank is `0`.                             |
| `eids`               | Eid bytes, in index order, plus the key order of those bytes.       |
| `typDict`, `tagDict` | Type and tag strings. A column slot is an index into the dict.      |
| `tags`               | Tag codes per ent. A code is an index in `tagDict`.                 |
| `blocks`             | Body bytes. A block takes entries until it reaches 16 KiB.          |
| `blockMap`           | Eid index to `[block, entry]`. A missing body is `noneIdx`.         |

Head columns are fixed-width little-endian slots. One head chunk holds
`colChunkBytes` (4 KiB), or one slot when the width is larger. At 4 KiB a
width-8 column holds 512 slots per page and a width-4 column holds 1,024. The
last page is short when the slot count does not fill it. Eid chunks, tag chunks,
and order-leaf groups use `chunkBytes` (16 KiB).

## Files

`IPileStorage` is `write`, `read`, `writeMany`, and `readMany`. Callers name
each chunk as its own path. IndexedDB stores one row per path, including one row
per body block. Packing those paths into one file is a filesystem-store
optimization: head pages, slot counts, the block map, the eid order, and `gen`
share `columns`, body blocks share `blocks`, and tag chunks share `tags`. A save
syncs the directory when it creates a file.

| Path                                 | Bytes                                                                                                |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `crds00000000.col`                   | One head page. The digits are the page index. Also `upds`, `pids`, `typs`, `ctrs`.                   |
| `crds.cnt`                           | u32 slot count. On disk it is a field in the `columns` index.                                        |
| `eids00000000.eid`                   | One eid chunk.                                                                                       |
| `eidorder.ord`                       | The eid order file, a span in `columns`. Chunk lengths and leaf ids. IndexedDB keeps its own record. |
| `leaf00000000.ord`                   | One group of key-order leaves.                                                                       |
| `tags00000000.tag`                   | One tag chunk, a span in `tags`. IndexedDB keeps its own record.                                     |
| `tags.cnt`                           | u32 ent count. On disk it is a field in the `columns` index.                                         |
| `strdict-typ.str`, `strdict-tag.str` | The type dict and the tag dict.                                                                      |
| `block00000000.blk`                  | One body block, a span in `blocks`. IndexedDB keeps its own record.                                  |
| `blockmap-bodies.map`                | The block map, a span in `columns`. One count per body block. IndexedDB keeps its own record.        |
| `gen`                                | The save counter, a u32 in the `columns` trailer. IndexedDB keeps its own record.                    |

## Column file

`FilePileStorage` (`deno/src/storage/pilefile.ts`) keeps every head page in
`columns`. The layout is `shared/blockpile/storage/colpack.ts`. A path such as
`crds00000000.col` names a page. `crds.cnt` names that column's slot count, and
`tags.cnt` names the tag ent count. Both counts sit in the index. `gen` is the
save counter in the trailer, not a column. `blockmap-bodies.map` and
`eidorder.ord` are spans in the payload. The index ends with a flag for each: 0
when that span is absent, or 1 plus its offset and length. A span of the same
length is overwritten in place. The name `columns` is reserved. IndexedDB still
stores `gen`, the block map, and the order file as their own records.

The file is three regions:

```
payload
index
u32 index length | u32 gen | u32 magic 0x736c6f63 ("cols")
```

The index length does not include the 12-byte trailer. A missing `columns` file
reads as no counter (`NotFound`). A counter that did not change is left as it
is. A new index carries the previous counter unless this save replaces it. A
file with no pages, no block map, and no order file is an empty index plus the
trailer, 18 bytes, so a counter of 0 still round-trips. The index is:

```
u32 column count
repeat, in name order:
  u8 name length          (1-8)
  name bytes              (lowercase letters)
  u8 count length         (0, or 4)
  u32 slot count          (only when the length is 4)
  u32 page count
  repeat:
    u32 offset
    u32 length
u8 block map flag           (0 absent, or 1)
u32 block map offset        (only when the flag is 1)
u32 block map length        (only when the flag is 1, a multiple of 4)
u8 eid order flag           (0 absent, or 1)
u32 eid order offset        (only when the flag is 1)
u32 eid order length        (only when the flag is 1, a multiple of 4)
```

A count length of 0 means that `name.cnt` has not been stored. A read of it is
`NotFound`. The slot count is how many slots the column holds, which is why the
last page may be short of `colChunkBytes`. A later write of the same count
leaves the index where it is. IndexedDB still stores one record per path,
including each count.

At most 256 columns. A column has at most `tagMapEntMaxNum` pages. An offset or
a length that falls outside the payload is `InvalidMessage`.

The first write packs pages from offset 0, one column at a time in name order
(`crds`, `ctrs`, `pids`, `typs`, `upds`), and within a column in page order. A
later write follows three rules:

- The same length overwrites that offset. The index stays where it is when the
  slot count is unchanged. A changed counter is 4 bytes in the trailer, in that
  same sync, and the index stays. A block map or eid order file of the same
  length overwrites its span in that same sync. A changed count rewrites the
  index and keeps those offsets. The new index carries the counter, the block
  map, and the order file.
- A shorter page keeps its offset and records the new length. The spare bytes
  stay in the file.
- A longer page is appended at the payload end, which is where the old index
  began. The new index is written after the new bytes. The previous span remains
  as a gap. A longer block map or order file is appended the same way. A shorter
  one keeps its offset.

The index sits at the end so appending a page does not move pages already
stored. A missing page number between 0 and a written page is an empty page:
length 0, and it takes no payload bytes. A page past the stored count is
`NotFound`.

A read of one page seeks to that offset. A read of a few pages reads the index
and those spans, joining pages that sit together. A read of most of the file
reads it once. `loadCols` of every column takes that path. A query asks for the
columns it scans and copies each page into that column's buffer.

## Block file

`FilePileStorage` keeps every body block in `blocks`. The layout is
`shared/blockpile/storage/blkpack.ts`. A path such as `block00000000.blk` names
one span. The directory is a count, then an offset, a length, and a capacity for
each block. A directory length and the magic `0x736b6c62` (`blks`) follow.
Capacity is the reserved span. A rewrite that fits, including a shorter block,
overwrites that offset. The tail block, the span that ends at the payload end,
grows in place. A block that outgrows its capacity is appended, and the old span
stays as a gap. The name `blocks` is reserved.

A read of one block, or of a few, reads the directory and those spans. A read of
most of the blocks reads the file once and returns a view of each span.
`PileDB.load` asks for every block. A query asks for the blocks that hold the
ents it returns. This file is the filesystem store. IndexedDB keeps each block
path as its own row.

## Tag file

`FilePileStorage` keeps every tag chunk in `tags`. The layout is the block
directory in `shared/blockpile/storage/blkpack.ts`. A path such as
`tags00000000.tag` names one span. `tags.cnt` stays a count in `columns`. A read
of most chunks reads the file once. A query reads the spans it names. IndexedDB
keeps each chunk path as its own row. The name `tags` is reserved.

Commit `f001dc56c3ee3c5d4670f430cfcb804cc9359e49` stores each tag as a
run-length bitmap and was reverted. A binary search on a tag's run lengths finds
whether an ent carries it, and `getTags` searches each tag. The map is one file,
`tags00000000.tag`. On the million-ent fixture that cut the tag frame from about
52 ms cold and 37 ms warm to about 39 ms and 25 ms. The type frame got slower,
because naming tags read the whole file.
