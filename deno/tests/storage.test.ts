// Block and column files round-trip through a filepath.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { Block } from "../../shared/blockpile/block.ts";
import { Column } from "../../shared/blockpile/column.ts";
import { tagMapEntMaxNum } from "../../shared/blockpile/consts.ts";
import {
  IPileStorage,
  loadBlock,
  saveBlock,
} from "../../shared/blockpile/storage/block.ts";
import {
  loadColumn,
  saveColumn,
} from "../../shared/blockpile/storage/column.ts";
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
