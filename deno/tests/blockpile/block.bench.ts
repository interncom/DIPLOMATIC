// Benchmarks one Block get, append, and modify, plus the directory codec.
// A block holds at most blockEntryMaxNum entries, so that is the dataset.

import { Block, blockEntryMaxNum } from "../../../shared/blockpile/block.ts";
import { Decoder, encodeStruct } from "../../../shared/codec.ts";
import { blockCodec } from "../../../shared/codecs/block.ts";
import { Status } from "../../../shared/consts.ts";

const width = 64;
const codec = blockCodec();
const bulkOpts = { n: 5, warmup: 1 };

let sink = 0;

// keep folds n into sink so the result stays live.
function keep(n: number) {
  sink = (sink + n) | 0;
}

const row = new Uint8Array(width);
row[0] = 1;
const repl = new Uint8Array(width);
repl[0] = 2;

// fill appends entry copies of row until the block is full.
function fill(): Block {
  const block = new Block();
  for (let i = 0; i < blockEntryMaxNum; i++) {
    const [, st] = block.append(row);
    if (st !== Status.Success) throw new Error("block setup");
  }
  return block;
}

const block = fill();
const at = 1_234;
const packed = encodeStruct(codec, block);
if (packed[1] !== Status.Success || packed[0] === undefined) {
  throw new Error("block setup");
}
const bytes = packed[0];

// grow is the block append fills. At the entry cap it starts over.
let grow = new Block();

Deno.bench("Block.append", () => {
  const [i, st] = grow.append(row);
  if (st === Status.Success) {
    keep(i);
    return;
  }
  if (st !== Status.VarLimitExceeded) throw new Error("append");
  grow = new Block();
  const [restarted, rst] = grow.append(row);
  if (rst !== Status.Success) throw new Error("append");
  keep(restarted);
});

Deno.bench("Block.get", () => {
  const hit = block.get(at);
  if (hit === undefined) throw new Error("get");
  keep(hit[0]);
});

Deno.bench("Block.modify", () => {
  const [i, st] = block.modify(at, repl);
  if (st !== Status.Success) throw new Error("modify");
  keep(i);
});

Deno.bench(`blockCodec.encode ${blockEntryMaxNum}x${width}`, bulkOpts, () => {
  const [raw, st] = encodeStruct(codec, block);
  if (st !== Status.Success || raw === undefined) throw new Error("encode");
  keep(raw.byteLength);
});

Deno.bench(`blockCodec.decode ${blockEntryMaxNum}x${width}`, bulkOpts, () => {
  const [out, st] = new Decoder(bytes).readStruct(codec);
  if (st !== Status.Success || out === undefined) throw new Error("decode");
  keep(out.num);
});
