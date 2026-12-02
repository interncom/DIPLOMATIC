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

Deno.test("planColPack parks a longer page at the end and keeps the other column", () => {
  const pack = {
    cols: [{ name: "crds", num: undefined, offs: [0, 4], lens: [4, 2] }],
    end: 6,
    gen: 0,
  };
  const [same, sameSt] = planColPack(pack, [{
    name: "crds",
    i: 0,
    bytes: new Uint8Array([9, 9, 9, 9]),
  }]);
  assertEquals(sameSt, Status.Success);
  assertEquals(same?.kind, "inplace");

  const [tail, tailSt] = planColPack(pack, [{
    name: "crds",
    i: 1,
    bytes: new Uint8Array([1, 2, 3]),
  }]);
  assertEquals(tailSt, Status.Success);
  if (tail === undefined || tail.kind !== "tail") throw new Error("tail");
  assertEquals(tail.indexAt, 9);
  assertEquals(tail.puts[0]?.off, 6);

  const [short, shortSt] = planColPack(pack, [{
    name: "crds",
    i: 0,
    bytes: new Uint8Array([1]),
  }]);
  assertEquals(shortSt, Status.Success);
  if (short === undefined || short.kind !== "tail") throw new Error("short");
  assertEquals(short.indexAt, 6);
  assertEquals(short.puts[0]?.off, 0);
  assertEquals(
    planColPack(pack, [{ name: "crds", i: -1, bytes: new Uint8Array(0) }])[1],
    Status.OutOfBounds,
  );

  // upds is listed first. Name order still packs crds, then upds.
  const [both, bothSt] = planColPack({ cols: [], end: 0, gen: 0 }, [
    { name: "upds", i: 0, bytes: new Uint8Array([8, 8]) },
    { name: "crds", i: 0, bytes: new Uint8Array([1, 2, 3]) },
  ]);
  assertEquals(bothSt, Status.Success);
  if (both === undefined || both.kind !== "tail") throw new Error("both");
  assertEquals(both.puts.map((put) => put.off), [0, 3]);
  assertEquals(both.indexAt, 5);

  // The same count keeps an in-place page. A new count rewrites the index.
  const counted = {
    cols: [{ name: "crds", num: 2, offs: [0], lens: [4] }],
    end: 4,
    gen: 0,
  };
  const page = [{ name: "crds", i: 0, bytes: new Uint8Array([1, 1, 1, 1]) }];
  const [held, heldSt] = planColPack(counted, page, [{ name: "crds", num: 2 }]);
  assertEquals(heldSt, Status.Success);
  assertEquals(held?.kind, "inplace");
  const [bumped, bumpedSt] = planColPack(counted, page, [{
    name: "crds",
    num: 3,
  }]);
  assertEquals(bumpedSt, Status.Success);
  assertEquals(bumped?.kind, "tail");

  // A longer crds page moves to the end. upds keeps offset 3.
  const grown = planColPack({
    cols: [
      { name: "crds", num: undefined, offs: [0], lens: [3] },
      { name: "upds", num: undefined, offs: [3], lens: [2] },
    ],
    end: 5,
    gen: 7,
  }, [{ name: "crds", i: 0, bytes: new Uint8Array([1, 2, 3, 4]) }]);
  assertEquals(grown[1], Status.Success);
  if (grown[0] === undefined || grown[0].kind !== "tail") {
    throw new Error("grown");
  }
  assertEquals(grown[0].puts[0]?.off, 5);
  const file = new Uint8Array(grown[0].end);
  file.set(grown[0].tail, grown[0].indexAt);
  const [back, backSt] = readColPack(file);
  assertEquals(backSt, Status.Success);
  assertEquals(back?.gen, 7);
  assertEquals(back?.cols[0]?.offs, [5]);
  assertEquals(back?.cols[1], {
    name: "upds",
    num: undefined,
    offs: [3],
    lens: [2],
  });

  // The same counter stays unwritten. A new one is patched in place.
  const heldGen = { ...counted, gen: 4 };
  const [stay, staySt] = planColPack(
    heldGen,
    page,
    [{ name: "crds", num: 2 }],
    4,
  );
  assertEquals(staySt, Status.Success);
  if (stay === undefined || stay.kind !== "inplace") throw new Error("stay");
  assertEquals(stay.gen, undefined);
  const [step, stepSt] = planColPack(
    heldGen,
    page,
    [{ name: "crds", num: 2 }],
    5,
  );
  assertEquals(stepSt, Status.Success);
  if (step === undefined || step.kind !== "inplace") throw new Error("step");
  assertEquals(step.gen, 5);
  const [only, onlySt] = planColPack({ cols: [], end: 0, gen: 0 }, [], [], 1);
  assertEquals(onlySt, Status.Success);
  if (only === undefined || only.kind !== "tail") throw new Error("only");
  assertEquals(only.end, 18);
  const onlyFile = new Uint8Array(only.end);
  onlyFile.set(only.tail, only.indexAt);
  const [onlyBack, onlyBackSt] = readColPack(onlyFile);
  assertEquals(onlyBackSt, Status.Success);
  assertEquals(onlyBack?.gen, 1);
  assertEquals(onlyBack?.cols, []);
  assertEquals(planColPack(heldGen, [], [], -1)[1], Status.InvalidParam);
  assertEquals(planColPack(heldGen, [], [], 1.5)[1], Status.InvalidParam);

  // The same map length stays in place. A longer map appends past the payload.
  const withMap = { ...heldGen, end: 8, map: { off: 4, len: 4 } };
  const [mapSame, mapSameSt] = planColPack(
    withMap,
    [],
    [],
    undefined,
    new Uint8Array([2, 0, 0, 0]),
  );
  assertEquals(mapSameSt, Status.Success);
  if (mapSame === undefined || mapSame.kind !== "inplace") {
    throw new Error("mapSame");
  }
  assertEquals(mapSame.puts[0]?.off, 4);
  const [mapLong, mapLongSt] = planColPack(
    withMap,
    [],
    [],
    undefined,
    new Uint8Array(8),
  );
  assertEquals(mapLongSt, Status.Success);
  if (mapLong === undefined || mapLong.kind !== "tail") {
    throw new Error("mapLong");
  }
  assertEquals(mapLong.puts[0]?.off, 8);
  assertEquals(
    planColPack(withMap, [], [], undefined, new Uint8Array([1]))[1],
    Status.InvalidMessage,
  );

  // Same order length stays in place. A longer order appends past the payload.
  const withOrder = { ...heldGen, end: 8, order: { off: 4, len: 4 } };
  const [ordSame, ordSameSt] = planColPack(
    withOrder,
    [],
    [],
    undefined,
    undefined,
    new Uint8Array([3, 0, 0, 0]),
  );
  assertEquals(ordSameSt, Status.Success);
  if (ordSame === undefined || ordSame.kind !== "inplace") {
    throw new Error("ordSame");
  }
  assertEquals(ordSame.puts[0]?.off, 4);
  const [ordLong, ordLongSt] = planColPack(
    withOrder,
    [],
    [],
    undefined,
    undefined,
    new Uint8Array(8),
  );
  assertEquals(ordLongSt, Status.Success);
  if (ordLong === undefined || ordLong.kind !== "tail") {
    throw new Error("ordLong");
  }
  assertEquals(ordLong.puts[0]?.off, 8);
  assertEquals(
    planColPack(
      withOrder,
      [],
      [],
      undefined,
      undefined,
      new Uint8Array([1]),
    )[1],
    Status.InvalidMessage,
  );
});

Deno.test("readColPack reads a packed tail", () => {
  const pages = new Uint8Array([1, 2, 3, 4]);
  const [tail, tst] = colPackTail([{
    name: "crds",
    num: undefined,
    offs: [0, 3],
    lens: [3, 1],
  }], 0);
  assertEquals(tst, Status.Success);
  if (tail === undefined) throw new Error("tail");
  const file = new Uint8Array(pages.byteLength + tail.byteLength);
  file.set(pages);
  file.set(tail, pages.byteLength);
  const [pack, st] = readColPack(file);
  assertEquals(st, Status.Success);
  assertEquals(pack, {
    cols: [{ name: "crds", num: undefined, offs: [0, 3], lens: [3, 1] }],
    end: 4,
    gen: 0,
    map: undefined,
    order: undefined,
  });
  assertEquals(readColPack(new Uint8Array(8))[1], Status.InvalidMessage);
  assertEquals(colPackTail([], 1.5)[1], Status.InvalidParam);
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
    const writing = store.write("note", raw);
    raw[0] = 9;
    assertEquals(await writing, [undefined, Status.Success]);
    assertEquals(await store.read("note"), [
      new Uint8Array([1, 2, 3]),
      Status.Success,
    ]);
    assertEquals(await store.read("gen"), [undefined, Status.NotFound]);

    assertEquals(
      await store.writeMany([
        ["crds00000001.col", new Uint8Array([4])],
        ["crds00000000.col", new Uint8Array([1, 2, 3])],
        ["crds.cnt", new Uint8Array([9, 0, 0, 0])],
      ]),
      [undefined, Status.Success],
    );
    assertEquals(
      (await store.write("crds.cnt", new Uint8Array([9])))[1],
      Status.InvalidMessage,
    );
    assertEquals(await names(dir), ["columns", "note"]);
    // 4 payload bytes, 36 index bytes, 12 trailer bytes.
    const packed = await Deno.stat(`${dir}/columns`);
    assertEquals(packed.size, 52);
    assertEquals(await store.read("gen"), [
      new Uint8Array([0, 0, 0, 0]),
      Status.Success,
    ]);
    assertEquals(
      (await store.write("gen", new Uint8Array([9])))[1],
      Status.InvalidMessage,
    );
    assertEquals((await Deno.stat(`${dir}/columns`)).size, 52);
    assertEquals(
      await store.write("gen", new Uint8Array([2, 0, 0, 0])),
      [undefined, Status.Success],
    );
    assertEquals(await names(dir), ["columns", "note"]);
    assertEquals((await Deno.stat(`${dir}/columns`)).size, 52);
    assertEquals(await store.read("gen"), [
      new Uint8Array([2, 0, 0, 0]),
      Status.Success,
    ]);
    assertEquals(
      await store.read("crds.cnt"),
      [new Uint8Array([9, 0, 0, 0]), Status.Success],
    );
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
        [new Uint8Array([2, 0, 0, 0]), Status.Success],
      ],
    );

    // A longer last page moves to the end. A shorter page 0 keeps its offset.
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
    // Payload stays 6 bytes. The index is still 36 bytes plus the trailer.
    assertEquals((await Deno.stat(`${dir}/columns`)).size, 54);
    assertEquals(await store.read("gen"), [
      new Uint8Array([2, 0, 0, 0]),
      Status.Success,
    ]);

    const again = new FilePileStorage(dir);
    assertEquals(
      await again.read("crds00000001.col"),
      [new Uint8Array([4, 5]), Status.Success],
    );

    // A second column shares the file. Growing crds leaves upds in place.
    assertEquals(
      await store.write("upds00000000.col", new Uint8Array([6, 6])),
      [undefined, Status.Success],
    );
    assertEquals(await names(dir), ["columns", "note"]);
    assertEquals(
      await store.read("upds.cnt"),
      [undefined, Status.NotFound],
    );
    assertEquals(
      await store.read("crds.cnt"),
      [new Uint8Array([9, 0, 0, 0]), Status.Success],
    );
    assertEquals(
      await store.write("crds00000001.col", new Uint8Array([4, 5, 6])),
      [undefined, Status.Success],
    );
    assertEquals(
      await store.readMany([
        "crds00000000.col",
        "crds00000001.col",
        "upds00000000.col",
      ]),
      [
        [new Uint8Array([8]), Status.Success],
        [new Uint8Array([4, 5, 6]), Status.Success],
        [new Uint8Array([6, 6]), Status.Success],
      ],
    );

    await Deno.writeFile(`${dir}/columns`, new Uint8Array(8));
    assertEquals(
      (await store.read("crds00000000.col"))[1],
      Status.InvalidMessage,
    );
  } finally {
    await drop(dir);
  }
});

Deno.test("FilePileStorage stores the block map in columns", async () => {
  const [dir, store] = await fresh();
  try {
    assertEquals(
      await store.read("blockmap-bodies.map"),
      [undefined, Status.NotFound],
    );
    assertEquals(
      (await store.write("blockmap-bodies.map", new Uint8Array([1])))[1],
      Status.InvalidMessage,
    );
    assertEquals(await names(dir), []);
    assertEquals(
      await store.write("blockmap-bodies.map", new Uint8Array(0)),
      [undefined, Status.Success],
    );
    assertEquals(await names(dir), ["columns"]);
    assertEquals(
      await store.read("blockmap-bodies.map"),
      [new Uint8Array(0), Status.Success],
    );
    const map = new Uint8Array([1, 0, 0, 0]);
    assertEquals(
      await store.write("blockmap-bodies.map", map),
      [undefined, Status.Success],
    );
    assertEquals(
      await store.read("blockmap-bodies.map"),
      [map, Status.Success],
    );
    const size = (await Deno.stat(`${dir}/columns`)).size;
    const next = new Uint8Array([2, 0, 0, 0]);
    assertEquals(
      await store.write("blockmap-bodies.map", next),
      [undefined, Status.Success],
    );
    assertEquals((await Deno.stat(`${dir}/columns`)).size, size);
    assertEquals(await names(dir), ["columns"]);
    assertEquals(
      await store.write("crds00000000.col", new Uint8Array([7])),
      [undefined, Status.Success],
    );
    assertEquals(
      await store.readMany(["crds00000000.col", "blockmap-bodies.map"]),
      [
        [new Uint8Array([7]), Status.Success],
        [next, Status.Success],
      ],
    );
    const grown = new Uint8Array(8);
    grown[0] = 3;
    assertEquals(
      await store.write("blockmap-bodies.map", grown),
      [undefined, Status.Success],
    );
    assertEquals(
      await store.readMany(["blockmap-bodies.map", "crds00000000.col"]),
      [
        [grown, Status.Success],
        [new Uint8Array([7]), Status.Success],
      ],
    );
  } finally {
    await drop(dir);
  }
});

Deno.test("FilePileStorage stores the eid order in columns", async () => {
  const [dir, store] = await fresh();
  try {
    assertEquals(
      await store.read("eidorder.ord"),
      [undefined, Status.NotFound],
    );
    assertEquals(
      (await store.write("eidorder.ord", new Uint8Array([1])))[1],
      Status.InvalidMessage,
    );
    assertEquals(await names(dir), []);
    const order = new Uint8Array(8);
    order[0] = 4;
    assertEquals(
      await store.write("eidorder.ord", order),
      [undefined, Status.Success],
    );
    assertEquals(await names(dir), ["columns"]);
    assertEquals(await store.read("eidorder.ord"), [order, Status.Success]);
    const size = (await Deno.stat(`${dir}/columns`)).size;
    const next = new Uint8Array(8);
    next[0] = 5;
    assertEquals(
      await store.write("eidorder.ord", next),
      [undefined, Status.Success],
    );
    assertEquals((await Deno.stat(`${dir}/columns`)).size, size);
    assertEquals(await names(dir), ["columns"]);
    assertEquals(
      await store.write("crds00000000.col", new Uint8Array([7])),
      [undefined, Status.Success],
    );
    assertEquals(
      await store.readMany(["crds00000000.col", "eidorder.ord"]),
      [
        [new Uint8Array([7]), Status.Success],
        [next, Status.Success],
      ],
    );
    const grown = new Uint8Array(12);
    grown[0] = 6;
    assertEquals(
      await store.write("eidorder.ord", grown),
      [undefined, Status.Success],
    );
    assertEquals(
      await store.readMany(["eidorder.ord", "crds00000000.col"]),
      [
        [grown, Status.Success],
        [new Uint8Array([7]), Status.Success],
      ],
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
    assertEquals(await names(dir), ["columns"]);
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
    const page = back.chunkBytes(0);
    if (page === undefined) throw new Error("page");
    assertEquals(await store.read("crds00000000.col"), [
      page.slice(),
      Status.Success,
    ]);
  } finally {
    await drop(dir);
  }
});

Deno.test("FilePileStorage stores tag chunks in one file", async () => {
  const [dir, store] = await fresh();
  try {
    const first = new Uint8Array([1, 2, 3, 4]);
    const second = new Uint8Array([5, 6]);
    assertEquals(
      await store.writeMany([
        ["tags00000000.tag", first],
        ["tags00000001.tag", second],
      ]),
      [undefined, Status.Success],
    );
    assertEquals(await names(dir), ["tags"]);
    assertEquals(await store.read("tags00000000.tag"), [
      first,
      Status.Success,
    ]);
    assertEquals(await store.read("tags00000001.tag"), [
      second,
      Status.Success,
    ]);
    assertEquals(await store.read("tags00000002.tag"), [
      undefined,
      Status.NotFound,
    ]);

    // A same-length rewrite keeps the file. The tail grows by the new bytes.
    const size = (await Deno.stat(`${dir}/tags`)).size;
    const replaced = new Uint8Array([9, 8, 7, 6]);
    assertEquals(
      await store.write("tags00000000.tag", replaced),
      [undefined, Status.Success],
    );
    assertEquals((await Deno.stat(`${dir}/tags`)).size, size);
    const grown = new Uint8Array([5, 6, 7]);
    assertEquals(
      await store.write("tags00000001.tag", grown),
      [undefined, Status.Success],
    );
    assertEquals((await Deno.stat(`${dir}/tags`)).size, size + 1);
    assertEquals(await store.read("tags00000000.tag"), [
      replaced,
      Status.Success,
    ]);
    assertEquals(await store.read("tags00000001.tag"), [
      grown,
      Status.Success,
    ]);

    // A chunk that outgrows its span is appended. The other chunk stays.
    const moved = new Uint8Array([1, 2, 3, 4, 5]);
    const before = (await Deno.stat(`${dir}/tags`)).size;
    assertEquals(
      await store.write("tags00000000.tag", moved),
      [undefined, Status.Success],
    );
    assertEquals(
      (await Deno.stat(`${dir}/tags`)).size,
      before + moved.length,
    );
    assertEquals(await store.read("tags00000000.tag"), [
      moved,
      Status.Success,
    ]);
    assertEquals(await store.read("tags00000001.tag"), [
      grown,
      Status.Success,
    ]);
    assertEquals(
      (await store.write("tags00000003.tag", new Uint8Array([1])))[1],
      Status.InvalidParam,
    );
    assertEquals(
      await store.readMany(["tags00000001.tag", "tags00000000.tag"]),
      [
        [grown, Status.Success],
        [moved, Status.Success],
      ],
    );
  } finally {
    await drop(dir);
  }
});

Deno.test("FilePileStorage stores body blocks in one file", async () => {
  const [dir, store] = await fresh();
  try {
    const first = new Uint8Array([1, 2, 3, 4]);
    const second = new Uint8Array([5, 6]);
    assertEquals(
      await store.writeMany([
        ["block00000000.blk", first],
        ["block00000001.blk", second],
      ]),
      [undefined, Status.Success],
    );
    assertEquals(await names(dir), ["blocks"]);
    assertEquals(await store.read("block00000000.blk"), [
      first,
      Status.Success,
    ]);
    assertEquals(await store.read("block00000001.blk"), [
      second,
      Status.Success,
    ]);
    assertEquals(await store.read("block00000002.blk"), [
      undefined,
      Status.NotFound,
    ]);

    // A same-length rewrite keeps the file. The tail grows by the new bytes.
    const size = (await Deno.stat(`${dir}/blocks`)).size;
    const replaced = new Uint8Array([9, 8, 7, 6]);
    assertEquals(
      await store.write("block00000000.blk", replaced),
      [undefined, Status.Success],
    );
    assertEquals((await Deno.stat(`${dir}/blocks`)).size, size);
    const grown = new Uint8Array([5, 6, 7]);
    assertEquals(
      await store.write("block00000001.blk", grown),
      [undefined, Status.Success],
    );
    assertEquals((await Deno.stat(`${dir}/blocks`)).size, size + 1);
    assertEquals(await store.read("block00000000.blk"), [
      replaced,
      Status.Success,
    ]);
    assertEquals(await store.read("block00000001.blk"), [
      grown,
      Status.Success,
    ]);

    // A block that outgrows its span is appended. The other block stays.
    const moved = new Uint8Array([1, 2, 3, 4, 5]);
    const before = (await Deno.stat(`${dir}/blocks`)).size;
    assertEquals(
      await store.write("block00000000.blk", moved),
      [undefined, Status.Success],
    );
    assertEquals(
      (await Deno.stat(`${dir}/blocks`)).size,
      before + moved.length,
    );
    assertEquals(await store.read("block00000000.blk"), [
      moved,
      Status.Success,
    ]);
    assertEquals(await store.read("block00000001.blk"), [
      grown,
      Status.Success,
    ]);
    assertEquals(
      (await store.write("block00000003.blk", new Uint8Array([1])))[1],
      Status.InvalidParam,
    );
    assertEquals(
      await store.readMany(["block00000001.blk", "block00000000.blk"]),
      [
        [grown, Status.Success],
        [moved, Status.Success],
      ],
    );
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
    assertEquals((await names(dir)).includes("gen"), false);
    assertEquals((await names(dir)).includes("blockmap-bodies.map"), false);
    assertEquals((await names(dir)).includes("eidorder.ord"), false);
    assertEquals((await names(dir)).includes("block00000000.blk"), false);
    assertEquals((await names(dir)).includes("blocks"), true);
    assertEquals((await names(dir)).includes("tags00000000.tag"), false);
    assertEquals((await names(dir)).includes("tags"), true);
    assertEquals(await store.read("gen"), [
      new Uint8Array([2, 0, 0, 0]),
      Status.Success,
    ]);
  } finally {
    await drop(dir);
  }
});
