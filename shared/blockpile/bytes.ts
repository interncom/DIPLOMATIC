// bytes reads and writes unsigned integers and compares fixed-width runs.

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

// uvar is the value from the last readUvar that succeeded.
export const uvar = [0];

// readUvar reads an unsigned varint at off into uvar. It returns -1 when bad.
export function readUvar(bytes: Uint8Array, off: number): number {
  let result = 0;
  let mul = 1;
  let i = off;
  const end = bytes.length;

  // Eight bytes is the longest varint. A ninth is over the limit.
  for (let k = 0; k < 8; k++) {
    if (i >= end) return -1;
    const b = bytes[i];
    if (b === undefined) return -1;
    i++;
    result += (b & 0x7f) * mul;
    if ((b & 0x80) === 0) {
      uvar[0] = result;
      return i;
    }
    mul *= 128;
  }
  return -1;
}

// readVarU32 reads one u32 varint at off into uvar.
// It returns the next offset, or -1 when the varint is bad or past a u32.
export function readVarU32(buf: Uint8Array, off: number): number {
  let v = 0;
  let mul = 1;
  let p = off;
  const end = buf.length;
  for (let k = 0; k < 5; k++) {
    if (p >= end) return -1;
    const b = buf[p];
    if (b === undefined) return -1;
    p++;
    v += (b & 0x7f) * mul;
    if ((b & 0x80) === 0) {
      if (v > 0xffffffff) return -1;
      uvar[0] = v;
      return p;
    }
    mul *= 128;
  }
  return -1;
}

// putU16 writes n at off as a little-endian u16.
export function putU16(buf: Uint8Array, off: number, n: number) {
  buf[off] = n & 0xff;
  buf[off + 1] = (n >>> 8) & 0xff;
}

// readU16 reads a little-endian u16 at off.
export function readU16(buf: Uint8Array, off: number): number {
  const b0 = buf[off] ?? 0;
  const b1 = buf[off + 1] ?? 0;
  return b0 | (b1 << 8);
}

// putU32 writes n at off as a little-endian u32.
export function putU32(buf: Uint8Array, off: number, n: number) {
  buf[off] = n & 0xff;
  buf[off + 1] = (n >>> 8) & 0xff;
  buf[off + 2] = (n >>> 16) & 0xff;
  buf[off + 3] = n >>> 24;
}

// readU32 reads a little-endian u32 at off.
export function readU32(buf: Uint8Array, off: number): number {
  const b0 = buf[off] ?? 0;
  const b1 = buf[off + 1] ?? 0;
  const b2 = buf[off + 2] ?? 0;
  const b3 = buf[off + 3] ?? 0;
  return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
}

// putBE writes n at off as a big-endian u32, so a smaller n sorts first.
export function putBE(buf: Uint8Array, off: number, n: number) {
  buf[off] = (n >>> 24) & 0xff;
  buf[off + 1] = (n >>> 16) & 0xff;
  buf[off + 2] = (n >>> 8) & 0xff;
  buf[off + 3] = n & 0xff;
}

// readBE reads the big-endian u32 written by putBE.
export function readBE(buf: Uint8Array, off: number): number {
  const b0 = buf[off] ?? 0;
  const b1 = buf[off + 1] ?? 0;
  const b2 = buf[off + 2] ?? 0;
  const b3 = buf[off + 3] ?? 0;
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
}

// putTime writes ms at off as 8 big-endian bytes, so a later time sorts after.
export function putTime(buf: Uint8Array, off: number, ms: number) {
  let x = BigInt(ms);
  for (let i = 7; i >= 0; i--) {
    buf[off + i] = Number(x & 0xffn);
    x >>= 8n;
  }
}

// putU64 writes n at off as a little-endian u64. n is a safe integer.
export function putU64(buf: Uint8Array, off: number, n: number) {
  putU32(buf, off, n >>> 0);
  putU32(buf, off + 4, Math.floor(n / 4294967296));
}

// readU64 reads a little-endian u64 at off as a number.
export function readU64(buf: Uint8Array, off: number): number {
  return readU32(buf, off + 4) * 4294967296 + readU32(buf, off);
}

// putWidth writes n at off as width little-endian bytes.
export function putWidth(
  buf: Uint8Array,
  off: number,
  n: number,
  width: number,
) {
  let v = n;
  for (let b = 0; b < width; b++) {
    buf[off + b] = v & 0xff;
    v >>>= 8;
  }
}

// readWidth reads width little-endian bytes at off.
export function readWidth(
  buf: Uint8Array,
  off: number,
  width: number,
): number {
  let v = 0;
  let mul = 1;
  for (let b = 0; b < width; b++) {
    v += (buf[off + b] ?? 0) * mul;
    mul *= 256;
  }
  return v;
}

// eqAt reports whether v matches the bytes at off.
export function eqAt(buf: Uint8Array, off: number, v: Uint8Array): boolean {
  const n = v.length;
  for (let i = 0; i < n; i++) {
    if (buf[off + i] !== v[i]) return false;
  }
  return true;
}

// word4 is v as one word, in the same order as a Uint32Array load.
export function word4(v: Uint8Array): number {
  const tmp = new Uint8Array(4);
  tmp.set(v);
  const word = new Uint32Array(tmp.buffer)[0];
  if (word === undefined) return 0;
  return word;
}

// words4 views the first num slots as 4-byte words.
// words4 returns undefined when buf is not 4-byte aligned.
export function words4(buf: Uint8Array, num: number): Uint32Array | undefined {
  if (buf.byteOffset % 4 !== 0) return undefined;
  return new Uint32Array(buf.buffer, buf.byteOffset, num);
}

// scanWords returns each index whose word equals needle.
export function scanWords(words: Uint32Array, needle: number): number[] {
  const hits: number[] = [];
  const n = words.length;
  for (let i = 0; i < n; i++) {
    if (words[i] === needle) hits.push(i);
  }
  return hits;
}
