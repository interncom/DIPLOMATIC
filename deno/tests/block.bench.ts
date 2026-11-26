// Benchmarks Block append, get, modify, and the directory codec.

import { Block } from "../../shared/blockpile/block.ts";
import { Decoder, encodeStruct } from "../../shared/codec.ts";
import { blockCodec } from "../../shared/codecs/block.ts";
import { Status } from "../../shared/consts.ts";

const num = 4_096;
const width = 64;
const opts = { n: 5, warmup: 1 };
const codec = blockCodec();

let sink = 0;

// keep folds n into sink so the result stays live.
function keep(n: number) {
  sink = (sink + n) | 0;
}

// rows builds num buffers of width bytes. Byte 0 is the low byte of i.
function rows(): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < num; i++) {
    const b = new Uint8Array(width);
    b[0] = i & 0xff;
    out.push(b);
  }
  return out;
}

// fill appends every row.
function fill(src: Uint8Array[]): Block {
  const block = new Block();
  for (const row of src) {
    if (block.append(row) === undefined) throw new Error("block setup");
  }
  return block;
}

const src = rows();
const repl = rows();
const block = fill(src);
const packed = encodeStruct(codec, block);
if (packed[1] !== Status.Success || packed[0] === undefined) {
  throw new Error("block setup");
}
const bytes = packed[0];

Deno.bench(`Block.append ${num}x${width}`, opts, () => {
  const next = new Block();
  let n = 0;
  for (let i = 0; i < num; i++) {
    const row = src[i];
    if (row === undefined) continue;
    const at = next.append(row);
    if (at !== undefined) n += at;
  }
  keep(n);
});

Deno.bench(`Block.get ${num}`, opts, () => {
  let n = 0;
  for (let i = 0; i < num; i++) {
    const hit = block.get(i);
    if (hit !== undefined) n += hit[0];
  }
  keep(n);
});

Deno.bench(`Block.modify ${num}`, opts, () => {
  let n = 0;
  for (let i = 0; i < num; i++) {
    const row = repl[i];
    if (row === undefined) continue;
    const at = block.modify(i, row);
    if (at !== undefined) n += at;
  }
  keep(n);
});

Deno.bench(`blockCodec.encode ${num}x${width}`, opts, () => {
  const [raw, st] = encodeStruct(codec, block);
  if (st === Status.Success && raw !== undefined) keep(raw.byteLength);
});

Deno.bench(`blockCodec.decode ${num}x${width}`, opts, () => {
  const [out, st] = new Decoder(bytes).readStruct(codec);
  if (st === Status.Success && out !== undefined) keep(out.num);
});
