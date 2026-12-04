# TreeDB

`TreeDB` stores each ent as one `entRowCodec` record in a paged B+ tree, plus an
eid index and type and tag order indexes. The four trees share one `Pager` file
(`shared/blockpile/pager.ts`, `btree.ts`, `btreenode.ts`, `treedb.ts`). A point
read and a top-N read both return the whole ent, so the row value is the record
and the order indexes store no ent bytes.

## Pager

`Pager` caches fixed 4096-byte pages and keeps every page it has read. Page 0 is
the file header: little-endian magic `0x72676170` (`pagr`), a u32 page count,
then 4088 bytes of caller meta. `alloc` appends a zero page and stores the new
count in that header. `flush` writes each dirty page and syncs. A page id is its
index. Page 0 is the header, so it is never a tree node.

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

## Node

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

## Splits

`put` inserts in key order, or replaces the value when the key is already
present. `remove` drops the slot and compacts the leaf. It leaves the leaf
linked, including an empty one, so a later insert reuses the free gap. A missing
key is success.

A full leaf splits four ways:

- A key before every key on the leaf moves those cells onto a new right sibling.
  The new key stays on the left.
- A key after every key opens an empty right sibling and leaves the full leaf as
  it is. The separator is the new key.
- `edge` is set and the key falls strictly inside the leaf: keys from that slot
  move to the right, and the new key stays on the left.
- Any other full leaf splits in half. A branch always splits in half.

A leaf split keeps the separator key as the first key of the right leaf and
links that leaf between this one and the old next leaf. A branch split pushes
the separator up and does not keep it in either child. When the root splits, the
new root is a branch whose first child is the old root.

## Trees

The row id, the time, and the child page id are big-endian so a smaller number
sorts first. The type and tag text is one length byte plus at most 255 bytes of
UTF-8. `TreeDB` remembers that prefix for the next put of the same string.

| Tree | Key                                                        | Value                    | `edge`       |
| ---- | ---------------------------------------------------------- | ------------------------ | ------------ |
| row  | 4-byte row id                                              | the `entRowCodec` record | on a new eid |
| eid  | the eid bytes                                              | that same 4-byte row id  | no           |
| type | length byte, type text, 8-byte updated time, 4-byte row id | empty                    | yes          |
| tag  | length byte, tag text, 8-byte updated time, 4-byte row id  | empty                    | yes          |

A new eid takes the next row id and appends. A known eid keeps its row id. The
old type and tag keys are removed and the new time is appended. An empty type is
a tombstone and is skipped. The order key is built in one shared buffer and
lives only until the next order key.

`get` reads the eid index, then the row. That is two descents, each Θ(log pages)
in its tree, then one record decode. `byType` and `byTag` walk the order tree
backward from the end of that prefix and read the row id from the last 4 bytes
of each key. A top-N is that reverse walk plus one row read per ent. Row ids are
assigned in put order, so the newest ents of one type sit in a few leaves at the
end of the row tree.

On the million-ent TTFUI fixture the file is 172,077,056 bytes, 42,011 pages.
Bodies are 64 bytes, `task` is every 5th ent, `hot` is every 16th, and index 2
is a tombstone. Fixture eids are 15 bytes. `note` and `task` are 4 UTF-8 bytes,
so a type key is 17 bytes and a full type leaf holds 177 keys. `hot` is 3 bytes,
so a tag key is 16 bytes and a full tag leaf holds 185 keys.

| Tree   | Keys      | Pages  | Bytes       |
| ------ | --------- | ------ | ----------- |
| row    | 1,000,000 | 27,969 | 114,561,024 |
| eid    | 1,000,000 | 7,974  | 32,661,504  |
| type   | 999,999   | 5,724  | 23,445,504  |
| tag    | 62,500    | 343    | 1,404,928   |
| header |           | 1      | 4,096       |
