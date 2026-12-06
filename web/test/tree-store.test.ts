// Protocol tables and the account catalog round-trip through a fake page database.

import { describe, expect, test } from "vitest";
import crypto from "../src/crypto";
import { Enclave } from "../src/shared/crypto/enclave";
import { makeEID } from "../src/shared/codecs/eid";
import type { EntityID } from "../src/shared/types";
import { pageBytes } from "../src/shared/blockpile/btree/pager";
import { PageSeal } from "../src/shared/blockpile/btree/pageseal";
import { Status } from "../src/shared/consts";
import { err, ok, type ValStat } from "../src/shared/valstat";
import { accountTree } from "../src/stores/tree/acct";
import { copyMeta } from "../src/stores/tree/copy";
import { DataTree } from "../src/stores/tree/data";
import { APLD_APPLIED, APLD_PENDING } from "../src/types";

const stores = ["msgs", "hosts", "seqs", "ups", "dns", "realms"];

// PageNote counts get requests and keeps the page maps those requests read.
type PageNote = {
  gets: number;
  pages: Map<string, Map<number, Uint8Array>>;
};

// fakeDB keeps one page map per object store and applies a transaction in order.
function fakeDB(
  name: string,
  names: readonly string[],
  note?: PageNote,
): IDBDatabase {
  const pages = note?.pages ?? new Map<string, Map<number, Uint8Array>>();
  if (pages.size === 0) {
    for (const store of names) pages.set(store, new Map());
  }
  const db = {
    name,
    onversionchange: null as (() => void) | null,
    objectStoreNames: {
      contains(name: string) {
        return pages.has(name);
      },
    },
    close() {},
    transaction(storeNames: string | string[]) {
      const ops: Array<() => void> = [];
      const tx = {
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onabort: null as (() => void) | null,
        error: null,
        objectStore(storeName: string) {
          const map = pages.get(storeName);
          if (map === undefined) throw new Error(storeName);
          return {
            get(key: number) {
              const req = {
                result: undefined as unknown,
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              ops.push(() => {
                if (note !== undefined) note.gets += 1;
                req.result = map.get(key);
                req.onsuccess?.();
              });
              return req;
            },
            put(val: Uint8Array, key: number) {
              const req = { onerror: null as (() => void) | null };
              ops.push(() => {
                const copy = new Uint8Array(val.byteLength);
                copy.set(val);
                map.set(key, copy);
              });
              return req;
            },
            delete(key: number) {
              const req = { onerror: null as (() => void) | null };
              ops.push(() => {
                map.delete(key);
              });
              return req;
            },
            count() {
              const req = {
                result: 0,
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              ops.push(() => {
                req.result = map.size;
                req.onsuccess?.();
              });
              return req;
            },
            openCursor() {
              const keys = [...map.keys()].sort((a, b) => a - b);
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
                const value = key === undefined ? undefined : map.get(key);
                if (key === undefined || value === undefined) {
                  req.onerror?.();
                  return;
                }
                req.result = {
                  key,
                  value,
                  continue() {
                    ops.push(step);
                  },
                };
                req.onsuccess?.();
              };
              ops.push(step);
              return req;
            },
          };
        },
      };
      // Commit after the walk's awaits. A pending request keeps it open.
      const pump = () => {
        setTimeout(() => {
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
  return db as IDBDatabase;
}

// XorSeal flips each stored byte. Raw page 0 is not a plaintext header.
class XorSeal extends PageSeal {
  // seal masks plain. The cache buffer is not the stored buffer.
  override seal(id: number, plain: Uint8Array): ValStat<Uint8Array> {
    return mask(id, plain);
  }

  // open undoes seal.
  override open(id: number, stored: Uint8Array): ValStat<Uint8Array> {
    return mask(id, stored);
  }
}

// mask xors each byte with the page id.
function mask(id: number, src: Uint8Array): ValStat<Uint8Array> {
  if (src.byteLength !== pageBytes) return err(Status.InvalidMessage);
  const out = new Uint8Array(pageBytes);
  const m = (id + 1) & 0xff;
  for (let i = 0; i < pageBytes; i++) out[i] = (src[i] ?? 0) ^ m;
  return ok(out);
}

// useIndexedDB installs factory and returns the restore function.
// factory has no databases(), so a probe of that method cannot see the catalog.
function useIndexedDB(factory: unknown): () => void {
  const prev = globalThis.indexedDB;
  const box: { indexedDB: IDBFactory } = { indexedDB: prev };
  Object.assign(box, { indexedDB: factory });
  globalThis.indexedDB = box.indexedDB;
  return () => {
    globalThis.indexedDB = prev;
  };
}

// oldCatalog is the pre-tree account database. rows are what getAll returns.
function oldCatalog(rows: readonly unknown[]): IDBDatabase {
  const db = {
    name: "meta",
    objectStoreNames: {
      contains(name: string) {
        return name === "accounts";
      },
    },
    close() {},
    transaction() {
      return {
        objectStore() {
          return {
            getAll() {
              const req = {
                result: undefined as unknown,
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              queueMicrotask(() => {
                req.result = [...rows];
                req.onsuccess?.();
              });
              return req;
            },
          };
        },
      };
    },
  };
  return db as IDBDatabase;
}

function enclaveOf(fill: number): Enclave {
  const [e, st] = Enclave.fromBytes(new Uint8Array(32).fill(fill));
  if (st !== Status.Success || e === undefined) throw new Error("enclave");
  return e;
}

function eidOf(): EntityID {
  const [eid, st] = makeEID({ id: Uint8Array.of(2), ts: new Date(1) });
  if (st !== Status.Success || eid === undefined) throw new Error("eid");
  return eid;
}

describe("data-tree", () => {
  test("hosts, archive, queues, and realms survive a second open", async () => {
    const db = fakeDB("data-acct-tree", stores);
    const seal = new PageSeal();
    const tree = new DataTree(db, crypto, seal);
    const kept = await tree.hosts.add({
      handle: new URL("https://h.example/"),
      label: "h",
      idx: 1,
    });
    expect(kept).toBe(false);
    await tree.hosts.recordSeqs("h", { lastSeq: 4 });
    expect(await tree.hosts.hasSeqs("h")).toBe(true);
    expect(
      await tree.hosts.add({
        handle: new URL("https://h.example/"),
        label: "h",
        idx: 1,
      }),
    ).toBe(true);
    expect((await tree.hosts.get("h"))?.lastSeq).toBe(4);

    const eid = eidOf();
    const hash = await crypto.blake3(Uint8Array.of(9));
    expect(
      await tree.messages.add([{
        key: hash,
        data: {
          eid,
          apld: APLD_PENDING,
          typ: "note",
          body: Uint8Array.of(9),
        },
      }]),
    ).toEqual([Status.Success]);
    expect(await tree.messages.has(hash)).toBe(true);
    const got = await tree.messages.get(hash);
    expect(got?.body).toEqual(Uint8Array.of(9));
    expect(got?.apld).toBe(APLD_PENDING);
    await tree.messages.markApplied([hash]);
    expect(await tree.messages.count(APLD_APPLIED)).toBe(1);
    expect((await tree.messages.last(eid))?.hash).toEqual(hash);

    await tree.uploads.enq("h", [hash]);
    expect(await tree.uploads.list("h")).toEqual([hash]);
    await tree.downloads.enq([{
      host: "h",
      seq: 3,
      kdm: new Uint8Array(8),
      head: { eid, off: 1, ctr: 2, len: 4, typ: "note" },
    }]);
    expect([...(await tree.downloads.list())][0]?.seq).toBe(3);
    expect(await tree.realms.put("inbox", 1)).toBe(Status.Success);
    expect(await tree.realms.put("inbox", 3)).toBe(Status.Success);

    const again = new DataTree(db, crypto, seal);
    expect((await again.hosts.get("h"))?.lastSeq).toBe(4);
    expect((await again.messages.get(hash))?.apld).toBe(APLD_APPLIED);
    expect(await again.uploads.count()).toBe(1);
    expect(await again.downloads.count()).toBe(1);
    const realm = await again.realms.get("inbox");
    expect(realm?.index).toBe(3);
    expect(realm?.prior).toEqual([1]);
    again.close();
    tree.close();
  });

  test("a message read loads a path and then drops it", async () => {
    const note: PageNote = { gets: 0, pages: new Map() };
    const db = fakeDB("data-acct-tree", stores, note);
    const tree = new DataTree(db, crypto, new PageSeal());
    const eid = eidOf();
    const small = await crypto.blake3(Uint8Array.of(1));
    const bigBody = new Uint8Array(100000);
    bigBody[0] = 4;
    const big = await crypto.blake3(bigBody);
    expect(
      await tree.messages.add([{
        key: big,
        data: { eid, apld: APLD_PENDING, typ: "note", body: bigBody },
      }]),
    ).toEqual([Status.Success]);
    expect(
      await tree.messages.add([{
        key: small,
        data: { eid, apld: APLD_PENDING, typ: "note", body: Uint8Array.of(1) },
      }]),
    ).toEqual([Status.Success]);
    const stored = note.pages.get("msgs")?.size ?? 0;
    const before = note.gets;
    const got = await tree.messages.get(small);
    expect(got?.body).toEqual(Uint8Array.of(1));
    const reads = note.gets - before;
    expect(reads).toBeGreaterThan(1);
    expect(reads).toBeLessThan(stored);
    expect(tree.msgs.io.resident()).toBe(1);
    const again = note.gets;
    await tree.messages.get(small);
    expect(note.gets - again).toBeGreaterThan(1);
    const heads = await tree.messages.list({ body: false });
    const wide = heads.find((row) => row.head.len === 100000);
    expect(wide?.body).toBeUndefined();
    expect(tree.msgs.io.resident()).toBe(1);
    tree.close();
  });

  test("a sealed message page 0 opens on the next connection", async () => {
    const db = fakeDB("data-acct-tree", stores);
    const seal = new XorSeal();
    const tree = new DataTree(db, crypto, seal);
    const eid = eidOf();
    const hash = await crypto.blake3(Uint8Array.of(9));
    expect(
      await tree.messages.add([{
        key: hash,
        data: {
          eid,
          apld: APLD_PENDING,
          typ: "note",
          body: Uint8Array.of(9),
        },
      }]),
    ).toEqual([Status.Success]);
    tree.close();
    const again = new DataTree(db, crypto, seal);
    const got = await again.messages.get(hash);
    expect(got?.body).toEqual(Uint8Array.of(9));
    again.close();
  });
});

describe("meta-tree", () => {
  test("a key tag written by one connection is read by the next", async () => {
    const db = fakeDB("meta-tree", ["pages"]);
    const a = accountTree(db, crypto);
    expect((await a.save(enclaveOf(1)))[1]).toBe(Status.Success);
    const name = await a.dataName("");
    expect(name?.startsWith("data-")).toBe(true);
    const b = accountTree(db, crypto);
    expect((await b.save(enclaveOf(1)))[1]).toBe(Status.Success);
    expect((await b.save(enclaveOf(2)))[1]).toBe(Status.HashMismatch);
    a.close();
    b.close();
  });

  test("copies the catalog when indexedDB.databases is missing", async () => {
    const rows = [
      { label: "a", acct: "a", data: "data-a", ents: "ents-a" },
      { label: "b", acct: "b", data: "data-b", ents: "ents-b" },
    ];
    const restore = useIndexedDB({
      open(name: string) {
        const req = {
          result: name === "meta" ? oldCatalog(rows) : undefined,
          error: null as DOMException | null,
          onsuccess: null as (() => void) | null,
          onerror: null as ((ev: Event) => void) | null,
          onupgradeneeded: null as (() => void) | null,
          transaction: null,
        };
        queueMicrotask(() => {
          if (name === "meta") req.onsuccess?.();
          else req.onerror?.(new Event("error"));
        });
        return req;
      },
    });
    try {
      const db = fakeDB("meta-tree", ["pages"]);
      const store = accountTree(db, crypto);
      expect(await copyMeta(store, db)).toBe(Status.Success);
      expect(await store.dataName("a")).toBe("data-a");
      expect(await store.dataName("b")).toBe("data-b");
      rows.push({ label: "c", acct: "c", data: "data-c", ents: "ents-c" });
      expect(await copyMeta(store, db)).toBe(Status.Success);
      expect(await store.dataName("c")).toBeUndefined();
      store.close();
    } finally {
      restore();
    }
  });

  test("a failed catalog import leaves no pages and the next copy retries", async () => {
    const rows = [
      { label: "a", acct: "a", data: "data-a", ents: "ents-a" },
      { label: "b", acct: "b", data: "d".repeat(200), ents: "ents-b" },
    ];
    const note: PageNote = { gets: 0, pages: new Map() };
    const restore = useIndexedDB({
      open(name: string) {
        const req = {
          result: name === "meta" ? oldCatalog(rows) : undefined,
          error: null as DOMException | null,
          onsuccess: null as (() => void) | null,
          onerror: null as ((ev: Event) => void) | null,
          onupgradeneeded: null as (() => void) | null,
          transaction: null,
        };
        queueMicrotask(() => {
          if (name === "meta") req.onsuccess?.();
          else req.onerror?.(new Event("error"));
        });
        return req;
      },
    });
    try {
      const db = fakeDB("meta-tree", ["pages"], note);
      const store = accountTree(db, crypto);
      expect(await copyMeta(store, db)).toBe(Status.DatabaseError);
      expect(note.pages.get("pages")?.size ?? 0).toBe(0);
      const bad = rows[1];
      if (bad !== undefined) bad.data = "data-b";
      expect(await copyMeta(store, db)).toBe(Status.Success);
      expect(await store.dataName("a")).toBe("data-a");
      expect(await store.dataName("b")).toBe("data-b");
      store.close();
    } finally {
      restore();
    }
  });
});
