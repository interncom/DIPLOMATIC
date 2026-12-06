// The one-time copy from the object-store databases into the tree files.

import { describe, expect, test } from "vitest";
import { btob64, btoh } from "../src/shared/binary";
import { makeEID } from "../src/shared/codecs/eid";
import crypto from "../src/crypto";
import { PageSeal } from "../src/shared/blockpile/btree/pageseal";
import { Status } from "../src/shared/consts";
import { copyFrom } from "../src/stores/tree/copy";
import { DataTree } from "../src/stores/tree/data";
import { APLD_PENDING } from "../src/types";

const pageStores = ["msgs", "hosts", "seqs", "ups", "dns", "realms", "mark"];

// PageFile is the fake tree database plus the maps behind its object stores.
type PageFile = IDBDatabase & {
  pages: Map<string, Map<number | string, Uint8Array>>;
};

// pageDB is the tree file. count is what DataTree.empty reads.
function pageDB(name: string): PageFile {
  const pages = new Map<string, Map<number | string, Uint8Array>>();
  for (const store of pageStores) pages.set(store, new Map());
  const db = {
    name,
    pages,
    onversionchange: null as (() => void) | null,
    close() {},
    transaction() {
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
            get(key: number | string) {
              const req = {
                result: undefined as unknown,
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              ops.push(() => {
                req.result = map.get(key);
                req.onsuccess?.();
              });
              return req;
            },
            put(val: Uint8Array, key: number | string) {
              ops.push(() => {
                const copy = new Uint8Array(val.byteLength);
                copy.set(val);
                map.set(key, copy);
              });
              return { onerror: null as (() => void) | null };
            },
            delete(key: number | string) {
              ops.push(() => {
                map.delete(key);
              });
              return { onerror: null as (() => void) | null };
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
  return db as PageFile;
}

// rowDB is the old object-store database. Values are the stored rows.
function rowDB(
  tables: Record<string, Map<string, unknown>>,
): IDBDatabase {
  const db = {
    name: "data-ab",
    objectStoreNames: {
      contains(name: string) {
        return tables[name] !== undefined;
      },
    },
    close() {},
    transaction(name: string) {
      const map = tables[name];
      if (map === undefined) throw new Error(name);
      const ops: Array<() => void> = [];
      const tx = {
        oncomplete: null as (() => void) | null,
        onerror: null as (() => void) | null,
        objectStore() {
          return {
            getAll() {
              const req = {
                result: undefined as unknown,
                onsuccess: null as (() => void) | null,
                onerror: null as (() => void) | null,
              };
              ops.push(() => {
                req.result = [...map.values()];
                req.onsuccess?.();
              });
              return req;
            },
            openCursor() {
              const keys = [...map.keys()].sort();
              let i = 0;
              const req = {
                result: null as {
                  key: string;
                  value: unknown;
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
                if (key === undefined) {
                  req.onerror?.();
                  return;
                }
                req.result = {
                  key,
                  value: map.get(key),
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
      queueMicrotask(() => {
        while (ops.length > 0) {
          const op = ops.shift();
          if (op !== undefined) op();
        }
        tx.oncomplete?.();
      });
      return tx;
    },
  };
  return db as IDBDatabase;
}

describe("copy into the tree", () => {
  test("rows move once and a later copy does not add more", async () => {
    const [eid, est] = makeEID({ id: Uint8Array.of(4), ts: new Date(2) });
    expect(est).toBe(Status.Success);
    if (eid === undefined) return;
    const hash = await crypto.blake3(Uint8Array.of(9));
    const other = await crypto.blake3(Uint8Array.of(8));
    const messages = new Map<string, unknown>([
      [btob64(hash), {
        eid,
        apld: APLD_PENDING,
        typ: "note",
        off: 1,
        ctr: 2,
        body: Uint8Array.of(9),
      }],
      [btob64(other), {
        eid,
        apld: "t",
        typ: "note",
        off: 0,
        ctr: 1,
      }],
    ]);
    const old = rowDB({
      hosts: new Map([["h", {
        label: "h",
        handle: "https://h.example/",
        idx: 1,
        clockOffset: 1.5,
      }]]),
      host_seqs: new Map([["c", {
        host: "h",
        label: "",
        index: 0,
        lastSeq: 0,
      }]]),
      uploadQueue: new Map([["u", { host: "h", hash: btoh(hash) }]]),
      downloadQueue: new Map([["d", {
        host: "h",
        seq: 3,
        kdm: new Uint8Array(8),
        head: { eid, off: 1, ctr: 2, len: 1, typ: "note" },
      }]]),
      realms: new Map([["inbox", { label: "inbox", index: 3, prior: [1] }]]),
      messages,
    });
    const tree = new DataTree(pageDB("data-ab-tree"), crypto, new PageSeal());
    expect(await copyFrom(tree, old)).toBe(Status.Success);
    expect(await tree.hosts.hasSeqs("h")).toBe(true);
    expect((await tree.hosts.get("h"))?.lastSeq).toBe(0);
    expect((await tree.hosts.get("h"))?.idx).toBe(1);
    expect((await tree.hosts.get("h"))?.clockOffset).toBe(2);
    expect(await tree.uploads.list("h")).toEqual([hash]);
    expect([...(await tree.downloads.list())][0]?.seq).toBe(3);
    const realm = await tree.realms.get("inbox");
    expect(realm?.index).toBe(3);
    expect(realm?.prior).toEqual([1]);
    expect(await tree.messages.count()).toBe(2);
    const got = await tree.messages.get(hash);
    expect(got?.body).toEqual(Uint8Array.of(9));
    expect(got?.apld).toBe(APLD_PENDING);

    messages.set(btob64(await crypto.blake3(Uint8Array.of(7))), {
      eid,
      apld: APLD_PENDING,
      off: 4,
      ctr: 4,
    });
    expect(await copyFrom(tree, old)).toBe(Status.Success);
    expect(await tree.messages.count()).toBe(2);
    expect(await tree.msgsDone()).toBe(true);
    tree.close();
  });

  test("a cleared mark copies archive rows the first pass missed", async () => {
    const [eid, est] = makeEID({ id: Uint8Array.of(4), ts: new Date(2) });
    expect(est).toBe(Status.Success);
    if (eid === undefined) return;
    const hash = await crypto.blake3(Uint8Array.of(9));
    const messages = new Map<string, unknown>([
      [btob64(hash), {
        eid,
        apld: APLD_PENDING,
        typ: "note",
        off: 1,
        ctr: 2,
        body: Uint8Array.of(9),
      }],
    ]);
    const old = rowDB({ messages });
    const db = pageDB("data-ab-tree");
    const tree = new DataTree(db, crypto, new PageSeal());
    expect(await copyFrom(tree, old)).toBe(Status.Success);
    expect(await tree.messages.count()).toBe(1);
    const later = await crypto.blake3(Uint8Array.of(7));
    messages.set(btob64(later), {
      eid,
      apld: APLD_PENDING,
      off: 4,
      ctr: 4,
    });
    expect(await copyFrom(tree, old)).toBe(Status.Success);
    expect(await tree.messages.count()).toBe(1);
    db.pages.get("mark")?.delete("msgs");
    expect(await copyFrom(tree, old)).toBe(Status.Success);
    expect(await tree.messages.count()).toBe(2);
    expect(await tree.msgsDone()).toBe(true);
    tree.close();
  });

  test("a bad archive key is not marked copied", async () => {
    const [eid, est] = makeEID({ id: Uint8Array.of(4), ts: new Date(2) });
    expect(est).toBe(Status.Success);
    if (eid === undefined) return;
    const hash = await crypto.blake3(Uint8Array.of(9));
    const messages = new Map<string, unknown>([
      ["not-a-hash", { eid, apld: APLD_PENDING, off: 1, ctr: 1 }],
      [btob64(hash), {
        eid,
        apld: APLD_PENDING,
        typ: "note",
        off: 1,
        ctr: 2,
        body: Uint8Array.of(9),
      }],
    ]);
    const old = rowDB({ messages });
    const tree = new DataTree(pageDB("data-ab-tree"), crypto, new PageSeal());
    expect(await copyFrom(tree, old)).toBe(Status.InvalidMessage);
    expect(await tree.messages.count()).toBe(0);
    expect(await tree.msgsDone()).toBe(false);
    messages.delete("not-a-hash");
    expect(await copyFrom(tree, old)).toBe(Status.Success);
    expect(await tree.messages.count()).toBe(1);
    expect(await tree.msgsDone()).toBe(true);
    tree.close();
  });
});
