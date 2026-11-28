// Benchmarks encodeVarInt, encodeVarIntInBuf, and decodeVarInt on 1mm values.

import {
  decodeVarInt,
  encodeVarInt,
  encodeVarIntInBuf,
} from "../../shared/codec.ts";
import { Status } from "../../shared/consts.ts";

const n = 1_000_000;
const heavy = { n: 3, warmup: 1 };
const created = 1_700_000_000_000;
const big = (1n << 56n) - 1n;

let sink = 0;

// keep folds x into sink so the result stays live.
function keep(x: number) {
  sink = (sink + x) | 0;
}

const small: number[] = new Array(n);
const times: number[] = new Array(n);
for (let i = 0; i < n; i++) {
  small[i] = i & 0x7f;
  times[i] = created + i;
}

// pack encodes values once, so a decode bench does not time encode.
function pack(values: number[]): Uint8Array[] {
  const out: Uint8Array[] = new Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === undefined) throw new Error("v");
    const [bytes, st] = encodeVarInt(v);
    if (st !== Status.Success || bytes === undefined) throw new Error("enc");
    out[i] = bytes;
  }
  return out;
}

const smallBytes = pack(small);
const timeBytes = pack(times);
const [bigBytes, bigSt] = encodeVarInt(big);
if (bigSt !== Status.Success || bigBytes === undefined) throw new Error("big");

Deno.bench("encodeVarInt 1 byte", heavy, () => {
  for (let i = 0; i < n; i++) {
    const v = small[i];
    if (v === undefined) throw new Error("v");
    const [bytes, st] = encodeVarInt(v);
    if (st !== Status.Success || bytes === undefined) throw new Error("enc");
    keep(bytes[0] ?? 0);
  }
});

Deno.bench("encodeVarInt timestamp", heavy, () => {
  for (let i = 0; i < n; i++) {
    const v = times[i];
    if (v === undefined) throw new Error("v");
    const [bytes, st] = encodeVarInt(v);
    if (st !== Status.Success || bytes === undefined) throw new Error("enc");
    keep(bytes[0] ?? 0);
  }
});

Deno.bench("encodeVarInt 8 byte", heavy, () => {
  for (let i = 0; i < n; i++) {
    const [bytes, st] = encodeVarInt(big);
    if (st !== Status.Success || bytes === undefined) throw new Error("enc");
    keep(bytes[0] ?? 0);
  }
});

Deno.bench("encodeVarIntInBuf 1 byte", heavy, () => {
  const buf = new Uint8Array(n);
  let off = 0;
  for (let i = 0; i < n; i++) {
    const v = small[i];
    if (v === undefined) throw new Error("v");
    const [bytes, st] = encodeVarIntInBuf(buf, off, v);
    if (st !== Status.Success || bytes === undefined) throw new Error("enc");
    off += bytes.length;
    keep(bytes[0] ?? 0);
  }
  if (off !== n) throw new Error("len");
});

Deno.bench("encodeVarIntInBuf timestamp", heavy, () => {
  const buf = new Uint8Array(n * 8);
  let off = 0;
  for (let i = 0; i < n; i++) {
    const v = times[i];
    if (v === undefined) throw new Error("v");
    const [bytes, st] = encodeVarIntInBuf(buf, off, v);
    if (st !== Status.Success || bytes === undefined) throw new Error("enc");
    off += bytes.length;
    keep(bytes[0] ?? 0);
  }
});

Deno.bench("encodeVarIntInBuf 8 byte", heavy, () => {
  const buf = new Uint8Array(n * 8);
  let off = 0;
  for (let i = 0; i < n; i++) {
    const [bytes, st] = encodeVarIntInBuf(buf, off, big);
    if (st !== Status.Success || bytes === undefined) throw new Error("enc");
    off += bytes.length;
    keep(bytes[0] ?? 0);
  }
});

Deno.bench("decodeVarInt 1 byte", heavy, () => {
  for (let i = 0; i < n; i++) {
    const raw = smallBytes[i];
    if (raw === undefined) throw new Error("raw");
    const [res, st] = decodeVarInt(raw);
    if (st !== Status.Success || res === undefined) throw new Error("dec");
    keep(res.bytesRead);
  }
});

Deno.bench("decodeVarInt timestamp", heavy, () => {
  for (let i = 0; i < n; i++) {
    const raw = timeBytes[i];
    if (raw === undefined) throw new Error("raw");
    const [res, st] = decodeVarInt(raw);
    if (st !== Status.Success || res === undefined) throw new Error("dec");
    keep(res.bytesRead);
  }
});

Deno.bench("decodeVarInt 8 byte", heavy, () => {
  for (let i = 0; i < n; i++) {
    const [res, st] = decodeVarInt(bigBytes);
    if (st !== Status.Success || res === undefined) throw new Error("dec");
    keep(res.bytesRead);
  }
});
