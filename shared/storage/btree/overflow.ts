// An overflow page holds one ent record that does not fit in a leaf.

import { putU32, readU32 } from "./bytes.ts";

// overflowMax is the longest record one page will hold, in bytes.
export const overflowMax = 0x7fffffff;

// overflowKind marks a leaf value that names an overflow page.
const overflowKind = 2;

// overflowCellLen is the pointer: kind, page id, record length.
const overflowCellLen = 9;

// overflowCell names the page that holds one record of plainLen bytes.
export function overflowCell(id: number, plainLen: number): Uint8Array {
  const out = new Uint8Array(overflowCellLen);
  out[0] = overflowKind;
  putU32(out, 1, id);
  putU32(out, 5, plainLen);
  return out;
}

// overflowOf reads an overflow pointer. A leaf record is undefined.
export function overflowOf(
  cell: Uint8Array,
): { id: number; len: number } | undefined {
  if (cell.byteLength !== overflowCellLen || (cell[0] ?? 0) !== overflowKind) {
    return undefined;
  }
  const id = readU32(cell, 1);
  const len = readU32(cell, 5);
  if (id < 1 || len < 1 || len > overflowMax) return undefined;
  return { id, len };
}
