# Ents

`Ents` stores each ent as one `entRowCodec` record in a paged B+ tree, plus an
eid index and type and tag order indexes. The four trees share one `Pager` file
(`shared/blockpile/btree/pager.ts`, `btree/btree.ts`, `btree/btreenode.ts`). The
ent store is `shared/blockpile/dbs/ents.ts`. A point read and a top-N read both
return the whole ent, so the row value is the record and the order indexes store
no ent bytes.

## Pager

`Pager` caches fixed-size pages. `release` drops a clean page other than page 0.
A file that never releases keeps every page it has read. The cache is plaintext.
Bytes in `PageIO` are the at-rest image and stay `pageBytes`. `PageSeal` is the
only conversion between them: `flush` seals each dirty page before `write`, and
`open`, `page`, and `place` unseal on the way into the cache. Every database
`create` and `open` takes a `PageSeal` and passes it to the pager. The caller
chooses it. The plaintext seal returns the buffer it was given, and that cache
page is `pageBytes`. A cipher returns a new buffer. A read that is a view of the
image becomes the cache slot, so that page is not copied again.
`Enclave.pageSeal(file)` is the bag secretbox, XSalsa20-Poly1305, for that file.
The purpose is `diplomatic.page.v1`, index 0 is the cipher key, and the file
name is the KDM label. `pageSeal` returns `{ seal, open, plainBytes }`. `seal`
and `open` close over the key. Each seal draws a fresh 24-byte nonce. The stored
page is that nonce, the ciphertext, and the 16-byte Poly1305 tag, and it is
still `pageBytes`. The cache page is shorter by those bytes so the ciphertext
fits. A stored page does not begin with the `pagr` magic. A flipped byte fails
the tag, and `open` returns `DecryptionError`. The catalog stays plaintext
because it opens before the seed exists. Sealed files open after that seed
exists. A client that already has plaintext pages wipes those tree databases and
resyncs.

Page 0 is the file header: little-endian magic `0x72676170` (`pagr`), a u32 page
count, caller meta, then the freelist head. That head is a page id, or 0 when no
page is free. `alloc` reuses the chain before it appends, and stores the new
page count in the header. A free page stores the next free id in its first u32.
`flush` writes each dirty page and syncs. Those ids stay dirty until the sync
succeeds. A page id is its index. Page 0 is the header, so it is never a tree
node.

`Ents.flush` writes six little-endian u32s at the start of the meta region, then
flushes:

```
u32 row root
u32 eid root
u32 type root
u32 tag root
u32 next row id
u32 gen           the commit count. The first flush stores 1
```

The first row id is 1. `open` reads those fields. A root of 0 or past the page
count, or a next row id below 1, is `InvalidMessage`.

## Node

`btree/btreenode.ts` is the layout of one tree page. The header is 16 bytes:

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
4080 bytes. A key longer than 1024 bytes is `VarLimitExceeded`. A record that
cannot fit in an empty leaf is an overflow page, sized to that record. The leaf
holds a 9-byte pointer: a kind byte 2, the page id, and the record length. That
id reserves the following slots so later pages stay aligned. Replacing the
record returns those slots to the freelist.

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
present. `remove` drops the slot and compacts the leaf. A missing key is
success. An empty leaf is unlinked and returned to `alloc`. A branch with no
child left is too. The root becomes its remaining child, or an empty leaf when
the tree has no keys.

A full leaf splits four ways:

- A key before every key on the leaf moves those cells onto a new right sibling.
  The new key stays on the left.
- A key after every key opens an empty right sibling and leaves the full leaf as
  it is. The separator is the new key.
- `edge` is set and the key falls strictly inside the leaf: keys from that slot
  move to the right, and the new key stays on the left.
- Any other full leaf splits in half. A branch splits in half when the new
  separator fits that half. A separator that fits neither half is pushed up, and
  the keys on either side stay where they are.

If the leaf cut cannot hold the new cell, the new key goes on the side that has
room. When neither side has room, it lands on its own leaf between them. A
failed put leaves every previous key reachable by `get`.

A leaf split keeps the separator key as the first key of the right leaf and
links that leaf between this one and the old next leaf. A branch split pushes
the separator up and does not keep it in either child. When the root splits, the
new root is a branch whose first child is the old root.

## Trees

The row id, the time, and the child page id are big-endian so a smaller number
sorts first. The type and tag text is one length byte plus at most 255 bytes of
UTF-8. `Ents` remembers that prefix for the next put of the same string.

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

## Web copies

The browser keeps the page file in IndexedDB. The sync worker is the only
writer. The main thread keeps a memory cache and a read-only image of those
pages.

`PageIDB` (`web/src/entdb/pages.ts`) is the file. The database is
`treeEntsName`, `${ents}-tree`. Schema version 3. Store `pages` holds one
4096-byte page per id. Upgrade deletes a `log` store left by an older schema.
`open` reads page 0. A point lookup reads the pages on its path. A list reads
the file in one cursor pass, walks it from memory, then drops those pages.
Between calls only page 0 stays. The page keys are the contiguous ids `0, 1, …`,
and each value is `pageBytes`.

The worker opens with `openEntDB({ cache: false })` and applies the message
archive. That archive is the op log: main inserts each msg as `APLD_PENDING`,
patches mem, and posts `drain`. It does not mark the msg applied and it does not
write a page. The worker's `drain` applies pending msgs, marks them, and
enqueues uploads. A debounced `sync` still runs for the network.

Main's `CachedEntDB` is opened with `persist` false. `apply` patches mem and
returns. `clear` drops mem. A client with no worker passes `persist: true` and
is the only writer of its file.

`Ents.flush` dirties page 0 on every call, so the page count, the roots, and
`gen` travel with the commit, plus any tree page the B+ trees rewrote. `taken`
returns those page ids once. The worker posts them with `gen`. `dirty` carries
the eids, those ids, and `gen`. Main unions commits that arrive before the read.
A `NoChange` eid is included so main reloads the row the tree kept. `wiped`
carries the ids `clear` wrote.

`TreeEntDB.pull` loads those ids with one `get` each and installs them. When
page 0's `gen` is newer than the message, the id list is an older commit and
`pull` reopens at page 0. Later lookups read the pages they need. `Pager.place`
replaces the cache slot and leaves it clean. Page 0 is placed first: it sets the
count and drops cached pages past that count. `Ents.place` then reopens the four
roots from the meta. Each `Btree` holds its root id, so new page bytes alone
miss a root split.

`checksum` walks that in-memory tree, live ents and tombstones. It matches the
file after the dirty pages are installed. A warmed type's count and list come
from mem, so a local edit shows before the worker commits.

A `dirty` message runs `ingestFromDurable`: `pull`, then `getRow` those eids
into mem. One eid leaves `warmed` set. A `wiped` message runs `peerClear`:
`pull`, then drop mem and `warmed`. A local wipe asks the worker to `clear`. The
worker writes the empty image and posts `wiped`. Main installs those pages and
does not write. A failed worker commit leaves the page rows as they were and
reopens that image. The commit itself writes the dirty pages.

## Protocol tables

Each protocol table is its own pager, separate from the ent file and from the
others. Wiping one file leaves the rest. The browser keeps those files in
IndexedDB. `treeDataName` is `${data}-tree`: one database, one object store per
table (`msgs`, `hosts`, `seqs`, `uplds`, `dnlds`, `realms`). `treeMetaName` is
`meta-tree`, the catalog pager. A commit reads page 0, reloads the file when its
commit count moved, mutates, and writes the dirty pages in that same
transaction, so the main thread and the worker do not tear a pager. The message
slot is not a resident image. A walk waits for a page when it needs it and drops
that page when the walk moves on. Between calls only page 0 stays. A list
without bodies skips overflow body bytes and drops the chain. Drain and replay
list heads, then read each batch. Hosts, cursors, uploads, downloads, realms,
and the catalog stay one image. The first open copies rows out of `data-<acct>`
and `meta` when the tree file is still empty. The message indexes share a pager
because they name rows of that one table. Hosts, cursors, uploads, downloads,
and realms are one tree each. A small file's meta is the root, then the commit
count. The message file is:

```
u32 row root
u32 hash root
u32 eid root
u32 apld root
u32 next          the next message row id. The first id is 1
u32 gen           the commit count. The first flush stores 1
```

`create` allocates the trees in that file. `open` rejects a root of 0, a next
below 1, or a root past the page count. The catalog is another pager, so it can
be wiped without these.

The message key is a 4-byte row id. A new message takes the next id and appends.
The value starts with the 32-byte hash, then the archive row: eid, off, ctr,
type, body, and the realm label. The apld letter is not in that row. `f` is
pending, `t` is applied, and `e` is an error. A value that fits in the leaf
stays there. A longer body is a chain of overflow pages. Those pages are not
reused. A hash already stored is left as it is. A delete drops that row id and
does not reuse it.

The hash index maps the hash to that row id, so a point read is one index
descent and one row read. `has` stops at the index. The eid index key is the
eid, the counter, the offset, then the row id, so the newest message for an eid
is the last key of that prefix. The apld index key is the letter and the row id.
Its value is empty, or the error status as a varint. `count` and a filtered
`list` walk that prefix. A point read probes pending, then applied, then error.
Marking a message keeps its row id and moves the apld key. It does not rewrite
the row. An insert passes edge. A mark does not, because that key is not the
right edge.

| Tree     | Key                                        | Value                   | `edge` |
| -------- | ------------------------------------------ | ----------------------- | ------ |
| msg      | 4-byte row id                              | hash, then archive row  | yes    |
| hash     | 32-byte hash                               | 4-byte row id           | no     |
| msg eid  | eid, 8-byte ctr, 8-byte off, 4-byte id     | empty                   | yes    |
| msg apld | apld letter, 4-byte row id                 | empty, or error varint  | yes    |
| host     | length byte, label                         | handle, idx, clock, sub | no     |
| seq      | host label, realm label, 4-byte index      | 8-byte lastSeq          | no     |
| up       | host label, 32-byte hash                   | empty                   | no     |
| dn       | host label, realm label, index, 8-byte seq | the queued download     | no     |
| realm    | length byte, label                         | index and older indexes | no     |

Labels are one length byte and at most 255 bytes of UTF-8. Removing a host does
not touch the cursor, upload, or download files. The caller drops that host's
keys in each of those pagers. Wiping one of these files leaves the ent pager and
the other tables.

## Accounts

The catalog is its own pager, not a tree in the ent file. You need it before an
account file exists. The meta region is two little-endian u32s: the root, then
the commit count. The key is the account label. The value is the account id, the
data and ent names, the key-tag nonce and fingerprint, and the keyring. A root
of 0 does not open.
