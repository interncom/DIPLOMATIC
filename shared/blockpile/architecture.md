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

`IPileStorage` is `write`, `read`, `writeMany`, and `readMany`. Callers still
name each chunk as its own path. IndexedDB stores one record per path. The
filesystem store stores one file per path, except the head-column pages, which
share the file `columns`.

| Path                                 | Bytes                                                                              |
| ------------------------------------ | ---------------------------------------------------------------------------------- |
| `crds00000000.col`                   | One head page. The digits are the page index. Also `upds`, `pids`, `typs`, `ctrs`. |
| `crds.cnt`                           | u32 slot count for that column.                                                    |
| `eids00000000.eid`                   | One eid chunk.                                                                     |
| `eidorder.ord`                       | The stitch plan for the eid chunks, and the leaf directory.                        |
| `leaf00000000.ord`                   | One group of key-order leaves.                                                     |
| `tags00000000.tag`                   | One tag chunk. `tags.cnt` is the ent count.                                        |
| `strdict-typ.str`, `strdict-tag.str` | The type dict and the tag dict.                                                    |
| `block00000000.blk`                  | One body block.                                                                    |
| `blockmap-bodies.map`                | The block map.                                                                     |
| `gen`                                | The save counter. It is written in the same batch as the files of that save.       |

## Column file

`FilePileStorage` (`deno/src/storage/pilefile.ts`) keeps every head page in
`columns`. The layout is `shared/blockpile/storage/colpack.ts`. A path such as
`crds00000000.col` names a page. The count files stay beside `columns`, not
inside it. The name `columns` is reserved.

The file is three regions:

```
payload
index
u32 index length | u32 magic 0x736c6f63 ("cols")
```

The index length does not include the 8-byte trailer. The index is:

```
u32 column count
repeat, in name order:
  u8 name length          (1-8)
  name bytes              (lowercase letters)
  u32 page count
  repeat:
    u32 offset
    u32 length
```

At most 256 columns. A column has at most `tagMapEntMaxNum` pages. An offset or
a length that falls outside the payload is `InvalidMessage`.

The first write packs pages from offset 0, one column at a time in name order
(`crds`, `ctrs`, `pids`, `typs`, `upds`), and within a column in page order. A
later write follows three rules:

- The same length overwrites that offset. The index stays where it is.
- A shorter page keeps its offset and records the new length. The spare bytes
  stay in the file.
- A longer page is appended at the payload end, which is where the old index
  began. The new index is written after the new bytes. The previous span remains
  as a gap.

The index sits at the end so appending a page does not move pages already
stored. A missing page number between 0 and a written page is an empty page:
length 0, and it takes no payload bytes. A page past the stored count is
`NotFound`.

A read of several pages reads `columns` once and returns a view of each page. A
read of one page seeks to that offset. `loadCols` asks for pages `0 .. count-1`
and copies each view into the column buffer.
