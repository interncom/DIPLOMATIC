// Pile files round-trip through a filepath.

import {
  assertEquals,
  assertStrictEquals,
} from "https://deno.land/std@0.208.0/assert/mod.ts";
import { Block } from "../../shared/blockpile/block.ts";
import { BlockMap } from "../../shared/blockpile/blockmap.ts";
import { putU32 } from "../../shared/blockpile/bytes.ts";
import { BytesDict, eidChunkBytes } from "../../shared/blockpile/bytesdict.ts";
import { colChunkBytes, Column } from "../../shared/blockpile/column.ts";
import { tagMapEntMaxNum } from "../../shared/blockpile/consts.ts";
import { StrDict } from "../../shared/blockpile/strdict.ts";
import { tagChunkSlots, TagMap } from "../../shared/blockpile/tagmap.ts";
import {
  IPileStorage,
  loadBlock,
  readEach,
  saveBlock,
  writeEach,
} from "../../shared/blockpile/storage/block.ts";
import {
  loadBlockMap,
  saveBlockMap,
} from "../../shared/blockpile/storage/blockmap.ts";
import {
  loadBytesDict,
  saveBytesDict,
} from "../../shared/blockpile/storage/bytesdict.ts";
import {
  eidChunkPath,
  eidFiles,
  eidOrderPath,
  leafGroupPath,
  loadEids,
} from "../../shared/blockpile/storage/eid.ts";
import {
  colChunkPath,
  colFiles,
  loadCols,
  loadColumn,
  saveColumn,
} from "../../shared/blockpile/storage/column.ts";
import {
  loadStrDict,
  saveStrDict,
} from "../../shared/blockpile/storage/strdict.ts";
import {
  loadTagMap,
  loadTags,
  saveTagMap,
  tagChunkPath,
  tagFiles,
} from "../../shared/blockpile/storage/tagmap.ts";
import { Status } from "../../shared/consts.ts";
import { err, ok, ValStat } from "../../shared/valstat.ts";

// MemPileStorage keeps bytes in a map, copying each write.
class MemPileStorage implements IPileStorage {
  files = new Map<string, Uint8Array>();

  // write copies bytes at path so a later edit does not change the file.
  async write(path: string, bytes: Uint8Array): Promise<ValStat<void>> {
    this.files.set(path, bytes.slice());
    return ok(undefined);
  }

  // read returns the bytes at path, or NotFound when path was never written.
  async read(path: string): Promise<ValStat<Uint8Array>> {
    const bytes = this.files.get(path);
    if (bytes === undefined) return err(Status.NotFound);
    return ok(bytes);
  }

  // writeMany stores every file through write.
  writeMany(files: readonly [string, Uint8Array][]): Promise<ValStat<void>> {
    return writeEach(this, files);
  }

  // readMany reads every path through read.
  readMany(paths: readonly string[]): Promise<ValStat<Uint8Array>[]> {
    return readEach(this, paths);
  }
}

Deno.test("saveBlock and loadBlock round-trip a block file", async () => {
  const store = new MemPileStorage();
  const raw = new Uint8Array([1, 2, 3]);
  const head = new Block();
  head.append(raw);
  head.append();
  const tail = new Block();
  tail.append(new Uint8Array([9]));

  assertEquals(await saveBlock(store, 0, head), [undefined, Status.Success]);
  assertEquals(await saveBlock(store, 1, tail), [undefined, Status.Success]);
  assertEquals([...store.files.keys()].sort(), [
    "block00000000.blk",
    "block00000001.blk",
  ]);

  // The file keeps the bytes from save time.
  raw[0] = 9;
  assertEquals(head.get(0)?.[0], 9);

  const [one, oneSt] = await loadBlock(store, "block00000001.blk");
  assertEquals(oneSt, Status.Success);
  if (one === undefined) throw new Error("block");
  assertEquals(one[0], 1);
  assertEquals(one[1].num, 1);
  assertEquals(one[1].get(0), new Uint8Array([9]));

  const [zero, zeroSt] = await loadBlock(store, "block00000000.blk");
  assertEquals(zeroSt, Status.Success);
  if (zero === undefined) throw new Error("block");
  assertEquals(zero[0], 0);
  assertEquals(zero[1] === head, false);
  assertEquals(zero[1].num, 2);
  assertEquals(zero[1].get(0), new Uint8Array([1, 2, 3]));
  assertEquals(zero[1].len(1), 0);
  assertEquals(zero[1].get(1), undefined);
});

Deno.test("saveBlock and loadBlock reject a bad index or file", async () => {
  const store = new MemPileStorage();
  const original = new Block();
  assertEquals(
    await saveBlock(store, -1, original),
    [undefined, Status.OutOfBounds],
  );
  assertEquals(
    await saveBlock(store, 0.5, original),
    [undefined, Status.OutOfBounds],
  );
  assertEquals(
    await saveBlock(store, tagMapEntMaxNum, original),
    [undefined, Status.OutOfBounds],
  );
  assertEquals(
    await saveBlock(store, 0, original),
    [undefined, Status.Success],
  );

  const [empty, emptySt] = await loadBlock(store, "block00000000.blk");
  assertEquals(emptySt, Status.Success);
  if (empty === undefined) throw new Error("block");
  assertEquals(empty[0], 0);
  assertEquals(empty[1] === original, false);
  assertEquals(empty[1].num, 0);

  assertEquals(
    await loadBlock(store, "block1.blk"),
    [undefined, Status.InvalidParam],
  );
  assertEquals(
    await loadBlock(store, "block00000002.blk"),
    [undefined, Status.NotFound],
  );
  store.files.set("block00000003.blk", new Uint8Array([0, 1]));
  assertEquals(
    await loadBlock(store, "block00000003.blk"),
    [undefined, Status.ExtraBodyContent],
  );
});

Deno.test("saveColumn and loadColumn round-trip a column file", async () => {
  const store = new MemPileStorage();
  const pids = new Column(4, 0xffffffff);
  assertEquals(pids.setNum(1, 5), [1, Status.Success]);
  const crds = new Column(8);
  assertEquals(crds.setNum(0, 1_000), [0, Status.Success]);

  assertEquals(
    await saveColumn(store, "pids", pids),
    [undefined, Status.Success],
  );
  assertEquals(
    await saveColumn(store, "crds", crds),
    [undefined, Status.Success],
  );
  assertEquals([...store.files.keys()].sort(), [
    "column-crds.col",
    "column-pids.col",
  ]);
  assertEquals(store.files.get("column-pids.col")?.byteLength, 8);

  // The file keeps the slots from save time.
  assertEquals(pids.setNum(1, 9), [1, Status.Success]);
  assertEquals(pids.getNum(1), 9);

  const [loadedCrds, crdsSt] = await loadColumn(store, "crds", 8);
  assertEquals(crdsSt, Status.Success);
  if (loadedCrds === undefined) throw new Error("column");
  assertEquals(loadedCrds.width, 8);
  assertEquals(loadedCrds.num, 1);
  assertEquals(loadedCrds.getNum(0), 1_000);

  const [loadedPids, pidsSt] = await loadColumn(
    store,
    "pids",
    4,
    0xffffffff,
  );
  assertEquals(pidsSt, Status.Success);
  if (loadedPids === undefined) throw new Error("column");
  assertEquals(loadedPids === pids, false);
  assertEquals(loadedPids.blank, 0xffffffff);
  assertEquals(loadedPids.num, 2);
  assertEquals(loadedPids.getNum(0), 0xffffffff);
  assertEquals(loadedPids.getNum(1), 5);
});

Deno.test("saveColumn and loadColumn reject a bad name or file", async () => {
  const store = new MemPileStorage();
  const original = new Column(4);
  assertEquals(
    await saveColumn(store, "", original),
    [undefined, Status.InvalidParam],
  );
  assertEquals(
    await saveColumn(store, "Pids", original),
    [undefined, Status.InvalidParam],
  );
  assertEquals(
    await saveColumn(store, "pi/ds", original),
    [undefined, Status.InvalidParam],
  );
  assertEquals(
    await saveColumn(store, "p".repeat(33), original),
    [undefined, Status.InvalidParam],
  );
  assertEquals(
    await saveColumn(store, "pids", original),
    [undefined, Status.Success],
  );

  const [empty, emptySt] = await loadColumn(store, "pids", 4);
  assertEquals(emptySt, Status.Success);
  if (empty === undefined) throw new Error("column");
  assertEquals(empty === original, false);
  assertEquals(empty.num, 0);

  assertEquals(
    await loadColumn(store, "typs", 4),
    [undefined, Status.NotFound],
  );
  assertEquals(
    await loadColumn(store, "pids", 0),
    [undefined, Status.InvalidParam],
  );
  store.files.set("column-upds.col", new Uint8Array([0, 1]));
  assertEquals(
    await loadColumn(store, "upds", 4),
    [undefined, Status.InvalidMessage],
  );
});

Deno.test("column chunks round-trip and a later save rewrites one chunk", async () => {
  const empty = new Column(8);
  const [emptyFiles, emptySt] = colFiles("crds", empty, undefined);
  assertEquals(emptySt, Status.Success);
  if (emptyFiles === undefined) throw new Error("empty");
  assertEquals(emptyFiles.map((file) => file[0]), ["crds.cnt"]);
  assertEquals(emptyFiles[0]?.[1], new Uint8Array(4));

  const col = new Column(8);
  const per = colChunkBytes / 8;
  assertEquals(col.cover(per + 1), Status.Success);
  assertEquals(col.setNum(0, 7), [0, Status.Success]);
  assertEquals(col.setNum(per, 9), [per, Status.Success]);
  const [tail, tailSt] = colFiles("crds", col, [1]);
  assertEquals(tailSt, Status.Success);
  if (tail === undefined) throw new Error("tail");
  assertEquals(tail.map((file) => file[0]), [
    "crds00000001.col",
    "crds.cnt",
  ]);
  const copied = tail[0]?.[1];
  if (copied === undefined) throw new Error("copy");
  assertEquals(col.setNum(per, 99), [per, Status.Success]);
  assertEquals(copied[0], 9);
  assertEquals(colFiles("CRDS", col, undefined)[1], Status.InvalidParam);
  assertEquals(colFiles("crds", col, [2])[1], Status.InvalidParam);
  assertEquals(colFiles("crds", col, [-1])[1], Status.InvalidParam);
  assertEquals(colChunkPath("crds", -1)[1], Status.OutOfBounds);
  const [dup, dupSt] = colFiles("crds", col, [1, 1]);
  assertEquals(dupSt, Status.Success);
  assertEquals(dup?.map((file) => file[0]), ["crds00000001.col", "crds.cnt"]);
  const [only, onlySt] = colFiles("crds", col, []);
  assertEquals(onlySt, Status.Success);
  assertEquals(only?.map((file) => file[0]), ["crds.cnt"]);

  const [files, fst] = colFiles("crds", col, undefined);
  assertEquals(fst, Status.Success);
  if (files === undefined) throw new Error("files");
  assertEquals(files.map((file) => file[0]), [
    "crds00000000.col",
    "crds00000001.col",
    "crds.cnt",
  ]);
  const store = new MemPileStorage();
  assertEquals(await store.writeMany(files), [undefined, Status.Success]);
  const count = store.files.get("crds.cnt");
  if (count === undefined) throw new Error("count");
  const spec = { name: "crds", width: 8, blank: 0, count };
  const [loaded, st] = await loadCols(store, [spec]);
  assertEquals(st, Status.Success);
  if (loaded === undefined) throw new Error("cols");
  const back = loaded[0];
  if (back === undefined) throw new Error("col");
  assertEquals(back.num, per + 1);
  assertEquals(back.chunkCount, 2);
  assertEquals(back.getNum(0), 7);
  assertEquals(back.getNum(per), 99);

  // A trailing byte is not part of the chunk. A missing chunk is NotFound.
  const chunk = store.files.get("crds00000000.col");
  if (chunk === undefined) throw new Error("chunk");
  const extra = new Uint8Array(chunk.byteLength + 1);
  extra.set(chunk);
  store.files.set("crds00000000.col", extra);
  assertEquals((await loadCols(store, [spec]))[1], Status.InvalidMessage);
  store.files.set("crds00000000.col", chunk);
  store.files.delete("crds00000001.col");
  assertEquals((await loadCols(store, [spec]))[1], Status.NotFound);
  const short = { ...spec, count: new Uint8Array(3) };
  assertEquals((await loadCols(store, [short]))[1], Status.InvalidMessage);
  const zero = { ...spec, width: 0, count: new Uint8Array(4) };
  assertEquals((await loadCols(store, [zero]))[1], Status.InvalidParam);
  const over = new Uint8Array(4);
  putU32(over, 0, tagMapEntMaxNum + 1);
  assertEquals(
    (await loadCols(store, [{ ...spec, count: over }]))[1],
    Status.VarLimitExceeded,
  );
});

Deno.test("saveStrDict and loadStrDict round-trip a string dict", async () => {
  const store = new MemPileStorage();
  const typ = new StrDict();
  assertEquals(typ.add("note"), [0, Status.Success]);
  assertEquals(typ.add(""), [1, Status.Success]);
  assertEquals(typ.add("ü"), [2, Status.Success]);
  const tag = new StrDict();
  assertEquals(tag.add("a"), [0, Status.Success]);

  assertEquals(await saveStrDict(store, "typ", typ), [
    undefined,
    Status.Success,
  ]);
  assertEquals(await saveStrDict(store, "tag", tag), [
    undefined,
    Status.Success,
  ]);
  assertEquals([...store.files.keys()].sort(), [
    "strdict-tag.str",
    "strdict-typ.str",
  ]);

  // The file keeps the strings from save time.
  assertEquals(typ.add("task"), [3, Status.Success]);

  const [loadedTyp, typSt] = await loadStrDict(store, "typ");
  assertEquals(typSt, Status.Success);
  if (loadedTyp === undefined) throw new Error("dict");
  assertEquals([...loadedTyp], ["note", "", "ü"]);
  assertEquals(loadedTyp.idx("task"), undefined);

  const [loadedTag, tagSt] = await loadStrDict(store, "tag");
  assertEquals(tagSt, Status.Success);
  if (loadedTag === undefined) throw new Error("dict");
  assertEquals(loadedTag.get(0), "a");
  assertEquals(loadedTag === tag, false);
});

Deno.test("saveBytesDict and loadBytesDict round-trip a byte dict", async () => {
  const store = new MemPileStorage();
  const eids = new BytesDict();
  const head = new Uint8Array([1, 2]);
  assertEquals(eids.add(head), [0, Status.Success]);
  assertEquals(eids.add(new Uint8Array(0)), [1, Status.Success]);
  assertEquals(
    await saveBytesDict(store, "eids", eids),
    [undefined, Status.Success],
  );
  assertEquals([...store.files.keys()], ["bytesdict-eids.byt"]);

  // The file keeps the entries from save time.
  head[0] = 9;
  assertEquals(eids.add(new Uint8Array([9])), [2, Status.Success]);

  const [loaded, st] = await loadBytesDict(store, "eids");
  assertEquals(st, Status.Success);
  if (loaded === undefined) throw new Error("dict");
  assertEquals(loaded === eids, false);
  assertEquals(loaded.num, 2);
  assertEquals(loaded.get(0), new Uint8Array([1, 2]));
  assertEquals(loaded.len(1), 0);
  assertEquals(loaded.idx(new Uint8Array([9])), undefined);
});

Deno.test("saveBlockMap and loadBlockMap round-trip a block map", async () => {
  const store = new MemPileStorage();
  const map = new BlockMap();
  assertEquals(map.load([6, 4]), [0, Status.Success]);
  assertEquals(map.place(2, 1, 0), [2, Status.Success]);
  assertEquals(map.load([9]), [2, Status.Success]);
  assertEquals(
    await saveBlockMap(store, "bodies", map),
    [undefined, Status.Success],
  );
  assertEquals([...store.files.keys()], ["blockmap-bodies.map"]);

  // The file keeps the counts from save time.
  assertEquals(map.place(4, 2, 1), [4, Status.Success]);

  const [loaded, st] = await loadBlockMap(store, "bodies");
  assertEquals(st, Status.Success);
  if (loaded === undefined) throw new Error("map");
  assertEquals(loaded === map, false);
  assertEquals(loaded.get(0), [0, 0]);
  assertEquals(loaded.get(1), [0, 1]);
  assertEquals(loaded.get(2), [1, 0]);
  assertEquals(loaded.get(3), [2, 0]);
  assertEquals(loaded.get(4), undefined);
  assertEquals(loaded.load([8]), [3, Status.Success]);
  assertEquals(loaded.get(4), [3, 0]);
});

Deno.test("saveTagMap and loadTagMap round-trip a tag map", async () => {
  const store = new MemPileStorage();
  const tags = new TagMap();
  assertEquals(tags.setTags(0, [1, 3]), [0, Status.Success]);
  assertEquals(tags.setTags(2, [1]), [2, Status.Success]);
  assertEquals(
    await saveTagMap(store, "tags", tags),
    [undefined, Status.Success],
  );
  assertEquals([...store.files.keys()], ["tagmap-tags.tag"]);

  // The file keeps the codes from save time.
  assertEquals(tags.setTags(0, [9]), [0, Status.Success]);

  const [loaded, st] = await loadTagMap(store, "tags");
  assertEquals(st, Status.Success);
  if (loaded === undefined) throw new Error("map");
  assertEquals(loaded === tags, false);
  assertEquals(loaded.num, 3);
  assertEquals(loaded.getTags(0), [1, 3]);
  assertEquals(loaded.getTags(1), undefined);
  assertEquals(loaded.count(1), 0);
  assertEquals(loaded.getTags(2), [1]);
  assertEquals(Array.from(loaded.getEnts(1) ?? []), [0, 2]);
  assertEquals(Array.from(loaded.getEnts(3) ?? []), [0]);
});

Deno.test("tag chunks round-trip and a later save rewrites one chunk", async () => {
  const empty = new TagMap();
  const [emptyFiles, emptySt] = tagFiles("tags", empty, undefined);
  assertEquals(emptySt, Status.Success);
  if (emptyFiles === undefined) throw new Error("empty");
  assertEquals(emptyFiles.map((file) => file[0]), ["tags.cnt"]);
  assertEquals(emptyFiles[0]?.[1], new Uint8Array(4));

  const map = new TagMap();
  const per = tagChunkSlots();
  assertEquals(map.setTags(per, [2]), [per, Status.Success]);
  assertEquals(map.setTags(0, [7]), [0, Status.Success]);
  const [tail, tailSt] = tagFiles("tags", map, [1]);
  assertEquals(tailSt, Status.Success);
  if (tail === undefined) throw new Error("tail");
  assertEquals(tail.map((file) => file[0]), [
    "tags00000001.tag",
    "tags.cnt",
  ]);
  const copied = tail[0]?.[1];
  if (copied === undefined) throw new Error("copy");
  assertEquals(map.setTags(per, [99]), [per, Status.Success]);
  assertEquals(copied[2], 2);
  assertEquals(tagFiles("TAGS", map, undefined)[1], Status.InvalidParam);
  assertEquals(tagFiles("tags", map, [2])[1], Status.InvalidParam);
  assertEquals(tagFiles("tags", map, [-1])[1], Status.InvalidParam);
  assertEquals(tagChunkPath("tags", -1)[1], Status.OutOfBounds);
  const [dup, dupSt] = tagFiles("tags", map, [1, 1]);
  assertEquals(dupSt, Status.Success);
  assertEquals(dup?.map((file) => file[0]), ["tags00000001.tag", "tags.cnt"]);
  const [only, onlySt] = tagFiles("tags", map, []);
  assertEquals(onlySt, Status.Success);
  assertEquals(only?.map((file) => file[0]), ["tags.cnt"]);

  const [files, fst] = tagFiles("tags", map, undefined);
  assertEquals(fst, Status.Success);
  if (files === undefined) throw new Error("files");
  assertEquals(files.map((file) => file[0]), [
    "tags00000000.tag",
    "tags00000001.tag",
    "tags.cnt",
  ]);
  const store = new MemPileStorage();
  assertEquals(await store.writeMany(files), [undefined, Status.Success]);
  const count = store.files.get("tags.cnt");
  if (count === undefined) throw new Error("count");
  const [loaded, st] = await loadTags(store, "tags", count);
  assertEquals(st, Status.Success);
  if (loaded === undefined) throw new Error("map");
  assertEquals(loaded.num, per + 1);
  assertEquals(loaded.chunkCount, 2);
  assertEquals(loaded.getTags(0), [7]);
  assertEquals(loaded.getTags(per), [99]);

  // A trailing byte is not part of the chunk. A missing chunk is NotFound.
  const chunk = store.files.get("tags00000000.tag");
  if (chunk === undefined) throw new Error("chunk");
  const extra = new Uint8Array(chunk.byteLength + 1);
  extra.set(chunk);
  store.files.set("tags00000000.tag", extra);
  assertEquals(
    (await loadTags(store, "tags", count))[1],
    Status.ExtraBodyContent,
  );
  store.files.set("tags00000000.tag", chunk);
  store.files.delete("tags00000001.tag");
  assertEquals((await loadTags(store, "tags", count))[1], Status.NotFound);
  assertEquals(
    (await loadTags(store, "tags", new Uint8Array(3)))[1],
    Status.InvalidMessage,
  );
  const over = new Uint8Array(4);
  putU32(over, 0, tagMapEntMaxNum + 1);
  assertEquals(
    (await loadTags(store, "tags", over))[1],
    Status.VarLimitExceeded,
  );
});

Deno.test("named pile files reject a bad name or file", async () => {
  const store = new MemPileStorage();
  assertEquals(
    await saveStrDict(store, "", new StrDict()),
    [undefined, Status.InvalidParam],
  );
  assertEquals(
    await loadBytesDict(store, "Eids"),
    [undefined, Status.InvalidParam],
  );
  assertEquals(
    await loadBlockMap(store, "bodies"),
    [undefined, Status.NotFound],
  );
  assertEquals(
    await saveStrDict(store, "typ", new StrDict()),
    [undefined, Status.Success],
  );
  const saved = store.files.get("strdict-typ.str");
  if (saved === undefined) throw new Error("file");
  const extra = new Uint8Array(saved.byteLength + 1);
  extra.set(saved);
  store.files.set("strdict-typ.str", extra);
  assertEquals(
    await loadStrDict(store, "typ"),
    [undefined, Status.ExtraBodyContent],
  );

  store.files.set("bytesdict-eids.byt", new Uint8Array([0x01]));
  assertEquals(
    await loadBytesDict(store, "eids"),
    [undefined, Status.InvalidMessage],
  );
  store.files.set("blockmap-bodies.map", new Uint8Array([1]));
  assertEquals(
    await loadBlockMap(store, "bodies"),
    [undefined, Status.InvalidMessage],
  );
  store.files.set("tagmap-tags.tag", new Uint8Array([0x01]));
  assertEquals(
    await loadTagMap(store, "tags"),
    [undefined, Status.InvalidMessage],
  );
});

Deno.test("eid chunks round-trip and a later save rewrites the tail", async () => {
  const empty = new BytesDict();
  const [emptyFiles, emptySt] = eidFiles(empty, 0);
  assertEquals(emptySt, Status.Success);
  if (emptyFiles === undefined) throw new Error("empty");
  assertEquals(emptyFiles.map((file) => file[0]), [eidOrderPath]);

  const dict = new BytesDict();
  const key = new Uint8Array(16);
  const n = eidChunkBytes / 16 + 1;
  for (let i = 0; i < n; i++) {
    key[0] = i & 0xff;
    key[1] = (i >>> 8) & 0xff;
    key[2] = (i >>> 16) & 0xff;
    assertEquals(dict.add(key)[1], Status.Success);
  }
  const [tail, tailSt] = eidFiles(dict, 1);
  assertEquals(tailSt, Status.Success);
  if (tail === undefined) throw new Error("tail");
  assertEquals(tail.map((file) => file[0]), [
    "eids00000001.eid",
    "leaf00000000.ord",
    eidOrderPath,
  ]);
  assertEquals(eidFiles(dict, -1)[1], Status.InvalidParam);
  assertEquals(eidFiles(dict, 3)[1], Status.InvalidParam);
  assertEquals(eidChunkPath(-1)[1], Status.OutOfBounds);
  assertEquals(eidChunkPath(tagMapEntMaxNum)[1], Status.OutOfBounds);
  assertEquals(leafGroupPath(-1)[1], Status.OutOfBounds);
  assertEquals(leafGroupPath(tagMapEntMaxNum)[1], Status.OutOfBounds);

  const [files, fst] = eidFiles(dict, 0);
  assertEquals(fst, Status.Success);
  if (files === undefined) throw new Error("files");
  assertEquals(files.map((file) => file[0]), [
    "eids00000000.eid",
    "eids00000001.eid",
    "leaf00000000.ord",
    eidOrderPath,
  ]);
  const store = new MemPileStorage();
  assertEquals(await store.writeMany(files), [undefined, Status.Success]);
  const order = store.files.get(eidOrderPath);
  if (order === undefined) throw new Error("order");
  const [loaded, st] = await loadEids(store, order);
  assertEquals(st, Status.Success);
  if (loaded === undefined) throw new Error("dict");
  const last = new Uint8Array(16);
  last[0] = (n - 1) & 0xff;
  last[1] = ((n - 1) >>> 8) & 0xff;
  last[2] = ((n - 1) >>> 16) & 0xff;
  assertEquals(loaded.num, n);
  assertEquals(loaded.chunkCount, 2);
  assertEquals(loaded.chunkBytes(0)?.byteLength, eidChunkBytes);
  assertEquals(loaded.chunkBytes(1)?.byteLength, 16);
  assertEquals(loaded.get(n - 1), last);
  assertEquals(loaded.idx(last), n - 1);

  // A trailing byte is not part of the chunk. A missing chunk is NotFound.
  const chunk = store.files.get("eids00000000.eid");
  if (chunk === undefined) throw new Error("chunk");
  const extra = new Uint8Array(chunk.byteLength + 1);
  extra.set(chunk);
  store.files.set("eids00000000.eid", extra);
  assertEquals((await loadEids(store, order))[1], Status.ExtraBodyContent);
  store.files.set("eids00000000.eid", chunk);
  store.files.delete("eids00000001.eid");
  assertEquals((await loadEids(store, order))[1], Status.NotFound);
  assertEquals(
    (await loadEids(store, new Uint8Array(4)))[1],
    Status.InvalidMessage,
  );
});

Deno.test("eid chunks rebuild a key order that was not stored", async () => {
  const dict = new BytesDict();
  const keys: Uint8Array[] = [];
  for (let i = 0; i < 3; i++) {
    const key = new Uint8Array(16);
    key[0] = 3 - i;
    keys.push(key);
    assertEquals(dict.add(key)[1], Status.Success);
  }
  const [files, fst] = eidFiles(dict, 0, false);
  assertEquals(fst, Status.Success);
  if (files === undefined) throw new Error("files");
  const store = new MemPileStorage();
  assertEquals(await store.writeMany(files), [undefined, Status.Success]);
  const order = store.files.get(eidOrderPath);
  if (order === undefined) throw new Error("order");
  assertEquals(order.byteLength, (2 + dict.chunkCount) * 4);

  const [loaded, st] = await loadEids(store, order, false);
  assertEquals(st, Status.Success);
  if (loaded === undefined) throw new Error("dict");
  const head = keys[0];
  const tail = keys[2];
  if (head === undefined || tail === undefined) throw new Error("key");
  assertEquals(loaded.idx(head), 0);
  assertEquals(loaded.idx(tail), 2);
  assertEquals(loaded.get(2), tail);
  assertEquals((await loadEids(store, order))[1], Status.InvalidMessage);

  // A file that still holds the key order is not a rebuild file.
  const [full, fullSt] = eidFiles(dict, 0);
  assertEquals(fullSt, Status.Success);
  if (full === undefined) throw new Error("full");
  const kept = new MemPileStorage();
  assertEquals(await kept.writeMany(full), [undefined, Status.Success]);
  const stored = kept.files.get(eidOrderPath);
  if (stored === undefined) throw new Error("stored");
  assertEquals((await loadEids(kept, stored, false))[1], Status.InvalidMessage);
});

Deno.test("eid leaf groups rewrite one group and both halves of a split", async () => {
  const dict = new BytesDict();
  const key = new Uint8Array(8);
  let n = 0;

  // add appends the next counter. Those bytes sort in insert order.
  const add = () => {
    if (n > 20_000) throw new Error("leaves");
    key[0] = (n >>> 24) & 0xff;
    key[1] = (n >>> 16) & 0xff;
    key[2] = (n >>> 8) & 0xff;
    key[3] = n & 0xff;
    assertEquals(dict.add(key)[1], Status.Success);
    n++;
  };

  // The split that mints the fifth leaf touches the old tail and the new half.
  while (dict.orderLeafCount < 4) add();
  dict.takeOrderDirty();
  while (dict.orderLeafCount < 5) add();
  const splitIds = dict.takeOrderDirty();
  const [splitFiles, splitSt] = eidFiles(
    dict,
    dict.chunkCount,
    true,
    splitIds,
  );
  assertEquals(splitSt, Status.Success);
  if (splitFiles === undefined) throw new Error("split");
  assertEquals(splitFiles.map((file) => file[0]), [
    "leaf00000000.ord",
    "leaf00000001.ord",
    eidOrderPath,
  ]);

  // A later append lands in the tail group and leaves the earlier groups.
  while (dict.orderLeafCount < 9) add();
  dict.takeOrderDirty();
  const [all, allSt] = eidFiles(dict, 0);
  assertEquals(allSt, Status.Success);
  if (all === undefined) throw new Error("all");
  const store = new MemPileStorage();
  assertEquals(await store.writeMany(all), [undefined, Status.Success]);
  const g0 = store.files.get("leaf00000000.ord");
  const g1 = store.files.get("leaf00000001.ord");
  const order = store.files.get(eidOrderPath);
  if (g0 === undefined || g1 === undefined || order === undefined) {
    throw new Error("groups");
  }
  assertEquals(
    order.byteLength,
    (3 + dict.chunkCount + dict.orderLeafCount) * 4,
  );

  const at = n;
  add();
  const last = new Uint8Array(8);
  last[0] = ((n - 1) >>> 24) & 0xff;
  last[1] = ((n - 1) >>> 16) & 0xff;
  last[2] = ((n - 1) >>> 8) & 0xff;
  last[3] = (n - 1) & 0xff;
  const from = dict.chunkOf(at);
  if (from === undefined) throw new Error("chunk");
  const ids = dict.takeOrderDirty();
  const [part, pst] = eidFiles(dict, from, true, ids);
  assertEquals(pst, Status.Success);
  if (part === undefined) throw new Error("part");
  const names = part.map((file) => file[0]);
  assertEquals(names.includes("leaf00000000.ord"), false);
  assertEquals(names.includes("leaf00000001.ord"), false);
  assertEquals(names.includes("leaf00000002.ord"), true);
  assertEquals(names[names.length - 1], eidOrderPath);
  assertEquals(await store.writeMany(part), [undefined, Status.Success]);
  assertStrictEquals(store.files.get("leaf00000000.ord"), g0);
  assertStrictEquals(store.files.get("leaf00000001.ord"), g1);

  const saved = store.files.get(eidOrderPath);
  if (saved === undefined) throw new Error("order");
  const [loaded, st] = await loadEids(store, saved);
  assertEquals(st, Status.Success);
  if (loaded === undefined) throw new Error("dict");
  assertEquals(loaded.idx(new Uint8Array(8)), 0);
  assertEquals(loaded.idx(last), at);
  assertEquals(loaded.num, n);

  // A bad index is InvalidMessage. A missing group is NotFound.
  const leaf = store.files.get("leaf00000002.ord");
  if (leaf === undefined) throw new Error("leaf");
  const extra = new Uint8Array(leaf.byteLength + 4);
  extra.set(leaf);
  store.files.set("leaf00000002.ord", extra);
  assertEquals((await loadEids(store, saved))[1], Status.ExtraBodyContent);
  const bad = leaf.slice();
  putU32(bad, bad.byteLength - 4, 0xffffffff);
  store.files.set("leaf00000002.ord", bad);
  assertEquals((await loadEids(store, saved))[1], Status.InvalidMessage);
  store.files.delete("leaf00000002.ord");
  assertEquals((await loadEids(store, saved))[1], Status.NotFound);
  assertEquals(
    eidFiles(dict, 0, true, [dict.orderLeafNext])[1],
    Status.InvalidParam,
  );
});
