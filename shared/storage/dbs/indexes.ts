// indexes builds a type or tag order key from the string, the time, and the row id.

import { putBE, putTime } from "../btree/bytes.ts";

// maxKey is the longest order key, in bytes. btree rejects a longer key.
const maxKey = 1024;

// emptyVal is the order-index value. The row tree holds the ent.
export const emptyVal = new Uint8Array(0);

const utf8 = new TextEncoder();
const keyBuf = new Uint8Array(maxKey);

// textPrefix returns the length byte and the text. Undefined means the text exceeds 255 bytes.
export function textPrefix(text: string): Uint8Array | undefined {
  const bytes = utf8.encode(text);
  if (bytes.byteLength > 255) return undefined;
  const out = new Uint8Array(1 + bytes.byteLength);
  out[0] = bytes.byteLength;
  out.set(bytes, 1);
  return out;
}

// orderKey returns pre, the time, and the row id in a shared buffer. Undefined means it does not fit.
export function orderKey(
  pre: Uint8Array,
  upd: number,
  rowId: number,
): Uint8Array | undefined {
  const n = pre.byteLength + 8 + 4;
  if (n > maxKey) return undefined;
  keyBuf.set(pre, 0);
  putTime(keyBuf, pre.byteLength, upd);
  putBE(keyBuf, pre.byteLength + 8, rowId);
  return keyBuf.subarray(0, n);
}

// prefixEnd returns the first bytes after every key that starts with pre.
export function prefixEnd(pre: Uint8Array): Uint8Array | undefined {
  const end = pre.slice();
  for (let i = end.byteLength - 1; i >= 0; i--) {
    const b = end[i] ?? 0;
    if (b < 255) {
      end[i] = b + 1;
      return end.subarray(0, i + 1);
    }
  }
  return undefined;
}
