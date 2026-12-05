// Protocol tables and the account catalog round-trip through a fake page database.

import { describe, expect, test } from "vitest";
import crypto from "../src/crypto";
import { Enclave } from "../src/shared/crypto/enclave";
import { makeEID } from "../src/shared/codecs/eid";
import type { EntityID } from "../src/shared/types";
import { PageSeal } from "../src/shared/blockpile/pageseal";
import { Status } from "../src/shared/consts";
import { accountTree } from "../src/stores/tree/acct";
import { DataTree } from "../src/stores/tree/data";
import { APLD_APPLIED, APLD_PENDING } from "../src/types";

const stores = ["msgs", "hosts", "seqs", "ups", "dns", "realms"];

// fakeDB keeps one page map per object store and applies a transaction in order.
function fakeDB(name: string, names: readonly string[]): IDBDatabase {
  const pages = new Map<string, Map<number, Uint8Array>>();
  for (const store of names) pages.set(store, new Map());
  const db = {
    name,
    onversionchange: null as (() => void) | null,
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
});
