// Protocol pager round-trips through an in-memory IndexedDB page file.

import { describe, expect, test } from "vitest";
import { PageIDB } from "../src/entdb/pages";
import { bytesEqual } from "../src/shared/binary";
import { pageBytes, type PageIO } from "../src/shared/blockpile/btree/pager";
import { plainSeal } from "../src/shared/blockpile/btree/pageseal";
import { Msgs } from "../src/shared/blockpile/dbs/msgs";
import { apldPending, type MsgRow } from "../src/shared/blockpile/dbs/msgrow";
import { hashBytes, Status } from "../src/shared/consts";
import { err, ok, type ValStat } from "../src/shared/valstat";

const KiB = 1024;
const MiB = 1024 * 1024;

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

// fakePageDb is an IndexedDB stand-in that keeps one page per key.
function fakePageDb(): IDBDatabase {
  const stored = new Map<number, Uint8Array>();
  const over = new Map<number, Uint8Array>();
  const db = {
    close() {},
    transaction() {
      const ops: Array<() => void> = [];
      const tx = {
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        objectStore(name?: string) {
          const bag = name === "overflow" ? over : stored;
          return {
            put(val: Uint8Array, key: number) {
              ops.push(() => {
                const copy = new Uint8Array(val.byteLength);
                copy.set(val);
                bag.set(key, copy);
              });
              return { onerror: null as (() => void) | null };
            },
            delete(key: number) {
              ops.push(() => {
                bag.delete(key);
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
                req.result = bag.get(key);
                req.onsuccess?.();
              });
              return req;
            },
            getAllKeys() {
              const req: {
                result: number[];
                onsuccess: (() => void) | null;
                onerror: (() => void) | null;
              } = { result: [], onsuccess: null, onerror: null };
              ops.push(() => {
                req.result = [...bag.keys()].sort((a, b) => a - b);
                req.onsuccess?.();
              });
              return req;
            },
            getAll() {
              const req: {
                result: Uint8Array[];
                onsuccess: (() => void) | null;
                onerror: (() => void) | null;
              } = { result: [], onsuccess: null, onerror: null };
              ops.push(() => {
                const vals: Uint8Array[] = [];
                for (const key of [...bag.keys()].sort((a, b) => a - b)) {
                  const value = bag.get(key);
                  if (value === undefined) continue;
                  const copy = new Uint8Array(value.byteLength);
                  copy.set(value);
                  vals.push(copy);
                }
                req.result = vals;
                req.onsuccess?.();
              });
              return req;
            },
            openCursor() {
              const keys = [...bag.keys()].sort((a, b) => a - b);
              let i = 0;
              const req = {
                result: null as {
                  key: number;
                  value: Uint8Array;
                  continue: () => void;
                } | null,
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              const step = () => {
                if (i >= keys.length) {
                  req.result = null;
                  req.onsuccess?.();
                  return;
                }
                const key = keys[i];
                i += 1;
                const value = key === undefined ? undefined : bag.get(key);
                if (key === undefined || value === undefined) {
                  req.onerror?.();
                  return;
                }
                req.result = {
                  key,
                  value,
                  continue() {
                    queueMicrotask(step);
                  },
                };
                req.onsuccess?.();
              };
              queueMicrotask(step);
              return req;
            },
          };
        },
      };
      queueMicrotask(() => {
        for (const op of ops) op();
        tx.oncomplete?.();
      });
      return tx;
    },
  };
  return db as IDBDatabase;
}

// hash is a 32-byte head hash whose first bytes are n.
function hash(n: number): Uint8Array {
  const out = new Uint8Array(hashBytes);
  out[0] = n & 0xff;
  out[1] = (n >>> 8) & 0xff;
  out[2] = (n >>> 16) & 0xff;
  out[3] = (n >>> 24) & 0xff;
  return out;
}

// body fills n bytes and marks the ends and the middle.
function body(n: number, mark: number): Uint8Array {
  const out = new Uint8Array(n);
  out[0] = mark;
  out[n >>> 1] = mark ^ 0xff;
  out[n - 1] = mark;
  return out;
}

// msg is one archive row whose body is bytes.
function msg(n: number, bytes: Uint8Array): MsgRow {
  return {
    eid: Uint8Array.of(n & 0xff, (n >>> 8) & 0xff),
    off: 0,
    ctr: 1,
    typ: "blob",
    body: bytes,
    apld: apldPending,
  };
}

// create opens an empty protocol pager on io.
async function create(io: MemIO): Promise<Msgs> {
  const [msgs, st] = await Msgs.create(io, plainSeal);
  if (st !== Status.Success || msgs === undefined) throw new Error("msgs");
  return msgs;
}

// save writes every page of io into the IndexedDB file.
function save(idb: PageIDB, io: MemIO): Promise<Status> {
  const count = io.buf.byteLength / pageBytes;
  if (!Number.isInteger(count) || count < 1) {
    return Promise.resolve(Status.DatabaseError);
  }
  const pages: Array<readonly [number, Uint8Array]> = [];
  for (let id = 0; id < count; id++) {
    pages.push([id, io.buf.slice(id * pageBytes, (id + 1) * pageBytes)]);
  }
  return idb.write(count, pages);
}

// load reads the IndexedDB file back into a protocol pager.
async function load(idb: PageIDB): Promise<Msgs> {
  const [buf, st] = await idb.read();
  if (st !== Status.Success || buf === undefined) throw new Error("read");
  const io = new MemIO();
  io.buf = buf;
  const [msgs, tst] = await Msgs.open(io, plainSeal);
  if (tst !== Status.Success || msgs === undefined) throw new Error("open");
  return msgs;
}

describe("protocol pager in IndexedDB", () => {
  test("reopens a 1KiB message", async () => {
    const io = new MemIO();
    const msgs = await create(io);
    const bytes = body(KiB, 3);
    expect(await msgs.put(hash(1), msg(1, bytes))).toBe(Status.Success);
    expect(await msgs.flush()).toBe(Status.Success);
    const idb = new PageIDB(fakePageDb());
    expect(await save(idb, io)).toBe(Status.Success);
    const again = await load(idb);
    const [got, st] = await again.get(hash(1));
    expect(st).toBe(Status.Success);
    if (got === undefined || got.body === undefined) throw new Error("get");
    expect(bytesEqual(got.body, bytes)).toBe(true);
    const [has, hst] = await again.has([hash(1), hash(2)]);
    expect(hst).toBe(Status.Success);
    expect(has).toEqual([true, false]);
    const [last, lst] = await again.last(Uint8Array.of(1, 0));
    expect(lst).toBe(Status.Success);
    expect(last?.row.ctr).toBe(1);
    again.close();
    idb.close();
    msgs.close();
  });

  test("stores 5MiB and 10MiB bodies beside a 1KiB message", async () => {
    const io = new MemIO();
    const msgs = await create(io);
    const small = body(KiB, 1);
    const mid = body(5 * MiB, 5);
    const big = body(10 * MiB, 9);
    expect(await msgs.put(hash(1), msg(1, small))).toBe(Status.Success);
    expect(await msgs.put(hash(2), msg(2, mid))).toBe(Status.Success);
    expect(await msgs.put(hash(3), msg(3, big))).toBe(Status.Success);
    expect(await msgs.flush()).toBe(Status.Success);
    expect(io.buf.byteLength).toBeGreaterThan(10 * MiB);
    const idb = new PageIDB(fakePageDb());
    expect(await save(idb, io)).toBe(Status.Success);
    const again = await load(idb);
    const [a, ast] = await again.get(hash(1));
    const [b, bst] = await again.get(hash(2));
    const [c, cst] = await again.get(hash(3));
    expect(ast).toBe(Status.Success);
    expect(bst).toBe(Status.Success);
    expect(cst).toBe(Status.Success);
    if (
      a?.body === undefined || b?.body === undefined || c?.body === undefined
    ) {
      throw new Error("body");
    }
    expect(bytesEqual(a.body, small)).toBe(true);
    expect(bytesEqual(b.body, mid)).toBe(true);
    expect(bytesEqual(c.body, big)).toBe(true);
    expect(await again.del([hash(3)])).toBe(Status.Success);
    expect(await again.flush()).toBe(Status.Success);
    const [gone, gst] = await again.has([hash(3), hash(1)]);
    expect(gst).toBe(Status.Success);
    expect(gone).toEqual([false, true]);
    const [kept, kst] = await again.get(hash(1));
    expect(kst).toBe(Status.Success);
    if (kept?.body === undefined) throw new Error("kept");
    expect(bytesEqual(kept.body, small)).toBe(true);
    const [still, sst] = await again.get(hash(2));
    expect(sst).toBe(Status.Success);
    if (still?.body === undefined) throw new Error("still");
    expect(bytesEqual(still.body, mid)).toBe(true);
    again.close();
    idb.close();
    msgs.close();
  }, 60_000);
});
