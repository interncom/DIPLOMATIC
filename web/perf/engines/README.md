# EntDB engine bench

Browser harness comparing three durable engines on the same ops:

- `idb` is `EntIDB` (`web/src/entdb/idb.ts`).
- `tree` is `TreeEntDB` with `plainSeal`.
- `box` is `TreeEntDB` sealed with the page secretbox (XSalsa20-Poly1305).

No ent cache. Times include the IndexedDB commit. Headless Chromium uses a
throwaway profile.

## Run

From `web/`:

```bash
npm run perf:engines
node perf/engines/drive.mjs 100000 100 6
node perf/engines/drive.mjs --serve
```

The three numbers are entity count, batch size, and read rounds. `--serve`
prints `http://127.0.0.1:4178/`. Do not open the page as `file://`.

## Defaults

| Param  | Default | Why                                      |
| ------ | ------- | ---------------------------------------- |
| N      | 100000  | large apply and list                     |
| Batch  | 100     | one IndexedDB transaction per batch      |
| Rounds | 6       | median of cold reads; engines take turns |

Each ent body is 64 bytes. Every 8th ent is a `task`. The rest are `note`. Notes
at `16k+1` are tagged `hot`. A short update, delete, and checksum run first. The
run fails if the three frontiers disagree.

## Rows

Write rows are one pass, in order: `idb`, then `tree`, then `box`. Read rows are
the median. Each round starts on the next engine.

| Row        | What it times                                            |
| ---------- | -------------------------------------------------------- |
| apply      | insert all N ents                                        |
| update     | one newer write of the first ent                         |
| delete     | tombstone the last ent                                   |
| open       | close and open again                                     |
| list-cold  | `getEntities({ type: "note" })` on that fresh connection |
| list-warm  | the same list again, while those pages are still open    |
| tag        | notes tagged `hot`                                       |
| count      | `countEntities({ type: "note" })`                        |
| checksum   | frontier checksum                                        |
| open-again | a second close and open                                  |
| get-cold   | `getEnt` of one live ent on that fresh connection        |

`list-cold` is the read that faults pages. On `box` that includes unsealing.
`list-warm` reuses pages already opened, so the cipher cost is not in that row.
`box/tree` is the sealed engine over the plain b-tree.
