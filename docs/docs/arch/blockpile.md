# Ents

Ents is the paged ent store in `shared/blockpile/dbs/ents.ts`. The B+ tree it uses lives in `shared/blockpile/btree`. Each ent is one record in that tree, ordered by row id. An eid index maps an eid to that row id. Type and tag indexes order the same rows by updated time, so a top-N read walks the newest keys of that prefix and then reads those rows.

The four trees share one file of 4096-byte pages. Page 0 is the header. A flush
writes the four roots, the next row id, and a commit count into that header,
then writes the dirty pages.

A new eid appends a row. A known eid keeps its row id: the old type and tag keys are removed and the new time is appended. An empty type is a tombstone and is not indexed.

The page layout, split rules, and key format are in `shared/blockpile/architecture.md`.
