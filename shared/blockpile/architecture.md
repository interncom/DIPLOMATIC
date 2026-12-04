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

## Head columns

`crds`, `upds`, `pids`, `typs`, and `ctrs` are each a `Column`: one packed
little-endian buffer, slot `i` for eid index `i`, and a set of dirty page
indexes. `getNum` and `setNum` are Θ(1). A load reads that column's pages and
copies them into a buffer of `num × width` bytes, Θ(N) in the stored slot count.
Loading every head reads `columns` once, then copies each column out of that
buffer. One update marks one page. `saveDirty` rewrites that page, at most 4
KiB, in place when the length is unchanged. A value equal to the blank, written
past the stored tail, is left unstored, so disk and RAM follow the stored count.
Growing the buffer doubles it: one Θ(N) copy, amortized Θ(1) per appended slot.
After a load the buffer is exact. A later grow holds spare up to just under
twice the stored bytes.

| Column | Slot                                        | Per stored ent | At 1,048,576 stored slots |
| ------ | ------------------------------------------- | -------------- | ------------------------- |
| `crds` | u64 milliseconds. Blank is `unsetClk`.      | 8 B            | 8,388,608 B, 2,048 pages  |
| `upds` | u64 milliseconds. Blank is `unsetClk`.      | 8 B            | 8,388,608 B, 2,048 pages  |
| `pids` | u32 eid index. Blank is `noneIdx`.          | 4 B            | 4,194,304 B, 1,024 pages  |
| `typs` | u32 index in `typDict`. Blank is `noneIdx`. | 4 B            | 4,194,304 B, 1,024 pages  |
| `ctrs` | u32 counter. Blank is `0`.                  | 4 B            | 4,194,304 B, 1,024 pages  |

With every slot stored the five columns are 28 B per ent, 29,360,128 B at the
cap. The page index is 8 B per page, 56 KiB for those five at the cap.

## Body blocks

`blocks` is a `Block` array in block-index order. A block is an array of byte
views. It takes entries until the payload reaches 16 KiB or 16,384 entries. A
later `modify` may push that block past 16 KiB. An empty entry keeps its index
and stores no bytes. A live entry is one `entRowCodec` record: eid, crd, upd,
ctr, typ, pid, tags, rlm, then the body. A point read loads the block map and
that block. `blockMap` is a prefix sum, one u32 per block. `get` binary searches
it, Θ(log B), and the entry view is then Θ(1).

On disk a block is a varint count, a varint length per entry, then the payloads.
`blocks` stores one span per block. Its directory is 12 B per block (offset,
length, capacity) plus an 8 B trailer. The map is 4 B per block, a span in
`columns`.

A load reads `blocks` once, Θ(file bytes), parses each block's lengths,
Θ(entries), and views the payloads. The map opens in Θ(B). The views alias the
load buffer, so those file bytes stay in RAM, plus one array slot and one view
per entry.

For N ents of average body S, the payload is about N·(S + H), where H is the
encoded head (eid, times, counter, type, pid, tags, realm). A length under 128
is a 1 B varint. The block count B is about N / k, where k is how many records
fit in 16 KiB, and at most 16,384. Directory and map add 16 B per block. A
tombstone or a reserved pid stores no bytes.

An update of an ent that already has a slot replaces the view, Θ(1), and marks
that block dirty. The save re-encodes the block, Θ(bytes in it), and overwrites
the span when the encoding fits the reserved capacity. The tail block grows in
place. A block that no longer fits is appended, and the old span stays as a gap.
A new ent appends to the open tail, Θ(1), and extends the prefix sum. That save
rewrites the tail block. Opening a block also rewrites the map, Θ(B) bytes.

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

## TreeDB

`TreeDB` stores each ent as one `entRowCodec` record in a paged B+ tree, plus
an eid index and type and tag order indexes. The four trees share one `Pager`
file (`shared/blockpile/pager.ts`, `btree.ts`, `btreenode.ts`, `treedb.ts`).
`PileDB` remains the columnar store. A point read and a top-N read both return
the whole ent, so the row value is the record and the order indexes store no
ent bytes.

### Pager

`Pager` caches fixed 4096-byte pages and keeps every page it has read. Page 0
is the file header: little-endian magic `0x72676170` (`pagr`), a u32 page
count, then 4088 bytes of caller meta. `alloc` appends a zero page and stores
the new count in that header. `flush` writes each dirty page and syncs. A page id is its index. Page 0 is the header, so it is
never a tree node.

`TreeDB.flush` writes five little-endian u32s at the start of the meta region,
then flushes:

```
u32 row root
u32 eid root
u32 type root
u32 tag root
u32 next row id
```

The first row id is 1. `open` requires those 20 bytes.

### Node

`btreenode.ts` is the layout of one tree page. The header is 16 bytes:

```
u8  kind          1 leaf, 2 branch
u8  unused
u16 key count
u16 cell start    an empty node is 4096
u16 unused
u32 side          the next leaf, or the branch's first child. 0 means none
u32 prev          the previous leaf. 0 means none
```

Slots follow the header, one little-endian u16 offset per key. Cells grow down
from the end of the page: a u16 key length, a u16 value length, the key, then
the value. The free gap is the bytes between the slot directory and the cell
start. A leaf key costs 6 bytes plus the key and the value. The usable gap is
4080 bytes. A key longer than 1024 bytes, or a cell that cannot fit in an empty
leaf, is `VarLimitExceeded`.

Keys compare as unsigned bytes. A shorter common prefix sorts first. A branch
value is a 4-byte big-endian child page id. Child 0 is the side pointer. A key
equal to a separator belongs to that separator's right child, so the search
takes the next slot.

`get` copies the value out of the leaf. `scan` and `rscan` hand back views of
the key and the value, valid until the callback returns. `scan` walks next-leaf
links. `rscan` starts at the last key before an exclusive end and walks
previous-leaf links.

### Splits

`put` inserts in key order, or replaces the value when the key is already
present. `remove` drops the slot and compacts the leaf. It leaves the leaf
linked, including an empty one, so a later insert reuses the free gap. A
missing key is success.

A full leaf splits four ways:

- A key before every key on the leaf moves those cells onto a new right
  sibling. The new key stays on the left.
- A key after every key opens an empty right sibling and leaves the full leaf
  as it is. The separator is the new key.
- `edge` is set and the key falls strictly inside the leaf: keys from that slot
  move to the right, and the new key stays on the left.
- Any other full leaf splits in half. A branch always splits in half.

A leaf split keeps the separator key as the first key of the right leaf and
links that leaf between this one and the old next leaf. A branch split pushes
the separator up and does not keep it in either child. When the root splits,
the new root is a branch whose first child is the old root.

### Trees

The row id, the time, and the child page id are big-endian so a smaller number
sorts first. The type and tag text is one length byte plus at most 255 bytes of
UTF-8. `TreeDB` remembers that prefix for the next put of the same string.

| Tree | Key                                                         | Value                    | `edge`       |
| ---- | ----------------------------------------------------------- | ------------------------ | ------------ |
| row  | 4-byte row id                                               | the `entRowCodec` record | on a new eid |
| eid  | the eid bytes                                               | that same 4-byte row id  | no           |
| type | length byte, type text, 8-byte updated time, 4-byte row id  | empty                    | yes          |
| tag  | length byte, tag text, 8-byte updated time, 4-byte row id   | empty                    | yes          |

A new eid takes the next row id and appends. A known eid keeps its row id. The
old type and tag keys are removed and the new time is appended. An empty type
is a tombstone and is skipped. The order key is built in one shared buffer and
lives only until the next order key.

`get` reads the eid index, then the row. That is two descents, each Θ(log
pages) in its tree, then one record decode. `byType` and `byTag` walk the order
tree backward from the end of that prefix and read the row id from the last 4
bytes of each key. A top-N is that reverse walk plus one row read per ent. Row
ids are assigned in put order, so the newest ents of one type sit in a few
leaves at the end of the row tree.

On the million-ent TTFUI fixture the file is 172,077,056 bytes, 42,011 pages.
Bodies are 64 bytes, `task` is every 5th ent, `hot` is every 16th, and index 2
is a tombstone. Fixture eids are 15 bytes. `note` and `task` are 4 UTF-8 bytes,
so a type key is 17 bytes and a full type leaf holds 177 keys. `hot` is 3
bytes, so a tag key is 16 bytes and a full tag leaf holds 185 keys.

| Tree   | Keys      | Pages  | Bytes       |
| ------ | --------- | ------ | ----------- |
| row    | 1,000,000 | 27,969 | 114,561,024 |
| eid    | 1,000,000 | 7,974  | 32,661,504  |
| type   | 999,999   | 5,724  | 23,445,504  |
| tag    | 62,500    | 343    | 1,404,928   |
| header |           | 1      | 4,096       |
