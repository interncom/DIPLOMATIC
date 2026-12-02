// Filesystem pile files round-trip through FilePileStorage.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { bytesEqual } from "../../shared/binary.ts";
import { colChunkBytes, Column } from "../../shared/blockpile/column.ts";
import { PileDB } from "../../shared/blockpile/piledb.ts";
import {
  colPackTail,
  planColPack,
  readColPack,
} from "../../shared/blockpile/storage/colpack.ts";
import { colFiles, loadCols } from "../../shared/blockpile/storage/column.ts";
import { makeEID } from "../../shared/codecs/eid.ts";
import { Status } from "../../shared/consts.ts";
import { EntityID, IOp } from "../../shared/types.ts";
import { FilePileStorage, openFilePile } from "../src/storage/pilefile.ts";

let seq = 0;

// fresh opens an empty directory.
async function fresh(): Promise<[string, FilePileStorage]> {
  seq++;
  const dir = `/tmp/diplomatic-pilefile-${seq}`;
  await Deno.remove(dir, { recursive: true }).catch(() => undefined);
  const [store, st] = await openFilePile(dir);
  if (st !== Status.Success || store === undefined) throw new Error("open");
  return [dir, store];
}

async function drop(dir: string): Promise<void> {
  await Deno.remove(dir, { recursive: true });
}

// names lists one directory.
async function names(dir: string): Promise<string[]> {
  const out: string[] = [];
  for await (const ent of Deno.readDir(dir)) out.push(ent.name);
  out.sort();
  return out;
}

// eidAt builds an eid whose id ends with n and whose created time is ms.
function eidAt(n: number, ms: number): EntityID {
  const id = new Uint8Array(8);
  id[0] = n & 0xff;
  const [eid, st] = makeEID({ id, ts: new Date(ms) });
  if (st !== Status.Success || eid === undefined) throw new Error("eid");
  return eid;
}

Deno.test("openFilePile rejects an empty directory", async () => {
  assertEquals(await openFilePile(""), [undefined, Status.InvalidParam]);
});

Deno.test("planColPack keeps a longer tail in place and rebuilds an earlier page", () => {
  const idx = { offs: [0, 4], lens: [4, 2] };
  const [same, sameSt] = planColPack(idx, [{
    i: 0,
    bytes: new Uint8Array([9, 9, 9, 9]),
  }]);
  assertEquals(sameSt, Status.Success);
  assertEquals(same?.kind, "inplace");

  const [tail, tailSt] = planColPack(idx, [{
    i: 1,
    bytes: new Uint8Array([1, 2, 3]),
  }]);
  assertEquals(tailSt, Status.Success);
  if (tail === undefined || tail.kind !== "tail") throw new Error("tail");
  assertEquals(tail.indexAt, 7);
  assertEquals(tail.end, 7 + 16 + 8);

  const [rebuild, rebuildSt] = planColPack(idx, [{
    i: 0,
    bytes: new Uint8Array([1]),
  }]);
  assertEquals(rebuildSt, Status.Success);
  assertEquals(rebuild?.kind, "rebuild");
  assertEquals(
    planColPack(idx, [{ i: -1, bytes: new Uint8Array(0) }])[1],
    Status.OutOfBounds,
  );
});

Deno.test("readColPack reads a packed tail", () => {
  const pages = new Uint8Array([1, 2, 3, 4]);
  const tail = colPackTail([0, 3], [3, 1]);
  const file = new Uint8Array(pages.byteLength + tail.byteLength);
  file.set(pages);
  file.set(tail, pages.byteLength);
  const [idx, st] = readColPack(file);
  assertEquals(st, Status.Success);
  assertEquals(idx, { offs: [0, 3], lens: [3, 1] });
  assertEquals(readColPack(new Uint8Array(8))[1], Status.InvalidMessage);
});

Deno.test("FilePileStorage round-trips a file and packs column pages", async () => {
  const [dir, store] = await fresh();
  try {
    assertEquals(await store.writeMany([]), [undefined, Status.Success]);
    assertEquals(await store.read("nope"), [undefined, Status.NotFound]);
    assertEquals(
      (await store.write("../x", new Uint8Array([1])))[1],
      Status.InvalidParam,
    );
    assertEquals(
      (await store.write("a/b", new Uint8Array([1])))[1],
      Status.InvalidParam,
    );

    const raw = new Uint8Array([1, 2, 3]);
    const writing = store.write("gen", raw);
    raw[0] = 9;
    assertEquals(await writing, [undefined, Status.Success]);
    assertEquals(await store.read("gen"), [
      new Uint8Array([1, 2, 3]),
      Status.Success,
    ]);

    assertEquals(
      await store.writeMany([
        ["crds00000001.col", new Uint8Array([4])],
        ["crds00000000.col", new Uint8Array([1, 2, 3])],
        ["crds.cnt", new Uint8Array([9])],
      ]),
      [undefined, Status.Success],
    );
    assertEquals(await names(dir), ["cols", "crds.cnt", "gen"]);
    assertEquals(await names(`${dir}/cols`), ["crds"]);
    const packed = await Deno.stat(`${dir}/cols/crds`);
    assertEquals(packed.size, 3 + 1 + 16 + 8);
    assertEquals(
      await store.read("crds00000000.col"),
      [new Uint8Array([1, 2, 3]), Status.Success],
    );
    assertEquals(
      await store.read("crds00000001.col"),
      [new Uint8Array([4]), Status.Success],
    );
    assertEquals(
      await store.read("crds00000002.col"),
      [undefined, Status.NotFound],
    );

    // Same-length edit of page 0. Page 1 stays at its offset.
    assertEquals(
      await store.write("crds00000000.col", new Uint8Array([7, 7, 7])),
      [undefined, Status.Success],
    );
    assertEquals(
      await store.readMany(["crds00000001.col", "crds00000000.col", "gen"]),
      [
        [new Uint8Array([4]), Status.Success],
        [new Uint8Array([7, 7, 7]), Status.Success],
        [new Uint8Array([1, 2, 3]), Status.Success],
      ],
    );

    // A longer last page keeps page 0. A shorter page 0 rebuilds.
    assertEquals(
      await store.write("crds00000001.col", new Uint8Array([4, 5])),
      [undefined, Status.Success],
    );
    assertEquals(
      await store.read("crds00000000.col"),
      [new Uint8Array([7, 7, 7]), Status.Success],
    );
    assertEquals(
      await store.write("crds00000000.col", new Uint8Array([8])),
      [undefined, Status.Success],
    );
    assertEquals(
      await store.readMany(["crds00000000.col", "crds00000001.col"]),
      [
        [new Uint8Array([8]), Status.Success],
        [new Uint8Array([4, 5]), Status.Success],
      ],
    );
    assertEquals((await Deno.stat(`${dir}/cols/crds`)).size, 1 + 2 + 16 + 8);

    const again = new FilePileStorage(dir);
    assertEquals(
      await again.read("crds00000001.col"),
      [new Uint8Array([4, 5]), Status.Success],
    );

    await Deno.writeFile(`${dir}/cols/crds`, new Uint8Array(8));
    assertEquals(
      (await store.read("crds00000000.col"))[1],
      Status.InvalidMessage,
    );
  } finally {
    await drop(dir);
  }
});

Deno.test("FilePileStorage loads column chunks and a pile", async () => {
  const [dir, store] = await fresh();
  try {
    const col = new Column(8);
    const per = colChunkBytes / 8;
    assertEquals(col.cover(per + 1), Status.Success);
    assertEquals(col.setNum(0, 7), [0, Status.Success]);
    assertEquals(col.setNum(per, 9), [per, Status.Success]);
    const [files, fst] = colFiles("crds", col, undefined);
    assertEquals(fst, Status.Success);
    if (files === undefined) throw new Error("files");
    assertEquals(await store.writeMany(files), [undefined, Status.Success]);
    assertEquals(await names(`${dir}/cols`), ["crds"]);
    const count = await store.read("crds.cnt");
    if (count[1] !== Status.Success || count[0] === undefined) {
      throw new Error("count");
    }
    const [loaded, st] = await loadCols(store, [{
      name: "crds",
      width: 8,
      blank: 0,
      count: count[0],
    }]);
    assertEquals(st, Status.Success);
    const back = loaded?.[0];
    if (back === undefined) throw new Error("col");
    assertEquals(back.num, per + 1);
    assertEquals(back.getNum(0), 7);
    assertEquals(back.getNum(per), 9);

    // One more slot appends a page. The first page stays readable.
    assertEquals(col.setNum(per, 11), [per, Status.Success]);
    const [tail, tailSt] = colFiles("crds", col, [1]);
    assertEquals(tailSt, Status.Success);
    if (tail === undefined) throw new Error("tail");
    assertEquals(await store.writeMany(tail), [undefined, Status.Success]);
    assertEquals(await store.read("crds00000000.col"), [
      back.chunkBytes(0)?.slice(),
      Status.Success,
    ]);
  } finally {
    await drop(dir);
  }
});

Deno.test("PileDB saveDirty round-trips through FilePileStorage", async () => {
  const [dir, store] = await fresh();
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
    assertEquals(await db.saveDirty(store), [undefined, Status.Success]);
    const edited = await db.apply([{
      eid: child,
      off: 5,
      ctr: 2,
      type: "note",
      pid: parent,
      tags: ["a", "ü"],
      body,
    }]);
    assertEquals(edited.stats, [Status.Success]);
    assertEquals(await db.saveDirty(store), [undefined, Status.Success]);

    const loadedDb = new PileDB();
    assertEquals(await loadedDb.load(store), [undefined, Status.Success]);
    const [ent, entSt] = await loadedDb.getEnt(child);
    assertEquals(entSt, Status.Success);
    if (ent === undefined) throw new Error("ent");
    assertEquals(bytesEqual(ent.eid, child), true);
    assertEquals(bytesEqual(ent.pid ?? new Uint8Array(), parent), true);
    assertEquals(ent.tags, ["a", "ü"]);
    assertEquals(ent.type, "note");
    assertEquals(ent.createdAt, new Date(3_000));
    assertEquals(ent.updatedAt, new Date(3_005));
    assertEquals(ent.ctr, 2);
    assertEquals(ent.body, body);
    const [tomb, tombSt] = await loadedDb.getRow(gone);
    assertEquals(tombSt, Status.Success);
    assertEquals(tomb, { eid: gone, updatedAt: new Date(5_010), ctr: 2 });
  } finally {
    await drop(dir);
  }
});
