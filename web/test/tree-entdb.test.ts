import { describe, expect, test } from "vitest";
import { pageBytes, Pager, type PageIO } from "../src/shared/blockpile/pager";
import { TreeDB } from "../src/shared/blockpile/treedb";
import { type IEntRecord } from "../src/shared/codecs/ent";
import { makeEID } from "../src/shared/codecs/eid";
import { Status } from "../src/shared/consts";
import type { EntityID } from "../src/shared/types";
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

function fakePageDb(
  pages: Uint8Array[],
  fail = false,
): IDBDatabase {
  return {
    close() {},
    transaction() {
      return {
        oncomplete: null,
        onerror: null,
        objectStore() {
          return {
            openCursor() {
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
                if (i >= pages.length) {
                  req.result = null;
                  req.onsuccess?.call(req, new Event("success"));
                  return;
                }
                const key = i;
                const value = pages[i];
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
    },
  } as unknown as IDBDatabase;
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
