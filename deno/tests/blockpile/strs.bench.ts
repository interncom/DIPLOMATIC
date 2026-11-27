// Benchmarks decodeFast against TextDecoder on views into one buffer.

import { decodeFast } from "../../../shared/blockpile/strs.ts";

const million = 1_000_000;
const bulkOpts = { n: 5, warmup: 1 };
const at = 123_456;
const utf8 = new TextEncoder();
const text = new TextDecoder();

let sink = 0;

// keep folds n into sink so the decoded length stays live.
function keep(n: number) {
  sink = (sink + n) | 0;
}

// views packs num ASCII strings into one buffer and returns a view of each.
function views(num: number): Uint8Array[] {
  const parts: Uint8Array[] = [];
  let sum = 0;
  for (let i = 0; i < num; i++) {
    const part = utf8.encode("s" + i);
    parts.push(part);
    sum += part.byteLength;
  }
  const raw = new Uint8Array(sum);
  const out: Uint8Array[] = [];
  let off = 0;
  for (const part of parts) {
    raw.set(part, off);
    out.push(raw.subarray(off, off + part.byteLength));
    off += part.byteLength;
  }
  return out;
}

const packed = views(million);
const hit = packed[at];
if (hit === undefined) throw new Error("decode setup");
const wideRaw = new Uint8Array(16);
const wideBytes = utf8.encode("笔记");
wideRaw.set(wideBytes, 4);
const wide = wideRaw.subarray(4, 4 + wideBytes.byteLength);

Deno.bench("decodeFast ascii", () => {
  keep(decodeFast(hit).length);
});

Deno.bench("TextDecoder ascii", () => {
  keep(text.decode(hit).length);
});

Deno.bench("decodeFast wide", () => {
  keep(decodeFast(wide).length);
});

Deno.bench("TextDecoder wide", () => {
  keep(text.decode(wide).length);
});

Deno.bench(`decodeFast ${million}`, bulkOpts, () => {
  let n = 0;
  for (let i = 0; i < packed.length; i++) {
    const view = packed[i];
    if (view === undefined) throw new Error("view");
    n += decodeFast(view).length;
  }
  keep(n);
});

Deno.bench(`TextDecoder ${million}`, bulkOpts, () => {
  let n = 0;
  for (let i = 0; i < packed.length; i++) {
    const view = packed[i];
    if (view === undefined) throw new Error("view");
    n += text.decode(view).length;
  }
  keep(n);
});
