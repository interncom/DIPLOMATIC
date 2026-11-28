// Block stores byte entries, and its codec stores a length directory then the bytes.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import {
  Block,
  blockEntryMaxNum,
  blockSoftMaxLen,
} from "../../shared/blockpile/block.ts";
import { Decoder, encodeStruct } from "../../shared/codec.ts";
import { blockCodec } from "../../shared/codecs/block.ts";
import { Status } from "../../shared/consts.ts";
import { ValStat } from "../../shared/valstat.ts";

// must returns the success value.
// must throws when that value is missing.
function must<T>(pair: ValStat<T>): T {
  const [val, st] = pair;
  assertEquals(st, Status.Success);
  if (val === undefined) throw new Error("empty success");
  return val;
}

Deno.test("Block append and modify keep a tombstone at its index", () => {
  const block = new Block(10);
  const ab = new Uint8Array([0x0a, 0x0b]);
  const cd = new Uint8Array([0x0c, 0x0d]);
  assertEquals(must(block.append(ab)), 0);
  assertEquals(must(block.append(cd)), 1);
  assertEquals(must(block.append(new Uint8Array(0))), 2);
  assertEquals(block.num, 3);
  assertEquals(block.full(), false);
  assertEquals(block.get(0), ab);
  assertEquals(block.len(2), 0);
  assertEquals(block.get(2), undefined);
  assertEquals(block.get(3), undefined);
  assertEquals(block.get(-1), undefined);
  assertEquals(block.get(0.5), undefined);

  // A later write to the input shows through.
  ab[0] = 0xff;
  assertEquals(block.get(0), new Uint8Array([0xff, 0x0b]));

  assertEquals(must(block.modify(1, new Uint8Array(0))), 1);
  assertEquals(block.len(1), 0);
  assertEquals(block.get(1), undefined);
  assertEquals(block.len(2), 0);
  assertEquals(block.modify(3, cd), [undefined, Status.OutOfBounds]);
  assertEquals(block.modify(-1, cd), [undefined, Status.OutOfBounds]);
  assertEquals(block.modify(0.5, cd), [undefined, Status.OutOfBounds]);

  assertEquals(must(block.append(new Uint8Array(8))), 3);
  assertEquals(block.full(), true);
  assertEquals(must(block.append(new Uint8Array(1))), 4);
  assertEquals(block.full(), true);
  assertEquals(must(block.modify(3, new Uint8Array(0))), 3);
  assertEquals(block.full(), false);
  assertEquals(block.get(4)?.byteLength, 1);

  // A modify may pass soft and keeps its index.
  assertEquals(must(block.modify(0, new Uint8Array(11))), 0);
  assertEquals(block.full(), true);
  assertEquals(block.num, 5);
  assertEquals(block.get(0)?.byteLength, 11);
  assertEquals(block.get(4)?.byteLength, 1);

  assertEquals(new Block().soft, blockSoftMaxLen);
  assertEquals(new Block().maxEntries, blockEntryMaxNum);

  const short = new Block(10, 2);
  assertEquals(must(short.append(new Uint8Array(0))), 0);
  assertEquals(must(short.append(new Uint8Array(0))), 1);
  assertEquals(short.append(new Uint8Array(0)), [
    undefined,
    Status.VarLimitExceeded,
  ]);
});

Deno.test("Block open views each entry at the running offset", () => {
  const raw = new Uint8Array([0x0a, 0x0b, 0x0c]);
  const block = must(Block.open([2, 0, 1], raw, 10));
  assertEquals(block.num, 3);
  assertEquals(block.get(0), new Uint8Array([0x0a, 0x0b]));
  assertEquals(block.len(1), 0);
  assertEquals(block.get(1), undefined);
  assertEquals(block.get(2), new Uint8Array([0x0c]));
  assertEquals([...block], [
    new Uint8Array([0x0a, 0x0b]),
    undefined,
    new Uint8Array([0x0c]),
  ]);
  assertEquals(block.full(), false);

  const view = block.get(0);
  if (view === undefined) throw new Error("missing");
  assertEquals(view.buffer === raw.buffer, true);
  view[0] = 0xff;
  assertEquals(raw[0], 0xff);

  const over = must(Block.open([11], new Uint8Array(11), 10));
  assertEquals(over.full(), true);

  const [short, sst] = Block.open([2], new Uint8Array(1));
  assertEquals(sst, Status.InvalidMessage);
  assertEquals(short, undefined);
  const [extra, est] = Block.open([1], new Uint8Array(2));
  assertEquals(est, Status.InvalidMessage);
  assertEquals(extra, undefined);
  const [neg, nst] = Block.open([-1], new Uint8Array(0));
  assertEquals(nst, Status.InvalidMessage);
  assertEquals(neg, undefined);

  const many = new Array<number>(blockEntryMaxNum + 1).fill(0);
  const [cap, cst] = Block.open(many, new Uint8Array(0));
  assertEquals(cst, Status.VarLimitExceeded);
  assertEquals(cap, undefined);
  const [small, smallSt] = Block.open([0, 0, 0], new Uint8Array(0), 10, 2);
  assertEquals(smallSt, Status.VarLimitExceeded);
  assertEquals(small, undefined);

  const full = must(
    Block.open(new Array<number>(blockEntryMaxNum).fill(0), new Uint8Array(0)),
  );
  assertEquals(full.append(new Uint8Array(0)), [
    undefined,
    Status.VarLimitExceeded,
  ]);
});

Deno.test("blockCodec is a length directory then the entry bytes", () => {
  const block = new Block(10);
  block.append(new Uint8Array([0x0a, 0x0b]));
  block.append(new Uint8Array(0));
  block.append(new Uint8Array([0x0c]));
  const codec = blockCodec(10);
  const bytes = must(encodeStruct(codec, block));
  assertEquals(
    bytes,
    new Uint8Array([0x03, 0x02, 0x00, 0x01, 0x0a, 0x0b, 0x0c]),
  );

  const out = must(new Decoder(bytes).readStruct(codec));
  assertEquals(out.num, 3);
  assertEquals(out.soft, 10);
  assertEquals(out.get(0), new Uint8Array([0x0a, 0x0b]));
  assertEquals(out.len(1), 0);
  assertEquals(out.get(1), undefined);
  assertEquals(out.get(2), new Uint8Array([0x0c]));
  assertEquals(out.full(), false);
  const view = out.get(0);
  if (view === undefined) throw new Error("missing");
  assertEquals(view.buffer === bytes.buffer, true);

  const empty = must(encodeStruct(codec, new Block(10)));
  assertEquals(empty, new Uint8Array([0x00]));
  const back = must(new Decoder(empty).readStruct(codec));
  assertEquals(back.num, 0);
  assertEquals(back.get(0), undefined);

  const wide = new Block();
  const body = new Uint8Array(128);
  body[0] = 0x11;
  body[127] = 0x22;
  assertEquals(must(wide.append(body)), 0);
  const packed = must(encodeStruct(blockCodec(), wide));
  assertEquals(packed.subarray(0, 3), new Uint8Array([0x01, 0x80, 0x01]));
  assertEquals(packed.length, 131);
  assertEquals(packed[3], 0x11);
  assertEquals(packed[130], 0x22);

  const [cut, cutSt] = new Decoder(new Uint8Array([0x01, 0x01])).readStruct(
    codec,
  );
  assertEquals(cutSt, Status.OutOfBounds);
  assertEquals(cut, undefined);
  const [hugeN, hugeNSt] = new Decoder(new Uint8Array([0x81, 0x80, 0x01]))
    .readStruct(codec);
  assertEquals(hugeNSt, Status.VarLimitExceeded);
  assertEquals(hugeN, undefined);
  const [few, fewSt] = new Decoder(new Uint8Array([0x03])).readStruct(
    blockCodec(10, 2),
  );
  assertEquals(fewSt, Status.VarLimitExceeded);
  assertEquals(few, undefined);
});
