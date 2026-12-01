// Eid chunk files and key-order leaf groups for a pile.

import { Decoder } from "../../codec.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { putU32, readU32, varU32MaxBytes, writeVarU32 } from "../bytes.ts";
import { ByteOrder, byteOrderCap, type OrderLeaf } from "../byteorder.ts";
import { BytesDict } from "../bytesdict.ts";
import { orderLeavesPerFile, tagMapEntMaxNum } from "../consts.ts";
import { IPileStorage, type PileFile } from "./block.ts";

// u32Max is the largest length that fits in one order-file word.
const u32Max = 0xffffffff;

// eidNameWidth is the digits in a chunk filename, as in eids00000001.eid.
const eidNameWidth = 8;

// eidOrderPath is the stitch plan and, when stored, the leaf directory.
export const eidOrderPath = "eidorder.ord";

// leafNameWidth is the digits in a leaf-group filename, as in leaf00000001.ord.
const leafNameWidth = 8;

// EidPlan is the stitch plan. ids is absent when the file left the order out.
type EidPlan = {
  num: number;
  sizes: Uint32Array;
  ids: Uint32Array | undefined;
};

// eidChunkPath returns the filename for chunk i. Past the ent cap is OutOfBounds.
export function eidChunkPath(i: number): ValStat<string> {
  if (!Number.isInteger(i) || i < 0 || i >= tagMapEntMaxNum) {
    return err(Status.OutOfBounds);
  }
  return ok(`eids${i.toString().padStart(eidNameWidth, "0")}.eid`);
}

// leafGroupPath returns the file for leaf-id group i. Past the ent cap is OutOfBounds.
export function leafGroupPath(i: number): ValStat<string> {
  if (!Number.isInteger(i) || i < 0 || i >= tagMapEntMaxNum) {
    return err(Status.OutOfBounds);
  }
  return ok(`leaf${i.toString().padStart(leafNameWidth, "0")}.ord`);
}

// eidFiles returns chunks from `from`, dirty leaf groups, and the order file.
export function eidFiles(
  dict: BytesDict,
  from: number,
  storeOrder = true,
  leaves?: readonly number[],
): ValStat<PileFile[]> {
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
  if (storeOrder) {
    const [groups, gst] = leafGroups(dict, leaves);
    if (gst !== Status.Success) return err(gst);
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      if (g === undefined) return err(Status.InvalidMessage);
      const [path, pst] = leafGroupPath(g);
      if (pst !== Status.Success) return err(pst);
      const [bytes, bst] = writeLeafGroup(dict, g);
      if (bst !== Status.Success) return err(bst);
      files.push([path, bytes]);
    }
  }
  const [order, ost] = encodeOrder(dict, storeOrder);
  if (ost !== Status.Success) return err(ost);
  files.push([eidOrderPath, order]);
  return ok(files);
}

// loadEids reads the chunks listed in orderBytes and returns that dict.
export async function loadEids(
  storage: IPileStorage,
  orderBytes: Uint8Array,
  storeOrder = true,
): Promise<ValStat<BytesDict>> {
  // The order file says how many chunks exist and how wide each payload is.
  const [plan, pst] = readOrder(orderBytes, storeOrder);
  if (pst !== Status.Success) return err(pst);
  const count = plan.sizes.length;
  if (count === 0) {
    return storeOrder
      ? BytesDict.openCuts([], new Uint8Array(0))
      : BytesDict.open([], new Uint8Array(0));
  }

  // Lay out one buffer before any chunk file returns.
  const prefix = new Uint32Array(count);
  let sum = 0;
  for (let i = 0; i < count; i++) {
    prefix[i] = sum;
    sum += plan.sizes[i] ?? 0;
  }
  const buf = new Uint8Array(sum);

  // Chunk slots stay first. Leaf groups follow, one file per id group.
  const paths: string[] = [];
  for (let i = 0; i < count; i++) {
    const [path, st] = eidChunkPath(i);
    if (st !== Status.Success) return err(st);
    paths.push(path);
  }
  const groups: number[] = [];
  if (storeOrder) {
    const ids = plan.ids;
    if (ids === undefined) return err(Status.InvalidMessage);
    const seen = new Set<number>();
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (id === undefined) return err(Status.InvalidMessage);
      const g = Math.floor(id / orderLeavesPerFile);
      if (seen.has(g)) continue;
      seen.add(g);
      const [path, st] = leafGroupPath(g);
      if (st !== Status.Success) return err(st);
      groups.push(g);
      paths.push(path);
    }
  }
  const got = await storage.readMany(paths);
  if (got.length !== paths.length) return err(Status.DatabaseError);

  // Copy each chunk payload to the offset for its index. Leaf slots come later.
  const lengths: number[] = [];
  for (let i = 0; i < count; i++) {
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
  const [dict, dst] = storeOrder
    ? BytesDict.openCuts(lengths, buf)
    : BytesDict.open(lengths, buf);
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
  if (!storeOrder) return ok(dict);

  // Install the saved leaves. Load does not sort.
  const ids = plan.ids;
  if (ids === undefined) return err(Status.InvalidMessage);
  const parts: OrderLeaf[] = [];
  for (let g = 0; g < groups.length; g++) {
    const group = groups[g];
    if (group === undefined) return err(Status.DatabaseError);
    const slot = got[count + g];
    if (slot === undefined) return err(Status.DatabaseError);
    const [file, fst] = slot;
    if (fst !== Status.Success) return err(fst);
    const [found, lst] = readLeafGroup(file, group);
    if (lst !== Status.Success) return err(lst);
    for (let k = 0; k < found.length; k++) {
      const leaf = found[k];
      if (leaf === undefined) return err(Status.InvalidMessage);
      parts.push(leaf);
    }
  }
  const [tree, tst] = ByteOrder.openLeaves(parts, ids);
  if (tst !== Status.Success) return err(tst);
  const ust = dict.useOrder(tree);
  if (ust !== Status.Success) return err(ust);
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

// encodeOrder returns the stitch plan, plus leaf ids when storeOrder is set.
function encodeOrder(
  dict: BytesDict,
  storeOrder: boolean,
): ValStat<Uint8Array> {
  const num = dict.num;
  const count = dict.chunkCount;
  if (num > tagMapEntMaxNum || count > tagMapEntMaxNum) {
    return err(Status.VarLimitExceeded);
  }
  const ids = storeOrder ? dict.orderLeafIds() : undefined;
  const leaves = ids === undefined ? 0 : ids.length;
  if (storeOrder && leaves > tagMapEntMaxNum) {
    return err(Status.VarLimitExceeded);
  }
  if (storeOrder && ((num === 0) !== (leaves === 0) || leaves > num)) {
    return err(Status.InvalidMessage);
  }

  // Packed length of every chunk, including chunks this save does not rewrite.
  const words = storeOrder ? 3 + count + leaves : 2 + count;
  const out = new Uint8Array(words * 4);
  putU32(out, 0, num);
  putU32(out, 4, count);
  for (let i = 0; i < count; i++) {
    const packed = dict.chunkBytes(i);
    if (packed === undefined) return err(Status.InvalidMessage);
    if (packed.byteLength > u32Max) return err(Status.VarLimitExceeded);
    putU32(out, 8 + i * 4, packed.byteLength);
  }
  if (!storeOrder || ids === undefined) return ok(out);
  putU32(out, (2 + count) * 4, leaves);
  for (let i = 0; i < leaves; i++) {
    const id = ids[i];
    if (id === undefined || id >= leaves) return err(Status.InvalidMessage);
    putU32(out, (3 + count + i) * 4, id);
  }
  return ok(out);
}

// readOrder reads the stitch plan. A file whose length is not the counted words is InvalidMessage.
function readOrder(bytes: Uint8Array, storeOrder: boolean): ValStat<EidPlan> {
  if (bytes.byteLength < 8 || bytes.byteLength % 4 !== 0) {
    return err(Status.InvalidMessage);
  }
  const num = readU32(bytes, 0);
  const count = readU32(bytes, 4);
  if (num > tagMapEntMaxNum || count > tagMapEntMaxNum) {
    return err(Status.VarLimitExceeded);
  }
  if (count > num || (num > 0 && count === 0)) {
    return err(Status.InvalidMessage);
  }
  if (!storeOrder && bytes.byteLength !== (2 + count) * 4) {
    return err(Status.InvalidMessage);
  }
  if (storeOrder && bytes.byteLength < (3 + count) * 4) {
    return err(Status.InvalidMessage);
  }

  // Each packed length. A stored order then names its leaves.
  const sizes = new Uint32Array(count);
  let sum = 0;
  for (let i = 0; i < count; i++) {
    const n = readU32(bytes, 8 + i * 4);
    sizes[i] = n;
    sum += n;
    if (sum > u32Max) return err(Status.VarLimitExceeded);
  }
  if (!storeOrder) return ok({ num, sizes, ids: undefined });

  const leaves = readU32(bytes, (2 + count) * 4);
  if (leaves > tagMapEntMaxNum) return err(Status.VarLimitExceeded);
  if (bytes.byteLength !== (3 + count + leaves) * 4) {
    return err(Status.InvalidMessage);
  }
  if ((num === 0) !== (leaves === 0) || leaves > num) {
    return err(Status.InvalidMessage);
  }
  const ids = new Uint32Array(leaves);
  const seen = new Uint8Array(leaves);
  for (let i = 0; i < leaves; i++) {
    const id = readU32(bytes, (3 + count + i) * 4);
    if (id >= leaves || seen[id] !== 0) return err(Status.InvalidMessage);
    seen[id] = 1;
    ids[i] = id;
  }
  return ok({ num, sizes, ids });
}

// leafGroups returns the file indexes for leaves, or every group when leaves is missing.
function leafGroups(
  dict: BytesDict,
  leaves: readonly number[] | undefined,
): ValStat<number[]> {
  const per = orderLeavesPerFile;
  const issued = dict.orderLeafNext;
  const limit = issued === 0 ? 0 : Math.ceil(issued / per);
  if (leaves === undefined) {
    const all: number[] = [];
    for (let g = 0; g < limit; g++) all.push(g);
    return ok(all);
  }

  // One file per touched group. A leaf id that was never issued is InvalidParam.
  const out: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < leaves.length; i++) {
    const id = leaves[i];
    if (!Number.isInteger(id) || id === undefined || id < 0 || id >= issued) {
      return err(Status.InvalidParam);
    }
    const g = Math.floor(id / per);
    if (seen.has(g)) continue;
    seen.add(g);
    out.push(g);
  }
  return ok(out);
}

// writeLeafGroup copies the leaves whose ids fall in group.
function writeLeafGroup(dict: BytesDict, group: number): ValStat<Uint8Array> {
  const per = orderLeavesPerFile;
  const lo = group * per;
  const leaves = dict.orderLeaves(lo, lo + per);
  if (leaves.length < 1 || leaves.length > per) {
    return err(Status.InvalidMessage);
  }
  let words = 1;
  for (let i = 0; i < leaves.length; i++) {
    const leaf = leaves[i];
    if (leaf === undefined) return err(Status.InvalidMessage);
    const n = leaf.idxs.length;
    if (n < 1 || n > byteOrderCap) return err(Status.InvalidMessage);
    words += 2 + n;
  }
  const out = new Uint8Array(words * 4);
  putU32(out, 0, leaves.length);
  let p = 4;
  for (let i = 0; i < leaves.length; i++) {
    const leaf = leaves[i];
    if (leaf === undefined) return err(Status.InvalidMessage);
    putU32(out, p, leaf.id);
    putU32(out, p + 4, leaf.idxs.length);
    p += 8;
    for (let k = 0; k < leaf.idxs.length; k++) {
      const idx = leaf.idxs[k];
      if (idx === undefined) return err(Status.InvalidMessage);
      putU32(out, p, idx);
      p += 4;
    }
  }
  return ok(out);
}

// readLeafGroup returns the leaves in one group file.
function readLeafGroup(
  bytes: Uint8Array,
  group: number,
): ValStat<OrderLeaf[]> {
  if (bytes.byteLength < 4 || bytes.byteLength % 4 !== 0) {
    return err(Status.InvalidMessage);
  }
  const n = readU32(bytes, 0);
  const per = orderLeavesPerFile;
  if (n < 1 || n > per) return err(Status.InvalidMessage);
  const lo = group * per;
  const hi = lo + per;
  const out: OrderLeaf[] = [];
  const seen = new Uint8Array(per);
  let p = 4;
  for (let i = 0; i < n; i++) {
    if (p + 8 > bytes.byteLength) return err(Status.InvalidMessage);
    const id = readU32(bytes, p);
    const count = readU32(bytes, p + 4);
    p += 8;
    if (id < lo || id >= hi || seen[id - lo] !== 0) {
      return err(Status.InvalidMessage);
    }
    seen[id - lo] = 1;
    if (count < 1 || count > byteOrderCap) return err(Status.InvalidMessage);
    if (p + count * 4 > bytes.byteLength) return err(Status.InvalidMessage);
    const idxs = new Uint32Array(count);
    for (let k = 0; k < count; k++) {
      idxs[k] = readU32(bytes, p);
      p += 4;
    }
    out.push({ id, idxs });
  }
  if (p !== bytes.byteLength) return err(Status.ExtraBodyContent);
  return ok(out);
}
