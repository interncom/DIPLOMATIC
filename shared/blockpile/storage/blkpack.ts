// Packs every body block into one file. The directory sits at the end.
//
// A filesystem store uses this file. IndexedDB keeps one row per block
// path. The file is the payload, then the directory, then an 8-byte trailer.
// The trailer is a u32 directory length and the magic blkPackMagic
// ("blks"). The length does not include the trailer. The directory is a
// u32 count, then one u32 offset, u32 length, and u32 capacity per block,
// in index order. Capacity is the reserved span. It stays put when a
// rewrite fits. The tail block, whose span ends at the payload end, grows
// in place. A block that outgrows its capacity is appended, and the old
// span stays as a gap. A missing index is NotFound. A query reads the
// directory and the spans it names.

import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { putU32, readU32 } from "../bytes.ts";
import { tagMapEntMaxNum } from "../consts.ts";

// blkPackMagic marks the trailer. The bytes are "blks".
export const blkPackMagic = 0x736b6c62;

// blkPackTailBytes is the trailer width: directory length and magic.
export const blkPackTailBytes = 8;

// blkSlotBytes is one directory entry: offset, length, and capacity.
const blkSlotBytes = 12;

// BlkSlot is one block's payload span. cap is the reserved width.
// len is the stored block. len is never above cap.
export type BlkSlot = { off: number; len: number; cap: number };

// BlkPack is every block in index order. end is the first directory byte.
export type BlkPack = { slots: BlkSlot[]; end: number };

// BlkPut is one block to store at its index.
export type BlkPut = { i: number; bytes: Uint8Array };

// BlkSpot is a payload write at a file offset.
export type BlkSpot = { off: number; bytes: Uint8Array };

// BlkPlan is the writes for one batch. inplace leaves the directory put.
// tail rewrites the directory at end, after the payload writes.
export type BlkPlan =
  | { kind: "inplace"; puts: BlkSpot[] }
  | { kind: "tail"; puts: BlkSpot[]; index: Uint8Array; end: number };

// readBlkPack reads a whole block file. An empty file has no blocks.
export function readBlkPack(file: Uint8Array): ValStat<BlkPack> {
  if (file.byteLength === 0) return ok({ slots: [], end: 0 });
  if (file.byteLength < blkPackTailBytes) return err(Status.InvalidMessage);
  const tailAt = file.byteLength - blkPackTailBytes;
  if (readU32(file, tailAt + 4) !== blkPackMagic) {
    return err(Status.InvalidMessage);
  }
  const indexLen = readU32(file, tailAt);
  if (indexLen > tailAt) return err(Status.InvalidMessage);
  const end = tailAt - indexLen;
  return readBlkIndex(file.subarray(end, tailAt), end);
}

// readBlkIndex reads the directory. end is the payload length.
export function readBlkIndex(index: Uint8Array, end: number): ValStat<BlkPack> {
  if (index.byteLength < 4 || (index.byteLength - 4) % blkSlotBytes !== 0) {
    return err(Status.InvalidMessage);
  }
  const count = readU32(index, 0);
  if (count > tagMapEntMaxNum) return err(Status.VarLimitExceeded);
  if (index.byteLength !== 4 + count * blkSlotBytes) {
    return err(Status.InvalidMessage);
  }
  const slots: BlkSlot[] = [];
  for (let i = 0; i < count; i++) {
    const at = 4 + i * blkSlotBytes;
    const off = readU32(index, at);
    const len = readU32(index, at + 4);
    const cap = readU32(index, at + 8);
    if (len > cap) return err(Status.InvalidMessage);
    if (cap > 0 && off + cap > end) return err(Status.InvalidMessage);
    slots.push({ off, len, cap });
  }
  if (overlaps(slots, end)) return err(Status.InvalidMessage);
  return ok({ slots, end });
}

// overlaps reports that two reserved spans cover the same byte.
function overlaps(slots: readonly BlkSlot[], end: number): boolean {
  const used: BlkSlot[] = [];
  for (const slot of slots) {
    if (slot.cap === 0) continue;
    if (slot.off + slot.cap > end) return true;
    used.push(slot);
  }
  used.sort((a, b) => a.off - b.off);
  let prev = 0;
  for (const slot of used) {
    if (slot.off < prev) return true;
    prev = slot.off + slot.cap;
  }
  return false;
}

// blkBytes returns block i from a whole-file read. Past the count is NotFound.
export function blkBytes(
  file: Uint8Array,
  pack: BlkPack,
  i: number,
): ValStat<Uint8Array> {
  if (!Number.isInteger(i) || i < 0) return err(Status.InvalidParam);
  if (i >= pack.slots.length) return err(Status.NotFound);
  const slot = pack.slots[i];
  if (slot === undefined) return err(Status.InvalidMessage);
  if (slot.len === 0) return ok(new Uint8Array(0));
  if (slot.off + slot.len > file.byteLength) return err(Status.InvalidMessage);
  return ok(file.subarray(slot.off, slot.off + slot.len));
}

// planBlkPack places puts into pack. The last put for an index wins.
// A new index must be the next count, so the directory has no gap.
export function planBlkPack(
  pack: BlkPack,
  puts: readonly BlkPut[],
): ValStat<BlkPlan> {
  const next = new Map<number, Uint8Array>();
  let max = pack.slots.length - 1;
  for (const put of puts) {
    if (!Number.isInteger(put.i) || put.i < 0) return err(Status.InvalidParam);
    if (put.i >= tagMapEntMaxNum) return err(Status.OutOfBounds);
    next.set(put.i, put.bytes);
    if (put.i > max) max = put.i;
  }
  for (let i = Math.max(0, pack.slots.length); i <= max; i++) {
    if (!next.has(i)) return err(Status.InvalidParam);
  }

  const slots: BlkSlot[] = [];
  for (const slot of pack.slots) {
    slots.push({ off: slot.off, len: slot.len, cap: slot.cap });
  }
  let end = pack.end;
  const spots: BlkSpot[] = [];

  // Replace stored blocks before appending, so a relocation lands first.
  const order: number[] = [];
  for (let i = 0; i < pack.slots.length; i++) {
    if (next.has(i)) order.push(i);
  }
  for (let i = pack.slots.length; i <= max; i++) order.push(i);

  for (const i of order) {
    const bytes = next.get(i);
    if (bytes === undefined) return err(Status.InvalidMessage);
    const len = bytes.byteLength;
    if (!Number.isSafeInteger(end + len)) return err(Status.InvalidMessage);
    if (i < slots.length) {
      const slot = slots[i];
      if (slot === undefined) return err(Status.InvalidMessage);
      if (len <= slot.cap) {
        slot.len = len;
        if (slot.off + slot.cap === end && len < slot.cap) {
          slot.cap = len;
          end = slot.off + len;
        }
        spots.push({ off: slot.off, bytes });
        continue;
      }
      if (slot.off + slot.cap === end) {
        slot.len = len;
        slot.cap = len;
        end = slot.off + len;
        spots.push({ off: slot.off, bytes });
        continue;
      }
      slot.off = end;
      slot.len = len;
      slot.cap = len;
      spots.push({ off: end, bytes });
      end += len;
      continue;
    }
    slots.push({ off: end, len, cap: len });
    spots.push({ off: end, bytes });
    end += len;
  }

  if (sameDir(pack, slots, end)) return ok({ kind: "inplace", puts: spots });
  const index = encodeDir(slots);
  return ok({ kind: "tail", puts: spots, index, end });
}

// sameDir reports that the directory and the payload end are unchanged.
function sameDir(
  pack: BlkPack,
  slots: readonly BlkSlot[],
  end: number,
): boolean {
  if (pack.end !== end || pack.slots.length !== slots.length) return false;
  for (let i = 0; i < slots.length; i++) {
    const prev = pack.slots[i];
    const slot = slots[i];
    if (prev === undefined || slot === undefined) return false;
    if (
      prev.off !== slot.off || prev.len !== slot.len || prev.cap !== slot.cap
    ) return false;
  }
  return true;
}

// encodeDir writes the directory and the trailer.
function encodeDir(slots: readonly BlkSlot[]): Uint8Array {
  const indexLen = 4 + slots.length * blkSlotBytes;
  const buf = new Uint8Array(indexLen + blkPackTailBytes);
  putU32(buf, 0, slots.length);
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    const at = 4 + i * blkSlotBytes;
    putU32(buf, at, slot?.off ?? 0);
    putU32(buf, at + 4, slot?.len ?? 0);
    putU32(buf, at + 8, slot?.cap ?? 0);
  }
  putU32(buf, indexLen, indexLen);
  putU32(buf, indexLen + 4, blkPackMagic);
  return buf;
}
