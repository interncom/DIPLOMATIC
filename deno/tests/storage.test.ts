// Pile files round-trip through a filepath.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { Block } from "../../shared/blockpile/block.ts";
import { BlockMap } from "../../shared/blockpile/blockmap.ts";
import { BytesDict, eidChunkBytes } from "../../shared/blockpile/bytesdict.ts";
import { Column } from "../../shared/blockpile/column.ts";
import { tagMapEntMaxNum } from "../../shared/blockpile/consts.ts";
import { StrDict } from "../../shared/blockpile/strdict.ts";
import { TagMap } from "../../shared/blockpile/tagmap.ts";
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
  loadEids,
} from "../../shared/blockpile/storage/eid.ts";
import {
  loadColumn,
  saveColumn,
} from "../../shared/blockpile/storage/column.ts";
import {
  loadStrDict,
  saveStrDict,
} from "../../shared/blockpile/storage/strdict.ts";
import {
  loadTagMap,
  saveTagMap,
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
    eidOrderPath,
  ]);
  assertEquals(eidFiles(dict, -1)[1], Status.InvalidParam);
  assertEquals(eidFiles(dict, 3)[1], Status.InvalidParam);
  assertEquals(eidChunkPath(-1)[1], Status.OutOfBounds);
  assertEquals(eidChunkPath(tagMapEntMaxNum)[1], Status.OutOfBounds);

  const [files, fst] = eidFiles(dict, 0);
  assertEquals(fst, Status.Success);
  if (files === undefined) throw new Error("files");
  assertEquals(files.map((file) => file[0]), [
    "eids00000000.eid",
    "eids00000001.eid",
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
