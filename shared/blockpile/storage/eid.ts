// Eid chunk files for a pile. The index in the name is the stitch order.

import { Decoder } from "../../codec.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { putU32, readU32, varU32MaxBytes, writeVarU32 } from "../bytes.ts";
import { BytesDict } from "../bytesdict.ts";
import { tagMapEntMaxNum } from "../consts.ts";
import { IPileStorage, type PileFile } from "./block.ts";

// u32Max is the largest length that fits in one order-file word.
const u32Max = 0xffffffff;

// eidNameWidth is the digits in a chunk filename, as in eids00000001.eid.
const eidNameWidth = 8;

// eidOrderPath is the file of packed lengths and the key order.
export const eidOrderPath = "eidorder.ord";

// EidPlan is the stitch plan: entry count, each chunk's packed length, and the key order.
type EidPlan = {
  num: number;
  sizes: Uint32Array;
  order: Uint8Array;
};

// eidChunkPath returns the filename for chunk i. Past the ent cap is OutOfBounds.
export function eidChunkPath(i: number): ValStat<string> {
  if (!Number.isInteger(i) || i < 0 || i >= tagMapEntMaxNum) {
    return err(Status.OutOfBounds);
  }
  return ok(`eids${i.toString().padStart(eidNameWidth, "0")}.eid`);
}

// eidFiles returns chunk files from `from` through the tail, then the order file.
export function eidFiles(dict: BytesDict, from: number): ValStat<PileFile[]> {
  const count = dict.chunkCount;
  if (!Number.isInteger(from) || from < 0 || from > count) {
    return err(Status.InvalidParam);
  }

  // Each named chunk, then the order file. A from past the last chunk writes only the order.
  const files: PileFile[] = [];
  for (let i = from; i < count; i++) {
    const [path, pst] = eidChunkPath(i);
    if (pst !== Status.Success) return err(pst);
    const [bytes, st] = writeChunk(dict, i);
    if (st !== Status.Success) return err(st);
    files.push([path, bytes]);
  }
  const [order, ost] = encodeOrder(dict);
  if (ost !== Status.Success) return err(ost);
  files.push([eidOrderPath, order]);
  return ok(files);
}

// loadEids reads the chunks listed in orderBytes and returns that dict.
export async function loadEids(
  storage: IPileStorage,
  orderBytes: Uint8Array,
): Promise<ValStat<BytesDict>> {
  // The order file says how many chunks exist and how wide each payload is.
  const [plan, pst] = readOrder(orderBytes);
  if (pst !== Status.Success) return err(pst);
  const count = plan.sizes.length;
  if (count === 0) return BytesDict.open([], new Uint8Array(0), plan.order);

  // Lay out one buffer before any chunk file returns.
  const prefix = new Uint32Array(count);
  let sum = 0;
  for (let i = 0; i < count; i++) {
    prefix[i] = sum;
    sum += plan.sizes[i] ?? 0;
  }
  const buf = new Uint8Array(sum);

  // One read returns every chunk. Slot i is chunk i.
  const paths: string[] = [];
  for (let i = 0; i < count; i++) {
    const [path, st] = eidChunkPath(i);
    if (st !== Status.Success) return err(st);
    paths.push(path);
  }
  const got = await storage.readMany(paths);
  if (got.length !== paths.length) return err(Status.DatabaseError);

  // Copy each payload to the offset for its index, in whatever slot order.
  const lengths: number[] = [];
  for (let i = 0; i < got.length; i++) {
    const slot = got[i];
    if (slot === undefined) return err(Status.DatabaseError);
    const [file, fst] = slot;
    if (fst !== Status.Success) return err(fst);
    const [part, cst] = readChunk(file);
    if (cst !== Status.Success) return err(cst);
    const [group, payload] = part;
    const want = plan.sizes[i];
    const off = prefix[i];
    if (
      want === undefined || off === undefined || payload.byteLength !== want
    ) {
      return err(Status.InvalidMessage);
    }
    buf.set(payload, off);
    for (let j = 0; j < group.length; j++) {
      const n = group[j];
      if (n === undefined) return err(Status.InvalidMessage);
      lengths.push(n);
    }
  }
  if (lengths.length !== plan.num) return err(Status.InvalidMessage);

  // The packed bytes must fall on the same chunk boundaries the order file recorded.
  const [dict, dst] = BytesDict.open(lengths, buf, plan.order);
  if (dst !== Status.Success) return err(dst);
  if (dict.chunkCount !== count) return err(Status.InvalidMessage);
  for (let i = 0; i < count; i++) {
    const packed = dict.chunkBytes(i);
    const want = plan.sizes[i];
    if (
      packed === undefined || want === undefined || packed.byteLength !== want
    ) {
      return err(Status.InvalidMessage);
    }
  }
  return ok(dict);
}

// writeChunk returns the file bytes of chunk i, directory then packed entries.
function writeChunk(dict: BytesDict, i: number): ValStat<Uint8Array> {
  const lo = dict.chunkAt(i);
  if (lo === undefined) return err(Status.InvalidMessage);
  const hi = dict.chunkAt(i + 1) ?? dict.num;
  const count = hi - lo;
  if (count < 1) return err(Status.InvalidMessage);
  if (count > tagMapEntMaxNum) return err(Status.VarLimitExceeded);
  const payload = dict.chunkBytes(i);
  if (payload === undefined) return err(Status.InvalidMessage);

  // Lengths first, so the file is the directory followed by a copy of the payload.
  const scratch = new Uint8Array((count + 1) * varU32MaxBytes);
  let p = writeVarU32(scratch, 0, count);
  let sum = 0;
  for (let e = lo; e < hi; e++) {
    const n = dict.len(e);
    if (n === undefined) return err(Status.InvalidMessage);
    if (n > u32Max) return err(Status.VarLimitExceeded);
    p += writeVarU32(scratch, p, n);
    sum += n;
  }
  if (sum > u32Max) return err(Status.VarLimitExceeded);
  if (sum !== payload.byteLength) return err(Status.InvalidMessage);
  const out = new Uint8Array(p + sum);
  out.set(scratch.subarray(0, p));
  out.set(payload, p);
  return ok(out);
}

// readChunk returns each entry length and a view of that chunk's packed bytes.
function readChunk(bytes: Uint8Array): ValStat<[number[], Uint8Array]> {
  const dec = new Decoder(bytes);
  const [count, cs] = dec.readVarInt(varU32MaxBytes);
  if (cs !== Status.Success) return err(cs);
  if (!Number.isInteger(count) || count < 1) return err(Status.InvalidMessage);
  if (count > tagMapEntMaxNum) return err(Status.VarLimitExceeded);

  // Each length, then exactly those packed bytes. A trailing byte does not belong.
  const lengths: number[] = [];
  let sum = 0;
  for (let i = 0; i < count; i++) {
    const [n, st] = dec.readVarInt(varU32MaxBytes);
    if (st !== Status.Success) return err(st);
    if (!Number.isInteger(n) || n < 0) return err(Status.InvalidMessage);
    if (n > u32Max) return err(Status.VarLimitExceeded);
    sum += n;
    if (sum > u32Max) return err(Status.VarLimitExceeded);
    lengths.push(n);
  }
  const [payload, pst] = dec.readBytes(sum, { zeroCopy: true });
  if (pst !== Status.Success) return err(pst);
  if (!dec.done()) return err(Status.ExtraBodyContent);
  return ok([lengths, payload]);
}

// encodeOrder returns the entry count, chunk count, packed lengths, and key order.
function encodeOrder(dict: BytesDict): ValStat<Uint8Array> {
  const num = dict.num;
  const count = dict.chunkCount;
  if (num > tagMapEntMaxNum || count > tagMapEntMaxNum) {
    return err(Status.VarLimitExceeded);
  }
  const order = dict.keyOrder();
  if (order.byteLength !== num * 4) return err(Status.InvalidMessage);

  // Packed length of every chunk, including chunks this save does not rewrite.
  const out = new Uint8Array((2 + count + num) * 4);
  putU32(out, 0, num);
  putU32(out, 4, count);
  for (let i = 0; i < count; i++) {
    const packed = dict.chunkBytes(i);
    if (packed === undefined) return err(Status.InvalidMessage);
    if (packed.byteLength > u32Max) return err(Status.VarLimitExceeded);
    putU32(out, 8 + i * 4, packed.byteLength);
  }
  out.set(order, (2 + count) * 4);
  return ok(out);
}

// readOrder reads the stitch plan. A file whose length is not the counted words is InvalidMessage.
function readOrder(bytes: Uint8Array): ValStat<EidPlan> {
  if (bytes.byteLength < 8) return err(Status.InvalidMessage);
  const num = readU32(bytes, 0);
  const count = readU32(bytes, 4);
  if (num > tagMapEntMaxNum || count > tagMapEntMaxNum) {
    return err(Status.VarLimitExceeded);
  }
  if (count > num || (num > 0 && count === 0)) {
    return err(Status.InvalidMessage);
  }
  if (bytes.byteLength !== (2 + count + num) * 4) {
    return err(Status.InvalidMessage);
  }

  // Each packed length. The key order is the remaining words.
  const sizes = new Uint32Array(count);
  let sum = 0;
  for (let i = 0; i < count; i++) {
    const n = readU32(bytes, 8 + i * 4);
    sizes[i] = n;
    sum += n;
    if (sum > u32Max) return err(Status.VarLimitExceeded);
  }
  return ok({ num, sizes, order: bytes.subarray((2 + count) * 4) });
}
