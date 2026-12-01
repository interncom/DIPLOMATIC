// IndexedDB pile files round-trip through IDBPileStorage.

import "npm:fake-indexeddb@6.2.5/auto";
import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { bytesEqual } from "../../shared/binary.ts";
import { PileDB } from "../../shared/blockpile/piledb.ts";
import {
  deleteIDBPile,
  IDBPileStorage,
  openIDBPile,
} from "../../shared/blockpile/storage/idb.ts";
import { makeEID } from "../../shared/codecs/eid.ts";
import { Status } from "../../shared/consts.ts";
import { EntityID, IOp } from "../../shared/types.ts";

let seq = 0;

// fresh opens a new database. drop closes it and deletes the database.
async function fresh(): Promise<[string, IDBPileStorage]> {
  seq++;
  const name = `pile-idb-${seq}`;
  const [store, st] = await openIDBPile(name);
  if (st !== Status.Success || store === undefined) throw new Error("open");
  return [name, store];
}

async function drop(name: string, store: IDBPileStorage): Promise<void> {
  store.close();
  const st = await deleteIDBPile(name);
  if (st !== Status.Success) throw new Error("delete");
}

// eidAt builds an eid whose id ends with n and whose created time is ms.
function eidAt(n: number, ms: number): EntityID {
  const id = new Uint8Array(8);
  id[0] = n & 0xff;
  const [eid, st] = makeEID({ id, ts: new Date(ms) });
  if (st !== Status.Success || eid === undefined) throw new Error("eid");
  return eid;
}

Deno.test("openIDBPile rejects an empty name", async () => {
  assertEquals(await openIDBPile(""), [undefined, Status.InvalidParam]);
  assertEquals(await deleteIDBPile(""), Status.InvalidParam);
});

Deno.test("IDBPileStorage round-trips a file, including a subarray", async () => {
  const [name, store] = await fresh();
  try {
    const [miss, missSt] = await store.read("nope");
    assertEquals(miss, undefined);
    assertEquals(missSt, Status.NotFound);

    const raw = new Uint8Array([1, 2, 3]);
    const writing = store.write("a", raw);
    raw[0] = 9;
    assertEquals(await writing, [undefined, Status.Success]);
    const [got, st] = await store.read("a");
    assertEquals(st, Status.Success);
    assertEquals(got, new Uint8Array([1, 2, 3]));

    // A view stores its own span. Bytes outside it stay out of the file.
    const buf = new Uint8Array([7, 4, 5, 6, 8]);
    const view = buf.subarray(1, 4);
    assertEquals(await store.write("v", view), [undefined, Status.Success]);
    buf[1] = 0;
    const [span, spanSt] = await store.read("v");
    assertEquals(spanSt, Status.Success);
    assertEquals(span, new Uint8Array([4, 5, 6]));

    assertEquals(
      await store.write("a", new Uint8Array(0)),
      [undefined, Status.Success],
    );
    const [empty, emptySt] = await store.read("a");
    assertEquals(emptySt, Status.Success);
    assertEquals(empty, new Uint8Array(0));
  } finally {
    await drop(name, store);
  }
});

Deno.test("IDBPileStorage commits a run of writes, then reads them", async () => {
  const [name, store] = await fresh();
  try {
    const n = 32;
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < n; i++) {
      writes.push(store.write(`f${i}`, new Uint8Array([i])));
    }
    await Promise.all(writes);

    const reads: Promise<unknown>[] = [];
    for (let i = 0; i < n; i++) reads.push(store.read(`f${i}`));
    const got = await Promise.all(reads);
    for (let i = 0; i < n; i++) {
      assertEquals(got[i], [new Uint8Array([i]), Status.Success]);
    }

    // A read issued between two writes of one path sees the earlier bytes.
    const w1 = store.write("a", new Uint8Array([1]));
    const r1 = store.read("a");
    const w2 = store.write("a", new Uint8Array([2]));
    assertEquals(await r1, [new Uint8Array([1]), Status.Success]);
    assertEquals(await w1, [undefined, Status.Success]);
    assertEquals(await w2, [undefined, Status.Success]);
    assertEquals(await store.read("a"), [new Uint8Array([2]), Status.Success]);
  } finally {
    await drop(name, store);
  }
});

Deno.test("IDBPileStorage reads and writes a batch as one result", async () => {
  const [name, store] = await fresh();
  try {
    assertEquals(await store.writeMany([]), [undefined, Status.Success]);
    assertEquals(
      await store.writeMany([
        ["a", new Uint8Array([1])],
        ["b", new Uint8Array([2])],
      ]),
      [undefined, Status.Success],
    );
    const got = await store.readMany(["b", "missing", "a"]);
    assertEquals(got, [
      [new Uint8Array([2]), Status.Success],
      [undefined, Status.NotFound],
      [new Uint8Array([1]), Status.Success],
    ]);
  } finally {
    await drop(name, store);
  }
});

Deno.test("IDBPileStorage stores a long file as bytes the caller can keep", async () => {
  const [name, store] = await fresh();
  try {
    const small = new Uint8Array(64 * 1024 - 1);
    small[0] = 3;
    small[small.length - 1] = 4;
    const big = new Uint8Array(64 * 1024);
    big[0] = 5;
    big[big.length - 1] = 6;
    const writingS = store.write("s", small);
    const writingB = store.write("b", big);
    small[0] = 0;
    big[0] = 0;
    assertEquals(await writingS, [undefined, Status.Success]);
    assertEquals(await writingB, [undefined, Status.Success]);

    const [s, sst] = await store.read("s");
    assertEquals(sst, Status.Success);
    if (s === undefined) throw new Error("small");
    assertEquals(s.length, 64 * 1024 - 1);
    assertEquals(s[0], 3);
    assertEquals(s[s.length - 1], 4);
    const [b, bst] = await store.read("b");
    assertEquals(bst, Status.Success);
    if (b === undefined) throw new Error("big");
    assertEquals(b.length, 64 * 1024);
    assertEquals(b[0], 5);
    assertEquals(b[b.length - 1], 6);
  } finally {
    await drop(name, store);
  }
});

Deno.test("IDBPileStorage keeps files across a reopen and drops them on delete", async () => {
  const [name, store] = await fresh();
  let again: IDBPileStorage | undefined;
  let empty: IDBPileStorage | undefined;
  try {
    assertEquals(
      await store.write("a", new Uint8Array([9])),
      [undefined, Status.Success],
    );
    store.close();
    assertEquals(
      await store.read("a"),
      [undefined, Status.DatabaseClosed],
    );
    assertEquals(
      await store.write("a", new Uint8Array([1])),
      [undefined, Status.DatabaseClosed],
    );

    const [reopened, ast] = await openIDBPile(name);
    if (ast !== Status.Success || reopened === undefined) {
      throw new Error("reopen");
    }
    again = reopened;
    assertEquals(await again.read("a"), [new Uint8Array([9]), Status.Success]);
    again.close();
    assertEquals(await deleteIDBPile(name), Status.Success);

    const [freshEmpty, est] = await openIDBPile(name);
    if (est !== Status.Success || freshEmpty === undefined) {
      throw new Error("empty");
    }
    empty = freshEmpty;
    assertEquals(await empty.read("a"), [undefined, Status.NotFound]);
    empty.close();
  } finally {
    store.close();
    again?.close();
    empty?.close();
    await deleteIDBPile(name);
  }
});

Deno.test("PileDB save and load round-trip through IndexedDB", async () => {
  const [name, store] = await fresh();
  try {
    const db = new PileDB();
    const child = eidAt(3, 3_000);
    const parent = eidAt(4, 4_000);
    const gone = eidAt(5, 5_000);
    const body = new Uint8Array([8, 9]);
    const op: IOp = {
      eid: child,
      off: 1,
      ctr: 1,
      type: "note",
      pid: parent,
      tags: ["a", "ü"],
      body,
    };
    const stored = await db.apply([
      op,
      { eid: gone, off: 0, ctr: 1, type: "task", body: new Uint8Array([4]) },
    ]);
    assertEquals(stored.stats, [Status.Success, Status.Success]);
    const deleted = await db.apply([{ eid: gone, off: 10, ctr: 2 }]);
    assertEquals(deleted.stats, [Status.Success]);
    assertEquals(await db.save(store), [undefined, Status.Success]);

    const loaded = new PileDB();
    assertEquals(await loaded.load(store), [undefined, Status.Success]);
    const [ent, entSt] = await loaded.getEnt(child);
    assertEquals(entSt, Status.Success);
    if (ent === undefined) throw new Error("ent");
    assertEquals(bytesEqual(ent.eid, child), true);
    assertEquals(bytesEqual(ent.pid ?? new Uint8Array(), parent), true);
    assertEquals(ent.tags, ["a", "ü"]);
    assertEquals(ent.type, "note");
    assertEquals(ent.createdAt, new Date(3_000));
    assertEquals(ent.updatedAt, new Date(3_001));
    assertEquals(ent.ctr, 1);
    assertEquals(ent.body, body);
    const [tomb, tombSt] = await loaded.getRow(gone);
    assertEquals(tombSt, Status.Success);
    assertEquals(tomb, { eid: gone, updatedAt: new Date(5_010), ctr: 2 });
    const [live, liveSt] = await loaded.getEnt(gone);
    assertEquals(liveSt, Status.Success);
    assertEquals(live, undefined);
  } finally {
    await drop(name, store);
  }
});
