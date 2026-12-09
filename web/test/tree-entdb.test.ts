import { describe, expect, test } from "vitest";
import libsodiumCrypto from "../src/crypto";
import { CachedEntDB } from "../src/entdb/cached";
import { EntDBMemory } from "../src/entdb/memory";
import { PageIDB } from "../src/entdb/pages";
import { openTreeEntDB, TreeEntDB } from "../src/entdb/tree";
import { bytesEqual } from "../src/shared/binary";
import { pageBytes, type PageIO } from "../src/shared/blockpile/btree/pager";
import { plainSeal, type PageSeal } from "../src/shared/blockpile/btree/pageseal";
import { Ents } from "../src/shared/blockpile/dbs/ents";
import { checksumEntRevs } from "../src/shared/checksum";
import { type IEntRecord } from "../src/shared/codecs/ent";
import { makeEID } from "../src/shared/codecs/eid";
import { Status } from "../src/shared/consts";
import type { EntityID, IEntRev, IOp } from "../src/shared/types";
import { err, ok, type ValStat } from "../src/shared/valstat";

const plain = plainSeal;

class MemIO implements PageIO {
  buf = new Uint8Array(0);

  async read(off: number, len: number): Promise<ValStat<Uint8Array>> {
    if (this.buf.byteLength === 0 && off === 0) return err(Status.NotFound);
    if (off < 0 || len < 0 || off + len > this.buf.byteLength) {
      return err(Status.StorageError);
    }
    return ok(this.buf.slice(off, off + len));
  }

  write(off: number, bytes: Uint8Array): Status {
    const end = off + bytes.byteLength;
    if (end > this.buf.byteLength) {
      const next = new Uint8Array(end);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf.set(bytes, off);
    return Status.Success;
  }

  sync(): Status {
    return Status.Success;
  }

  close(): void {}
}

// xorSeal flips each stored byte. Raw page 0 is not a plaintext header.
const xorSeal: PageSeal = {
  plainBytes: pageBytes,
  seal(id, plain) {
    return mask(id, plain);
  },
  open(id, stored) {
    return mask(id, stored);
  },
};

// mask xors each byte with the page id.
function mask(id: number, src: Uint8Array): ValStat<Uint8Array> {
  if (src.byteLength !== pageBytes) return err(Status.InvalidMessage);
  const out = new Uint8Array(pageBytes);
  const m = (id + 1) & 0xff;
  for (let i = 0; i < pageBytes; i++) out[i] = (src[i] ?? 0) ^ m;
  return ok(out);
}

// gateSeal fails open while failOpen is set. seal still stores plaintext.
function gateSeal(): PageSeal & { failOpen: boolean } {
  const gate: PageSeal & { failOpen: boolean } = {
    failOpen: false,
    plainBytes: pageBytes,
    seal(id, plain) {
      return plainSeal.seal(id, plain);
    },
    open(id, stored) {
      if (gate.failOpen) return err(Status.DecryptionError);
      return plainSeal.open(id, stored);
    },
  };
  return gate;
}

function eidOf(n: number): EntityID {
  const [eid, st] = makeEID({ id: Uint8Array.of(n), ts: new Date(1000) });
  if (st !== Status.Success) throw new Error("eid");
  return eid;
}

async function treeWith(
  rows: IEntRecord[],
): Promise<{ trees: Ents; pages: Uint8Array[] }> {
  const io = new MemIO();
  const [trees, tst] = await Ents.create(io, plain);
  if (tst !== Status.Success || trees === undefined) throw new Error("tree");
  for (const row of rows) {
    if (await trees.put(row) !== Status.Success) throw new Error("put");
  }
  if (await trees.flush() !== Status.Success) throw new Error("flush");
  const pages: Uint8Array[] = [];
  for (let off = 0; off < io.buf.byteLength; off += pageBytes) {
    pages.push(io.buf.slice(off, off + pageBytes));
  }
  return { trees, pages };
}

type FakeDb = IDBDatabase & {
  failWrite: boolean;
  writes: number;
  gets: number;
  scans: number;
  // delayScan holds the next full-file cursor on the pages it already has.
  delayScan: boolean;
  heldScan: boolean;
  releaseScan: () => void;
  pageCount: () => number;
  // onWrite runs when a readwrite transaction starts, before it commits.
  onWrite: () => void;
};

// fakePageDb stores pages in a map. fail aborts a read. failWrite aborts a write.
function fakePageDb(pages: Uint8Array[], fail = false): FakeDb {
  const stored = new Map<number, Uint8Array>();
  const over = new Map<number, Uint8Array>();
  const log = new Map<number, number[]>();
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    if (page !== undefined) stored.set(i, page);
  }
  const db = {
    failWrite: false,
    writes: 0,
    gets: 0,
    scans: 0,
    delayScan: false,
    heldScan: false,
    releaseScan() {},
    pageCount() {
      return stored.size;
    },
    onWrite() {},
    close() {},
    transaction(_names?: string | string[], mode?: string) {
      const ops: Array<() => void> = [];
      let aborted = false;
      const tx = {
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onabort: null as (() => void) | null,
        abort() {
          aborted = true;
        },
        objectStore(name?: string) {
          const isLog = name === "log";
          const isOver = name === "overflow";
          const bag = isOver ? over : stored;
          // held is a full-file read paused until the test releases it.
          const held: Array<() => void> = [];
          const arm = (result: unknown) => {
            const req: {
              result: unknown;
              onsuccess: (() => void) | null;
              onerror: (() => void) | null;
            } = { result: undefined, onsuccess: null, onerror: null };
            const run = () => {
              if (fail) {
                req.onerror?.();
                return;
              }
              req.result = result;
              req.onsuccess?.();
            };
            if (db.delayScan) {
              db.heldScan = true;
              held.push(run);
              db.releaseScan = () => {
                db.delayScan = false;
                const batch = held.splice(0);
                for (const step of batch) ops.push(step);
                pump();
              };
              return req;
            }
            ops.push(run);
            return req;
          };
          return {
            clear() {
              ops.push(() => {
                if (isLog) log.clear();
                else bag.clear();
              });
            },
            put(val: Uint8Array | number[], key: number) {
              ops.push(() => {
                if (isLog) {
                  log.set(key, Array.isArray(val) ? [...val] : []);
                  return;
                }
                if (!(val instanceof Uint8Array)) return;
                const copy = new Uint8Array(val.byteLength);
                copy.set(val);
                bag.set(key, copy);
                db.writes += 1;
              });
              return { onerror: null as (() => void) | null };
            },
            get(key: number) {
              const req: {
                result: unknown;
                onsuccess: (() => void) | null;
                onerror: (() => void) | null;
              } = { result: undefined, onsuccess: null, onerror: null };
              ops.push(() => {
                if (fail) {
                  req.onerror?.();
                  return;
                }
                db.gets += 1;
                req.result = isLog ? log.get(key) : bag.get(key);
                req.onsuccess?.();
              });
              return req;
            },
            count() {
              const req: {
                result: number;
                onsuccess: (() => void) | null;
                onerror: (() => void) | null;
              } = { result: 0, onsuccess: null, onerror: null };
              ops.push(() => {
                if (fail) {
                  req.onerror?.();
                  return;
                }
                req.result = isLog ? log.size : bag.size;
                req.onsuccess?.();
              });
              return req;
            },
            delete(key: number) {
              ops.push(() => {
                if (isLog) log.delete(key);
                else bag.delete(key);
              });
              return { onerror: null };
            },
            getAllKeys() {
              const ids = [...bag.keys()].sort((a, b) => a - b);
              return arm(ids);
            },
            getAll() {
              db.scans += 1;
              const vals: Uint8Array[] = [];
              for (const key of [...bag.keys()].sort((a, b) => a - b)) {
                const value = bag.get(key);
                if (value === undefined) continue;
                const copy = new Uint8Array(value.byteLength);
                copy.set(value);
                vals.push(copy);
              }
              return arm(vals);
            },
            openCursor(query?: number | { lower?: unknown } | null) {
              db.scans += 1;
              // A lower bound is a tail delete. Only a full scan is held open.
              let min = Number.NEGATIVE_INFINITY;
              let bounded = false;
              if (typeof query === "number") {
                min = query;
                bounded = true;
              } else if (
                query !== undefined && query !== null &&
                typeof query.lower === "number"
              ) {
                min = query.lower;
                bounded = true;
              }
              const keys = [...bag.keys()]
                .filter((key) => key >= min)
                .sort((a, b) => a - b);
              // snap is the file at cursor open. A later commit must not appear in it.
              const snap = new Map<number, Uint8Array>();
              for (const key of keys) {
                const value = bag.get(key);
                if (value === undefined) continue;
                const copy = new Uint8Array(value.byteLength);
                copy.set(value);
                snap.set(key, copy);
              }
              const snapKeys = [...snap.keys()];
              let i = 0;
              const req = {
                result: null as IDBCursorWithValue | null,
                error: null,
                onsuccess: null as ((ev: Event) => void) | null,
                onerror: null as ((ev: Event) => void) | null,
              };
              const step = () => {
                if (fail) {
                  req.onerror?.call(req, new Event("error"));
                  return;
                }
                if (i >= snapKeys.length) {
                  req.result = null;
                  req.onsuccess?.call(req, new Event("success"));
                  return;
                }
                const key = snapKeys[i];
                const value = key === undefined ? undefined : snap.get(key);
                i++;
                req.result = {
                  key,
                  value,
                  continue() {
                    ops.push(step);
                  },
                } as IDBCursorWithValue;
                req.onsuccess?.call(req, new Event("success"));
              };
              if (db.delayScan && !bounded) {
                db.heldScan = true;
                db.releaseScan = () => {
                  db.delayScan = false;
                  ops.push(step);
                  pump();
                };
                return req;
              }
              ops.push(step);
              return req;
            },
          };
        },
      };
      // A walk awaits each get. Commit only after a turn adds none.
      const pump = () => {
        setTimeout(() => {
          if (db.failWrite && mode === "readwrite") {
            db.onWrite();
            tx.onerror?.();
            return;
          }
          if (aborted) {
            tx.onabort?.();
            return;
          }
          if (ops.length === 0) {
            tx.oncomplete?.();
            return;
          }
          while (ops.length > 0) {
            const op = ops.shift();
            if (op !== undefined) op();
          }
          pump();
        }, 0);
      };
      pump();
      return tx;
    },
  };
  return db as unknown as FakeDb;
}

describe("TreeEntDB get", () => {
  const eid = eidOf(1);
  const pid = eidOf(2);
  const tomb = eidOf(3);
  const body = new Uint8Array([1, 2, 3]);
  const row: IEntRecord = {
    eid,
    pid,
    crd: 1000,
    upd: 2000,
    ctr: 3,
    typ: "note",
    tags: ["hot"],
    rlm: "inbox",
    body,
  };

  test("getEnt and getRow share one read", async () => {
    const { trees } = await treeWith([
      row,
      { eid: tomb, crd: 1000, upd: 3000, ctr: 4, typ: "" },
    ]);
    const db = new TreeEntDB(trees, plain);
    const [ent, est] = await db.getEnt<Uint8Array>(eid);
    const [got, gst] = await db.getRow<Uint8Array>(eid);
    expect(est).toBe(Status.Success);
    expect(gst).toBe(Status.Success);
    expect(ent).toEqual({
      eid,
      pid,
      type: "note",
      tags: ["hot"],
      rlm: "inbox",
      createdAt: new Date(1000),
      updatedAt: new Date(2000),
      ctr: 3,
      body,
    });
    expect(got).toEqual(ent);
    const [hidden, hst] = await db.getEnt(tomb);
    const [kept, kst] = await db.getRow(tomb);
    expect(hst).toBe(Status.Success);
    expect(hidden).toBeUndefined();
    expect(kst).toBe(Status.Success);
    expect(kept).toEqual({
      eid: tomb,
      updatedAt: new Date(3000),
      ctr: 4,
    });
    const [miss, mst] = await db.getRow(eidOf(9));
    expect(mst).toBe(Status.Success);
    expect(miss).toBeUndefined();
    db.close();
  });

  test("open reads the same ent back from IndexedDB pages", async () => {
    const { trees, pages } = await treeWith([row]);
    trees.close();
    const [db, st] = await TreeEntDB.open(
      new PageIDB(fakePageDb(pages)),
      plain,
    );
    expect(st).toBe(Status.Success);
    if (st !== Status.Success) return;
    const [ent, est] = await db.getEnt<Uint8Array>(eid);
    expect(est).toBe(Status.Success);
    expect(ent?.body).toEqual(body);
    expect(ent?.rlm).toBe("inbox");
    const [gone, gst] = await db.getEnt(eidOf(9));
    expect(gst).toBe(Status.Success);
    expect(gone).toBeUndefined();
    db.close();
  });

  test("an empty store opens and misses", async () => {
    const [db, st] = await TreeEntDB.open(new PageIDB(fakePageDb([])), plain);
    expect(st).toBe(Status.Success);
    if (st !== Status.Success) return;
    const [ent, est] = await db.getRow(eid);
    expect(est).toBe(Status.Success);
    expect(ent).toBeUndefined();
    db.close();
  });

  test("a short page is an invalid file", async () => {
    const [db, st] = await TreeEntDB.open(
      new PageIDB(fakePageDb([new Uint8Array(3)])),
      plain,
    );
    expect(st).toBe(Status.InvalidMessage);
    expect(db).toBeUndefined();
  });

  test("a page read error is DatabaseError", async () => {
    const [db, st] = await TreeEntDB.open(
      new PageIDB(fakePageDb([], true)),
      plain,
    );
    expect(st).toBe(Status.DatabaseError);
    expect(db).toBeUndefined();
  });

  test("openTreeEntDB fails when IndexedDB is missing", async () => {
    const prev = globalThis.indexedDB;
    globalThis.indexedDB = undefined;
    const [db, st] = await openTreeEntDB("tree-ent", plain);
    globalThis.indexedDB = prev;
    expect(st).toBe(Status.DatabaseClosed);
    expect(db).toBeUndefined();
  });
});

describe("TreeEntDB apply", () => {
  const eid = eidOf(4);
  const pid = eidOf(5);
  const body = new Uint8Array([9]);
  const next = new Uint8Array([8, 8]);

  function ins(): IOp {
    return {
      eid,
      off: 1000,
      ctr: 1,
      type: "note",
      body,
      pid,
      tags: ["a", "a", ""],
    };
  }

  test("apply works when held unbound", async () => {
    const { trees } = await treeWith([]);
    const db = new TreeEntDB(trees, plain);
    const apply = db.apply;
    const wrote = await apply([ins()]);
    expect(wrote.stats).toEqual([Status.Success]);
    db.close();
  });

  test("apply, count, and clear", async () => {
    const { trees } = await treeWith([]);
    const db = new TreeEntDB(trees, plain);
    const wrote = await db.apply([
      ins(),
      { eid, off: 0, ctr: 2, type: "note", body },
    ]);
    expect(wrote.stats).toEqual([Status.Success, Status.NoChange]);
    expect(wrote.eids).toEqual([eid, eid]);
    expect([...wrote.types]).toEqual(["note"]);
    const [n, nst] = await db.countEntities({ type: "note" });
    expect(nst).toBe(Status.Success);
    expect(n).toBe(1);
    const [ent, est] = await db.getEnt<Uint8Array>(eid);
    expect(est).toBe(Status.Success);
    expect(ent?.body).toEqual(body);
    expect(ent?.pid).toEqual(pid);
    expect(ent?.tags).toEqual(["a"]);
    expect(ent?.updatedAt).toEqual(new Date(2000));

    const moved = await db.apply([{
      eid,
      off: 3000,
      ctr: 2,
      type: "task",
      body: next,
    }]);
    expect(moved.stats).toEqual([Status.Success]);
    expect([...moved.types].sort()).toEqual(["note", "task"]);
    const [notes, notesSt] = await db.countEntities({ type: "note" });
    const [tasks, tasksSt] = await db.countEntities({ type: "task" });
    expect(notesSt).toBe(Status.Success);
    expect(tasksSt).toBe(Status.Success);
    expect(notes).toBe(0);
    expect(tasks).toBe(1);

    const bad = await db.apply([{
      eid,
      off: 3500,
      ctr: 3,
      type: "task",
      body: { n: 1 },
    }]);
    expect(bad.stats).toEqual([Status.InvalidParam]);
    const [still, sst] = await db.countEntities({ type: "task" });
    expect(sst).toBe(Status.Success);
    expect(still).toBe(1);

    const del = await db.apply([{ eid, off: 4000, ctr: 3 }]);
    expect(del.stats).toEqual([Status.Success]);
    const [hidden, hst] = await db.getEnt(eid);
    const [tomb, tst] = await db.getRow(eid);
    expect(hst).toBe(Status.Success);
    expect(hidden).toBeUndefined();
    expect(tst).toBe(Status.Success);
    expect(tomb).toEqual({ eid, updatedAt: new Date(5000), ctr: 3 });
    const [left, lst] = await db.countEntities({ type: "task" });
    expect(lst).toBe(Status.Success);
    expect(left).toBe(0);

    expect(await db.clear()).toBe(Status.Success);
    const [gone, gst] = await db.getRow(eid);
    expect(gst).toBe(Status.Success);
    expect(gone).toBeUndefined();
    db.close();
  });

  test("apply and clear persist pages", async () => {
    const idb = fakePageDb([]);
    const [db, st] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(st).toBe(Status.Success);
    if (st !== Status.Success) return;
    expect((await db.apply([ins()])).stats).toEqual([Status.Success]);
    db.close();

    const [again, ast] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(ast).toBe(Status.Success);
    if (ast !== Status.Success) return;
    const [ent, est] = await again.getEnt<Uint8Array>(eid);
    expect(est).toBe(Status.Success);
    expect(ent?.body).toEqual(body);
    const [n, nst] = await again.countEntities({ type: "note" });
    expect(nst).toBe(Status.Success);
    expect(n).toBe(1);
    expect(await again.clear()).toBe(Status.Success);
    again.close();

    const [blank, bst] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(bst).toBe(Status.Success);
    if (bst !== Status.Success) return;
    const [row, rst] = await blank.getRow(eid);
    expect(rst).toBe(Status.Success);
    expect(row).toBeUndefined();
    const [z, zst] = await blank.countEntities({ type: "note" });
    expect(zst).toBe(Status.Success);
    expect(z).toBe(0);
    blank.close();
  });

  test("a record larger than one page persists and installs", async () => {
    const idb = fakePageDb([]);
    const [writer, wst] = await TreeEntDB.open(new PageIDB(idb), plain);
    const [reader, rst] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(wst).toBe(Status.Success);
    expect(rst).toBe(Status.Success);
    if (writer === undefined || reader === undefined) return;
    const wide = eidOf(11);
    const body = new Uint8Array(20_000);
    body[0] = 7;
    body[19_999] = 9;
    expect((await writer.apply([{
      eid: wide,
      off: 1000,
      ctr: 1,
      type: "blob",
      body,
    }])).stats).toEqual([Status.Success]);
    expect(await reader.pull(writer.taken(), writer.gen())).toBe(
      Status.Success,
    );
    const [ent, est] = await reader.getEnt<Uint8Array>(wide);
    expect(est).toBe(Status.Success);
    expect(ent?.body).toEqual(body);
    idb.scans = 0;
    const [sum, sst] = await reader.checksum(libsodiumCrypto);
    const [peer, pst] = await writer.checksum(libsodiumCrypto);
    expect(idb.scans).toBe(0);
    expect(sst).toBe(Status.Success);
    expect(pst).toBe(Status.Success);
    expect(bytesEqual(sum ?? new Uint8Array(), peer ?? new Uint8Array())).toBe(
      true,
    );
    writer.close();
    reader.close();

    const [again, ast] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(ast).toBe(Status.Success);
    if (ast !== Status.Success) return;
    const [kept, kst] = await again.getEnt<Uint8Array>(wide);
    expect(kst).toBe(Status.Success);
    expect(kept?.body).toEqual(body);
    const small = Uint8Array.of(1, 2);
    expect((await again.apply([{
      eid: wide,
      off: 2000,
      ctr: 2,
      type: "blob",
      body: small,
    }])).stats).toEqual([Status.Success]);
    const [shrunk, qst] = await again.getEnt<Uint8Array>(wide);
    expect(qst).toBe(Status.Success);
    expect(shrunk?.body).toEqual(small);
    again.close();

    const [fresh, fst] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(fst).toBe(Status.Success);
    if (fst !== Status.Success) return;
    const [back, bst] = await fresh.getEnt<Uint8Array>(wide);
    expect(bst).toBe(Status.Success);
    expect(back?.body).toEqual(small);
    fresh.close();
  });

  test("a failed page write rolls the apply back", async () => {
    const idb = fakePageDb([]);
    const [db, st] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(st).toBe(Status.Success);
    if (st !== Status.Success) return;
    expect((await db.apply([ins()])).stats).toEqual([Status.Success]);
    idb.failWrite = true;
    const failed = await db.apply([{
      eid,
      off: 3000,
      ctr: 2,
      type: "task",
      body: next,
    }]);
    expect(failed.stats).toEqual([Status.DatabaseError]);
    expect(failed.eids).toEqual([]);
    const [ent, est] = await db.getEnt<Uint8Array>(eid);
    expect(est).toBe(Status.Success);
    expect(ent?.type).toBe("note");
    expect(ent?.body).toEqual(body);
    const [n, nst] = await db.countEntities({ type: "note" });
    expect(nst).toBe(Status.Success);
    expect(n).toBe(1);
    db.close();

    idb.failWrite = false;
    const [again, ast] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(ast).toBe(Status.Success);
    if (ast !== Status.Success) return;
    const [kept, kst] = await again.getEnt<Uint8Array>(eid);
    expect(kst).toBe(Status.Success);
    expect(kept?.type).toBe("note");
    again.close();
  });

  test("a full-file read started before a commit does not replace it", async () => {
    const idb = fakePageDb([]);
    const [db, st] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(st).toBe(Status.Success);
    if (st !== Status.Success) return;
    expect((await db.apply([ins()])).stats).toEqual([Status.Success]);
    expect(idb.pageCount()).toBeGreaterThan(1);
    const [before, bst] = await db.checksum(libsodiumCrypto);
    expect(bst).toBe(Status.Success);

    // The cursor keeps the pre-commit pages until the apply has landed.
    const second = eidOf(9);
    idb.delayScan = true;
    const summing = db.checksum(libsodiumCrypto);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(idb.heldScan).toBe(true);
    const wrote = await db.apply([{
      eid: second,
      off: 0,
      ctr: 1,
      type: "note",
      body: Uint8Array.of(2),
    }]);
    expect(wrote.stats).toEqual([Status.Success]);
    idb.releaseScan();
    const [during, dst] = await summing;
    expect(dst).toBe(Status.Success);
    // Planting the cursor would hash the pre-commit file, not this commit.
    const [after, ast] = await db.checksum(libsodiumCrypto);
    expect(ast).toBe(Status.Success);
    expect(during).toEqual(after);
    expect(during).not.toEqual(before);
    const [ent, est] = await db.getEnt<Uint8Array>(second);
    expect(est).toBe(Status.Success);
    expect(ent?.body).toEqual(Uint8Array.of(2));
    db.close();
  });

  test("a failed reopen after rollback stays failed", async () => {
    const seal = gateSeal();
    const idb = fakePageDb([]);
    const [db, st] = await TreeEntDB.open(new PageIDB(idb), seal);
    expect(st).toBe(Status.Success);
    if (st !== Status.Success) return;
    expect((await db.apply([ins()])).stats).toEqual([Status.Success]);
    // The flush opens pages before the write. Fail open only once that write starts.
    idb.failWrite = true;
    idb.onWrite = () => {
      seal.failOpen = true;
    };
    const failed = await db.apply([{
      eid,
      off: 3000,
      ctr: 2,
      type: "task",
      body: next,
    }]);
    expect(failed.stats).toEqual([Status.DatabaseError]);
    const [ent, est] = await db.getEnt<Uint8Array>(eid);
    expect(est).toBe(Status.DatabaseError);
    expect(ent).toBeUndefined();
    const [n, nst] = await db.countEntities({ type: "note" });
    expect(nst).toBe(Status.DatabaseError);
    expect(n).toBeUndefined();
    const [sum, sst] = await db.checksum(libsodiumCrypto);
    expect(sst).toBe(Status.DatabaseError);
    expect(sum).toBeUndefined();
    expect((await db.apply([ins()])).stats).toEqual([Status.DatabaseError]);
    expect(await db.pull([0])).toBe(Status.DatabaseError);
    expect(await db.clear()).toBe(Status.DatabaseError);
    db.close();

    seal.failOpen = false;
    idb.failWrite = false;
    const [again, ast] = await TreeEntDB.open(new PageIDB(idb), seal);
    expect(ast).toBe(Status.Success);
    if (ast !== Status.Success) return;
    const [kept, kst] = await again.getEnt<Uint8Array>(eid);
    expect(kst).toBe(Status.Success);
    expect(kept?.type).toBe("note");
    expect(kept?.body).toEqual(body);
    again.close();
  });
});

describe("TreeEntDB list and checksum", () => {
  const a = eidOf(1);
  const b = eidOf(2);
  const c = eidOf(3);
  const task = eidOf(4);

  function op(eid: EntityID, off: number, type: string, n: number): IOp {
    return { eid, off, ctr: 1, type, body: Uint8Array.of(n) };
  }

  function nums(ents: { body: Uint8Array }[] | undefined): number[] {
    return (ents ?? []).map((ent) => ent.body[0] ?? -1);
  }

  test("lists a type and an updatedAt window", async () => {
    const idb = fakePageDb([]);
    const [db, st] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(st).toBe(Status.Success);
    if (st !== Status.Success) return;
    expect(
      (await db.apply([
        op(b, 100, "goal", 2),
        op(a, 0, "goal", 1),
        op(c, 200, "goal", 3),
        op(task, 100, "task", 9),
      ])).stats,
    ).toEqual([
      Status.Success,
      Status.Success,
      Status.Success,
      Status.Success,
    ]);

    const [goals, gst] = await db.getEntities<Uint8Array>({ type: "goal" });
    expect(gst).toBe(Status.Success);
    expect(nums(goals)).toEqual([1, 2, 3]);
    const [tasks] = await db.getEntities<Uint8Array>({ type: "task" });
    expect(nums(tasks)).toEqual([9]);
    const [other] = await db.getEntities<Uint8Array>({ type: "note" });
    expect(nums(other)).toEqual([]);

    const range = { range: { start: new Date(1000), end: new Date(1100) } };
    const [win, wst] = await db.getEntities<Uint8Array>({
      type: "goal",
      updatedAt: range,
    });
    expect(wst).toBe(Status.Success);
    expect(nums(win)).toEqual([1, 2]);

    const [exStart] = await db.getEntities<Uint8Array>({
      type: "goal",
      updatedAt: {
        range: {
          start: new Date(1000),
          end: new Date(1200),
          excludeStart: true,
        },
      },
    });
    expect(nums(exStart)).toEqual([2, 3]);

    const [exEnd] = await db.getEntities<Uint8Array>({
      type: "goal",
      updatedAt: {
        range: {
          start: new Date(1000),
          end: new Date(1100),
          excludeEnd: true,
        },
      },
    });
    expect(nums(exEnd)).toEqual([1]);

    const [exact, est] = await db.getEntities<Uint8Array>({
      type: "goal",
      updatedAt: new Date(1100),
    });
    expect(est).toBe(Status.Success);
    expect(nums(exact)).toEqual([2]);

    const [none] = await db.getEntities<Uint8Array>({
      type: "goal",
      updatedAt: new Date(Number.NaN),
    });
    expect(nums(none)).toEqual([]);

    const [bad, bst] = await db.getEntities({
      type: "goal",
      updatedAt: { range: { start: new Date(1200), end: new Date(1000) } },
    });
    expect(bst).toBe(Status.InvalidParam);
    expect(bad).toBeUndefined();

    expect((await db.apply([{ eid: b, off: 300, ctr: 2 }])).stats).toEqual([
      Status.Success,
    ]);
    const [left] = await db.getEntities<Uint8Array>({ type: "goal" });
    expect(nums(left)).toEqual([1, 3]);
    db.close();

    const [again, ast] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(ast).toBe(Status.Success);
    if (ast !== Status.Success) return;
    const [kept] = await again.getEntities<Uint8Array>({ type: "goal" });
    expect(nums(kept)).toEqual([1, 3]);
    again.close();
  });

  test("filters a type scan by pid and tag", async () => {
    const { trees } = await treeWith([]);
    const db = new TreeEntDB(trees, plain);
    const parent = eidOf(5);
    const w01 = "time-week-2026W01";
    const w02 = "time-week-2026W02";
    const w12 = "time-week-2026W12";
    expect(
      (await db.apply([
        op(parent, 0, "project", 7),
        { ...op(a, 0, "goal", 1), pid: parent, tags: [w01, w01, ""] },
        { ...op(b, 100, "goal", 2), pid: parent, tags: [w02] },
        { ...op(c, 200, "goal", 3), tags: [w01, w02] },
        { ...op(task, 100, "task", 9), tags: [w01, w12] },
      ])).stats,
    ).toEqual([
      Status.Success,
      Status.Success,
      Status.Success,
      Status.Success,
      Status.Success,
    ]);

    const [kids, kst] = await db.getEntities<Uint8Array>({
      type: "goal",
      pid: parent,
    });
    expect(kst).toBe(Status.Success);
    expect(nums(kids)).toEqual([1, 2]);
    const [none] = await db.getEntities<Uint8Array>({
      type: "goal",
      pid: task,
    });
    expect(nums(none)).toEqual([]);

    const [byW01] = await db.getEntities<Uint8Array>({
      type: "goal",
      tag: w01,
    });
    expect(nums(byW01)).toEqual([1, 3]);
    const [emptyTag] = await db.getEntities<Uint8Array>({
      type: "goal",
      tag: "",
    });
    expect(nums(emptyTag)).toEqual([]);
    const [missing] = await db.getEntities<Uint8Array>({
      type: "goal",
      tag: "impl:nope",
    });
    expect(nums(missing)).toEqual([]);

    const [span, sst] = await db.getEntities<Uint8Array>({
      type: "goal",
      tag: { range: { start: w01, end: w12 } },
    });
    expect(sst).toBe(Status.Success);
    expect(nums(span)).toEqual([1, 2, 3]);
    const [exStart] = await db.getEntities<Uint8Array>({
      type: "goal",
      tag: { range: { start: w01, end: w12, excludeStart: true } },
    });
    expect(nums(exStart)).toEqual([2, 3]);
    const [pref] = await db.getEntities<Uint8Array>({
      type: "goal",
      tag: { prefix: "time-week-" },
    });
    expect(nums(pref)).toEqual([1, 2, 3]);
    const [emptyPref] = await db.getEntities<Uint8Array>({
      type: "goal",
      tag: { prefix: "" },
    });
    expect(nums(emptyPref)).toEqual([]);
    const [bad, bst] = await db.getEntities({
      type: "goal",
      tag: { range: { start: w12, end: w01 } },
    });
    expect(bst).toBe(Status.InvalidParam);
    expect(bad).toBeUndefined();

    expect(
      (await db.apply([{
        ...op(a, 300, "goal", 1),
        ctr: 2,
        tags: [w02],
      }])).stats,
    ).toEqual([Status.Success]);
    const [dropped] = await db.getEntities<Uint8Array>({
      type: "goal",
      tag: w01,
    });
    expect(nums(dropped)).toEqual([3]);
    expect(
      (await db.apply([{ eid: c, off: 400, ctr: 2 }])).stats,
    ).toEqual([Status.Success]);
    const [left] = await db.getEntities<Uint8Array>({
      type: "goal",
      tag: w01,
    });
    expect(nums(left)).toEqual([]);
    db.close();
  });

  test("checksum covers live ents and tombstones", async () => {
    const { trees } = await treeWith([]);
    const db = new TreeEntDB(trees, plain);
    const [empty, emptySt] = await db.checksum(libsodiumCrypto);
    expect(emptySt).toBe(Status.Success);
    const blank = await libsodiumCrypto.blake3(new Uint8Array(0));
    expect(bytesEqual(empty ?? blank, blank)).toBe(true);

    expect(
      (await db.apply([
        op(a, 0, "goal", 1),
        op(b, 100, "goal", 2),
      ])).stats,
    ).toEqual([Status.Success, Status.Success]);
    const revA: IEntRev = { eid: a, updatedAt: new Date(1000), ctr: 1 };
    const revB: IEntRev = { eid: b, updatedAt: new Date(1100), ctr: 1 };
    const [sum, sst] = await db.checksum(libsodiumCrypto);
    expect(sst).toBe(Status.Success);
    const [ab, abSt] = await checksumEntRevs([revA, revB], libsodiumCrypto);
    const [ba, baSt] = await checksumEntRevs([revB, revA], libsodiumCrypto);
    expect(abSt).toBe(Status.Success);
    expect(baSt).toBe(Status.Success);
    expect(bytesEqual(sum ?? blank, ab ?? blank)).toBe(true);
    expect(bytesEqual(sum ?? blank, ba ?? blank)).toBe(true);
    expect(bytesEqual(sum ?? blank, blank)).toBe(false);

    expect((await db.apply([{ eid: b, off: 300, ctr: 2 }])).stats).toEqual([
      Status.Success,
    ]);
    const tomb: IEntRev = { eid: b, updatedAt: new Date(1300), ctr: 2 };
    const [after, afterSt] = await db.checksum(libsodiumCrypto);
    const [want, wantSt] = await checksumEntRevs(
      [revA, tomb],
      libsodiumCrypto,
    );
    expect(afterSt).toBe(Status.Success);
    expect(wantSt).toBe(Status.Success);
    expect(bytesEqual(after ?? blank, want ?? blank)).toBe(true);
    expect(bytesEqual(after ?? blank, sum ?? blank)).toBe(false);

    expect(await db.clear()).toBe(Status.Success);
    const [cleared, cst] = await db.checksum(libsodiumCrypto);
    expect(cst).toBe(Status.Success);
    expect(bytesEqual(cleared ?? blank, blank)).toBe(true);
    db.close();
  });

  test("a type list reads fixed pages once when another type overflowed", async () => {
    const idb = fakePageDb([]);
    const [db, st] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(st).toBe(Status.Success);
    if (st !== Status.Success) return;
    const blob = new Uint8Array(20_000);
    blob[0] = 7;
    blob[19_999] = 9;
    const note = Uint8Array.of(3);
    expect((await db.apply([
      { eid: a, off: 1000, ctr: 1, type: "blob", body: blob },
      { eid: b, off: 1000, ctr: 1, type: "note", body: note },
    ])).stats).toEqual([Status.Success, Status.Success]);
    idb.scans = 0;
    const [notes, nst] = await db.getEntities<Uint8Array>({ type: "note" });
    expect(nst).toBe(Status.Success);
    expect(notes?.map((ent) => ent.body)).toEqual([note]);
    expect(idb.scans).toBe(1);
    const [blobs, bst] = await db.getEntities<Uint8Array>({ type: "blob" });
    expect(bst).toBe(Status.Success);
    expect(blobs?.[0]?.body).toEqual(blob);
    expect(idb.scans).toBe(1);
    db.close();
  });

  test("a dense type list still scans the file once", async () => {
    const idb = fakePageDb([]);
    const [db, st] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(st).toBe(Status.Success);
    if (st !== Status.Success) return;
    expect((await db.apply([
      op(a, 0, "note", 1),
      op(b, 100, "note", 2),
    ])).stats).toEqual([Status.Success, Status.Success]);
    idb.scans = 0;
    const [notes, nst] = await db.getEntities<Uint8Array>({ type: "note" });
    expect(nst).toBe(Status.Success);
    expect(nums(notes)).toEqual([1, 2]);
    expect(idb.scans).toBe(1);
    db.close();
  });

  test("a body-less update advances the existing row", async () => {
    const { trees } = await treeWith([]);
    const db = new TreeEntDB(trees, plain);
    const mem = new EntDBMemory();
    const first: IOp = {
      eid: a,
      off: 0,
      ctr: 1,
      type: "goal",
      body: Uint8Array.of(1),
    };
    const second: IOp = {
      eid: a,
      off: 50,
      ctr: 2,
      type: "goal",
      body: undefined,
    };
    expect((await db.apply([first])).stats).toEqual([Status.Success]);
    expect((await db.apply([second])).stats).toEqual([Status.Success]);
    expect((await mem.apply([first, second])).stats).toEqual([
      Status.Success,
      Status.Success,
    ]);
    const [row, rst] = await db.getRow<Uint8Array>(a);
    expect(rst).toBe(Status.Success);
    expect(row?.ctr).toBe(2);
    expect(row?.updatedAt.getTime()).toBe(1050);
    expect(row?.body.byteLength).toBe(0);
    const [treeSum, tst] = await db.checksum(libsodiumCrypto);
    const [memSum, mst] = await mem.checksum(libsodiumCrypto);
    expect(tst).toBe(Status.Success);
    expect(mst).toBe(Status.Success);
    expect(bytesEqual(treeSum ?? new Uint8Array(), memSum ?? new Uint8Array()))
      .toBe(true);
    db.close();
  });
});

describe("TreeEntDB peer image", () => {
  test("pull installs a peer's dirty pages and does not write", async () => {
    const idb = fakePageDb([]);
    const [writer, wst] = await TreeEntDB.open(new PageIDB(idb), plain);
    const [reader, rst] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(wst).toBe(Status.Success);
    expect(rst).toBe(Status.Success);
    if (writer === undefined || reader === undefined) return;
    const eid = eidOf(7);
    const [before] = await reader.countEntities({ type: "note" });
    expect(before).toBe(0);
    const wrote = await writer.apply([
      { eid, off: 0, ctr: 1, type: "note", body: Uint8Array.of(1) },
    ]);
    expect(wrote.stats).toEqual([Status.Success]);
    const [stale] = await reader.countEntities({ type: "note" });
    expect(stale).toBe(0);
    const pages = writer.taken();
    const writes = idb.writes;
    idb.scans = 0;
    idb.gets = 0;
    expect(await reader.pull(pages, writer.gen())).toBe(Status.Success);
    expect(idb.writes).toBe(writes);
    expect(idb.scans).toBe(0);
    expect(idb.gets).toBe(pages.length);
    const [n] = await reader.countEntities({ type: "note" });
    expect(n).toBe(1);
    const [row] = await reader.getRow<Uint8Array>(eid);
    expect(row?.ctr).toBe(1);
    writer.close();
    reader.close();
  });

  test("pull reopens when page 0 is a newer commit", async () => {
    const idb = fakePageDb([]);
    const [writer, wst] = await TreeEntDB.open(new PageIDB(idb), plain);
    const [reader, rst] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(wst).toBe(Status.Success);
    expect(rst).toBe(Status.Success);
    if (writer === undefined || reader === undefined) return;
    const first = eidOf(7);
    const second = eidOf(8);
    expect(
      (await writer.apply([
        { eid: first, off: 0, ctr: 1, type: "note", body: Uint8Array.of(1) },
      ])).stats,
    ).toEqual([Status.Success]);
    const gen = writer.gen();
    expect(
      (await writer.apply([
        { eid: second, off: 0, ctr: 1, type: "note", body: Uint8Array.of(2) },
      ])).stats,
    ).toEqual([Status.Success]);
    idb.scans = 0;
    expect(await reader.pull([0], gen)).toBe(Status.Success);
    expect(idb.scans).toBe(0);
    const [n] = await reader.countEntities({ type: "note" });
    expect(n).toBe(2);
    writer.close();
    reader.close();
  });

  test("a warm cache counts a peer rebuild without clearing pages", async () => {
    const idb = fakePageDb([]);
    const [writer, wst] = await TreeEntDB.open(new PageIDB(idb), plain);
    const [reader, rst] = await TreeEntDB.open(new PageIDB(idb), plain);
    expect(wst).toBe(Status.Success);
    expect(rst).toBe(Status.Success);
    if (writer === undefined || reader === undefined) return;
    const cache = new CachedEntDB(reader);
    const eid = eidOf(8);
    const writes = idb.writes;
    expect(await cache.peerClear()).toBe(Status.Success);
    expect(idb.writes).toBe(writes);
    // Warm the empty image. A later peer write must still show up.
    const [empty] = await cache.countEntities({ type: "note" });
    expect(empty).toBe(0);
    const wrote = await writer.apply([
      { eid, off: 0, ctr: 1, type: "note", body: Uint8Array.of(2) },
    ]);
    expect(wrote.stats).toEqual([Status.Success]);
    await cache.ingestFromDurable([eid], writer.taken());
    const [n] = await cache.countEntities({ type: "note" });
    expect(n).toBe(1);
    const [treeSum, tst] = await cache.checksum(libsodiumCrypto);
    const [peerSum, pst] = await writer.checksum(libsodiumCrypto);
    expect(tst).toBe(Status.Success);
    expect(pst).toBe(Status.Success);
    expect(bytesEqual(treeSum ?? new Uint8Array(), peerSum ?? new Uint8Array()))
      .toBe(true);
    writer.close();
    reader.close();
  });

  test("a cipher seal still commits and installs peer pages", async () => {
    const seal = xorSeal;
    const idb = fakePageDb([]);
    const [writer, wst] = await TreeEntDB.open(new PageIDB(idb), seal);
    const [reader, rst] = await TreeEntDB.open(new PageIDB(idb), seal);
    expect(wst).toBe(Status.Success);
    expect(rst).toBe(Status.Success);
    if (writer === undefined || reader === undefined) return;
    const eid = eidOf(7);
    const wrote = await writer.apply([
      { eid, off: 0, ctr: 1, type: "note", body: Uint8Array.of(1) },
    ]);
    expect(wrote.stats).toEqual([Status.Success]);
    expect(await reader.pull(writer.taken(), writer.gen())).toBe(
      Status.Success,
    );
    const [ent, est] = await reader.getEnt<Uint8Array>(eid);
    expect(est).toBe(Status.Success);
    expect(ent?.body).toEqual(Uint8Array.of(1));
    writer.close();
    reader.close();

    const [fresh, fst] = await TreeEntDB.open(new PageIDB(idb), seal);
    expect(fst).toBe(Status.Success);
    if (fst !== Status.Success) return;
    const [kept, kst] = await fresh.getEnt<Uint8Array>(eid);
    expect(kst).toBe(Status.Success);
    expect(kept?.body).toEqual(Uint8Array.of(1));
    fresh.close();
  });
});

describe("PageIDB", () => {
  test("a commit updates dirty rows and drops the tail", async () => {
    const keep = new Uint8Array(pageBytes).fill(1);
    const mid = new Uint8Array(pageBytes).fill(2);
    const tail = new Uint8Array(pageBytes).fill(3);
    const store = new PageIDB(fakePageDb([keep, mid, tail]));
    const [buf, st] = await store.read();
    expect(st).toBe(Status.Success);
    expect(buf?.byteLength).toBe(pageBytes * 3);

    const next = new Uint8Array(pageBytes).fill(9);
    expect(await store.write(3, [[1, next]])).toBe(Status.Success);
    const [kept, kst] = await store.read();
    expect(kst).toBe(Status.Success);
    expect(kept?.[0]).toBe(1);
    expect(kept?.[pageBytes]).toBe(9);
    expect(kept?.[pageBytes * 2]).toBe(3);

    const head = new Uint8Array(pageBytes).fill(4);
    expect(await store.write(1, [[0, head]])).toBe(Status.Success);
    const [shrunk, sst] = await store.read();
    expect(sst).toBe(Status.Success);
    expect(shrunk?.byteLength).toBe(pageBytes);
    expect(shrunk?.[0]).toBe(4);
    store.close();
  });

  test("a sealed page 0 does not invent a huge tail", async () => {
    const head = new Uint8Array(pageBytes);
    const view = new DataView(head.buffer);
    view.setUint32(4, 1938515339, true);
    const tail = new Uint8Array(pageBytes).fill(3);
    const store = new PageIDB(fakePageDb([head, tail]));
    const [page, st] = await store.readPage(0);
    expect(st).toBe(Status.Success);
    expect(page?.[4]).toBe(head[4]);
    const next = new Uint8Array(pageBytes).fill(4);
    expect(await store.write(1, [[0, next]])).toBe(Status.Success);
    const [buf, bst] = await store.read();
    expect(bst).toBe(Status.Success);
    expect(buf?.byteLength).toBe(pageBytes);
    expect(buf?.[0]).toBe(4);
    store.close();
  });

  test("a failed commit leaves every row", async () => {
    const idb = fakePageDb([new Uint8Array(pageBytes).fill(1)]);
    const store = new PageIDB(idb);
    const [first, fst] = await store.read();
    expect(fst).toBe(Status.Success);
    expect(first?.byteLength).toBe(pageBytes);
    idb.failWrite = true;
    expect(await store.write(0, [])).toBe(Status.DatabaseError);
    idb.failWrite = false;
    const [buf, st] = await store.read();
    expect(st).toBe(Status.Success);
    expect(buf?.byteLength).toBe(pageBytes);
    expect(buf?.[0]).toBe(1);
    store.close();
  });
});
