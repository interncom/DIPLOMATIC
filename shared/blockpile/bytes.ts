// bytes reads and writes the integers a page and an order key store.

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

// readTime reads the 8 big-endian bytes written by putTime.
export function readTime(buf: Uint8Array, off: number): number {
  let x = 0n;
  for (let i = 0; i < 8; i++) {
    x = (x << 8n) | BigInt(buf[off + i] ?? 0);
  }
  return Number(x);
}
