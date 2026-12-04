import { describe, expect, test } from "vitest";
import { pageBytes, Pager, type PageIO } from "../src/shared/blockpile/pager";
import { TreeDB } from "../src/shared/blockpile/treedb";
import { type IEntRecord } from "../src/shared/codecs/ent";
import { makeEID } from "../src/shared/codecs/eid";
import { Status } from "../src/shared/consts";
import type { EntityID, IOp } from "../src/shared/types";
import { err, ok, type ValStat } from "../src/shared/valstat";
import { openTreeEntDB, TreeEntDB } from "../src/entdb/tree";

class MemIO implements PageIO {
  buf = new Uint8Array(0);

  read(off: number, len: number): ValStat<Uint8Array> {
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

function eidOf(n: number): EntityID {
  const [eid, st] = makeEID({ id: Uint8Array.of(n), ts: new Date(1000) });
  if (st !== Status.Success || eid === undefined) throw new Error("eid");
  return eid;
}

function treeWith(rows: IEntRecord[]): { trees: TreeDB; pages: Uint8Array[] } {
  const io = new MemIO();
  const [pager, pst] = Pager.open(io);
  if (pst !== Status.Success || pager === undefined) throw new Error("pager");
  const [trees, tst] = TreeDB.create(pager);
  if (tst !== Status.Success || trees === undefined) throw new Error("tree");
  for (const row of rows) {
    if (trees.put(row) !== Status.Success) throw new Error("put");
  }
  if (trees.flush() !== Status.Success) throw new Error("flush");
  const pages: Uint8Array[] = [];
  for (let off = 0; off < io.buf.byteLength; off += pageBytes) {
    pages.push(io.buf.slice(off, off + pageBytes));
  }
  return { trees, pages };
}

type FakeDb = IDBDatabase & { failWrite: boolean };

// fakePageDb stores pages in a map. fail aborts a read. failWrite aborts a write.
function fakePageDb(pages: Uint8Array[], fail = false): FakeDb {
  const stored = new Map<number, Uint8Array>();
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    if (page !== undefined) stored.set(i, page);
  }
  const db = {
    failWrite: false,
    close() {},
    transaction() {
      const ops: Array<() => void> = [];
      const tx = {
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        objectStore() {
          return {
            clear() {
              ops.push(() => stored.clear());
            },
            put(val: Uint8Array, key: number) {
              ops.push(() => {
                const copy = new Uint8Array(val.byteLength);
                copy.set(val);
                stored.set(key, copy);
              });
              return { onerror: null };
            },
            openCursor() {
              const keys = [...stored.keys()].sort((a, b) => a - b);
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
                if (i >= keys.length) {
                  req.result = null;
                  req.onsuccess?.call(req, new Event("success"));
                  return;
                }
                const key = keys[i];
                const value = key === undefined ? undefined : stored.get(key);
                i++;
                req.result = {
                  key,
                  value,
                  continue() {
                    queueMicrotask(step);
                  },
                } as IDBCursorWithValue;
                req.onsuccess?.call(req, new Event("success"));
              };
              queueMicrotask(step);
              return req;
            },
          };
        },
      };
      queueMicrotask(() => {
        if (db.failWrite) {
          tx.onerror?.();
          return;
        }
        for (const op of ops) op();
        tx.oncomplete?.();
      });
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
    const { trees } = treeWith([
      row,
      { eid: tomb, crd: 1000, upd: 3000, ctr: 4, typ: "" },
    ]);
    const db = new TreeEntDB(trees);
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
    const { trees, pages } = treeWith([row]);
    trees.close();
    const [db, st] = await TreeEntDB.open(fakePageDb(pages));
    expect(st).toBe(Status.Success);
    if (db === undefined) return;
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
    const [db, st] = await TreeEntDB.open(fakePageDb([]));
    expect(st).toBe(Status.Success);
    if (db === undefined) return;
    const [ent, est] = await db.getRow(eid);
    expect(est).toBe(Status.Success);
    expect(ent).toBeUndefined();
    db.close();
  });

  test("a short page is an invalid file", async () => {
    const [db, st] = await TreeEntDB.open(
      fakePageDb([new Uint8Array(3)]),
    );
    expect(st).toBe(Status.InvalidMessage);
    expect(db).toBeUndefined();
  });

  test("a cursor error is DatabaseError", async () => {
    const [db, st] = await TreeEntDB.open(fakePageDb([], true));
    expect(st).toBe(Status.DatabaseError);
    expect(db).toBeUndefined();
  });

  test("openTreeEntDB fails when IndexedDB is missing", async () => {
    const prev = globalThis.indexedDB;
    globalThis.indexedDB = undefined;
    const [db, st] = await openTreeEntDB("tree-ent");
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

  test("apply, count, and clear", async () => {
    const { trees } = treeWith([]);
    const db = new TreeEntDB(trees);
    const wrote = await db.apply([
      ins(),
      { eid, off: 0, ctr: 2, type: "note", body },
    ]);
    expect(wrote.stats).toEqual([Status.Success, Status.NoChange]);
    expect(wrote.eids).toEqual([eid]);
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
    const [db, st] = await TreeEntDB.open(idb);
    expect(st).toBe(Status.Success);
    if (db === undefined) return;
    expect((await db.apply([ins()])).stats).toEqual([Status.Success]);
    db.close();

    const [again, ast] = await TreeEntDB.open(idb);
    expect(ast).toBe(Status.Success);
    if (again === undefined) return;
    const [ent, est] = await again.getEnt<Uint8Array>(eid);
    expect(est).toBe(Status.Success);
    expect(ent?.body).toEqual(body);
    const [n, nst] = await again.countEntities({ type: "note" });
    expect(nst).toBe(Status.Success);
    expect(n).toBe(1);
    expect(await again.clear()).toBe(Status.Success);
    again.close();

    const [blank, bst] = await TreeEntDB.open(idb);
    expect(bst).toBe(Status.Success);
    if (blank === undefined) return;
    const [row, rst] = await blank.getRow(eid);
    expect(rst).toBe(Status.Success);
    expect(row).toBeUndefined();
    const [z, zst] = await blank.countEntities({ type: "note" });
    expect(zst).toBe(Status.Success);
    expect(z).toBe(0);
    blank.close();
  });

  test("a failed page write rolls the apply back", async () => {
    const idb = fakePageDb([]);
    const [db, st] = await TreeEntDB.open(idb);
    expect(st).toBe(Status.Success);
    if (db === undefined) return;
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
    const [again, ast] = await TreeEntDB.open(idb);
    expect(ast).toBe(Status.Success);
    if (again === undefined) return;
    const [kept, kst] = await again.getEnt<Uint8Array>(eid);
    expect(kst).toBe(Status.Success);
    expect(kept?.type).toBe("note");
    again.close();
  });
});
