// bytes reads and writes unsigned varints.

// varU32MaxBytes is the longest unsigned varint a u32 takes.
export const varU32MaxBytes = 5;

// varU32Bytes returns how many bytes an unsigned varint of n takes.
// n is a u32.
export function varU32Bytes(n: number): number {
  const v = n >>> 0;
  if (v < 0x80) return 1;
  if (v < 0x4000) return 2;
  if (v < 0x200000) return 3;
  if (v < 0x10000000) return 4;
  return varU32MaxBytes;
}

// writeVarU32 writes n as an unsigned varint at off.
// writeVarU32 returns how many bytes it wrote. n is a u32.
export function writeVarU32(buf: Uint8Array, off: number, n: number): number {
  let p = off;
  let v = n >>> 0;
  while (v >= 0x80) {
    buf[p] = (v & 0x7f) | 0x80;
    p++;
    v >>>= 7;
  }
  buf[p] = v;
  return p - off + 1;
}

// readN decodes n unsigned varints from off into out and returns the end offset.
export function readN(
  buf: Uint8Array,
  off: number,
  n: number,
  out: number[],
): number | undefined {
  let p = off;
  const end = buf.length;
  for (let i = 0; i < n; i++) {
    let v = 0n;
    let shift = 0n;
    for (;;) {
      // A u32 varint is at most 5 bytes.
      if (p >= end || shift > 28n) return undefined;
      const b = buf[p];
      if (b === undefined) return undefined;
      p++;
      v |= BigInt(b & 0x7f) << shift;
      if (v > 0xffffffffn) return undefined;
      if ((b & 0x80) === 0) break;
      shift += 7n;
    }
    out[i] = Number(v);
  }
  return p;
}
