// Binary encoding infrastructure.
// NOTE: fields are not tagged.

import { err, ok, ValStat } from "./valstat.ts";
import { Status } from "./consts.ts";

export function encodeVarInt(n: number | bigint): ValStat<Uint8Array> {
  if (n < 0) {
    console.info("N", n);
    console.trace();
  }
  if (typeof n !== "bigint") n = BigInt(n);
  if (n < 0n) return err(Status.InvalidParam);
  const bytes: number[] = [];
  while (n > 0n) {
    const byte = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) {
      bytes.push(byte | 0x80);
    } else {
      bytes.push(byte);
    }
  }
  if (bytes.length === 0) {
    return ok(new Uint8Array([0]));
  }
  if (bytes.length > 8) {
    return err(Status.VarLimitExceeded);
  }
  return ok(new Uint8Array(bytes));
}

export function decodeVarInt(
  bytes: Uint8Array,
  offset: number = 0,
): ValStat<{ value: number | bigint; bytesRead: number }> {
  let result = 0n;
  let shift = 0;
  let i = offset;
  while (true) {
    if (i >= bytes.length) {
      return err(Status.InvalidMessage);
    }
    const byte = bytes[i++];
    if (byte === undefined) {
      return err(Status.InvalidMessage);
    }
    result |= BigInt(byte & 0x7f) << BigInt(shift);
    if ((byte & 0x80) === 0) {
      if (i - offset > 8) {
        return err(Status.VarLimitExceeded);
      }
      return ok({
        value: result > 0x1fffffffffffffn ? result : Number(result),
        bytesRead: i - offset,
      });
    }
    shift += 7;
    if (shift >= 56) {
      return err(Status.VarLimitExceeded);
    }
  }
}

export class Decoder {
  private data: Uint8Array;
  private pos: number = 0;

  constructor(data: Uint8Array) {
    this.data = data;
  }

  static async fromResponse(resp: Response): Promise<Decoder> {
    const arrayBuffer = await resp.arrayBuffer();
    const data = new Uint8Array(arrayBuffer);
    return new Decoder(data);
  }

  readBigInt(): ValStat<bigint> {
    if (this.pos + 8 > this.data.length) {
      return err(Status.MissingBody);
    }
    const value = new DataView(
      this.data.buffer,
      this.data.byteOffset + this.pos,
    ).getBigUint64(0, false);
    this.pos += 8;
    return ok(value);
  }

  readDate(): ValStat<Date> {
    const [offset, status] = this.readVarInt();
    if (status !== Status.Success) return err(status);
    return ok(new Date(offset));
  }

  // readVarInt reads one varint.
  // maxLen is the longest encoding in bytes. Longer is VarLimitExceeded.
  readVarInt(maxLen?: number): ValStat<number> {
    const [res, status] = decodeVarInt(this.data, this.pos);
    if (status !== Status.Success) return err(status);
    if (res === undefined) return err(Status.InvalidMessage);
    if (maxLen !== undefined && res.bytesRead > maxLen) {
      return err(Status.VarLimitExceeded);
    }
    this.pos += res.bytesRead;
    const val = res.value;
    return ok(typeof val === "bigint" ? Number(val) : val);
  }

  // readVarString reads one length-prefixed UTF-8 string.
  // maxLen is the longest string in bytes. Longer is VarLimitExceeded.
  readVarString(maxLen?: number): ValStat<string> {
    const [len, s1] = this.readVarInt();
    if (s1 !== Status.Success) return err(s1);
    if (maxLen !== undefined && len > maxLen) {
      return err(Status.VarLimitExceeded);
    }
    const [bytes, s2] = this.readBytes(len);
    if (s2 !== Status.Success) return err(s2);
    const str = new TextDecoder().decode(bytes);
    return ok(str);
  }

  // Reads a var-int count, then that many var-strings.
  // Each string is at least one byte, so a count past the buffer is invalid.
  readVarStrings(): ValStat<string[]> {
    const [n, s1] = this.readVarInt();
    if (s1 !== Status.Success) return err(s1);
    if (n < 0 || n > this.remaining()) return err(Status.InvalidMessage);
    const strs: string[] = [];
    for (let i = 0; i < n; i++) {
      const [s, st] = this.readVarString();
      if (st !== Status.Success) return err(st);
      strs.push(s);
    }
    return ok(strs);
  }

  // readBytes reads num bytes and advances past them.
  // The default copies. opts.zeroCopy returns a view of data.
  // That view keeps the rest of data alive, and writing it writes data.
  readBytes(
    num: number,
    opts?: { zeroCopy: boolean },
  ): ValStat<Uint8Array> {
    if (num < 0) {
      return err(Status.InvalidParam);
    }
    if (this.pos + num > this.data.length) {
      return err(Status.OutOfBounds);
    }
    const end = this.pos + num;
    const bytes = opts?.zeroCopy
      ? this.data.subarray(this.pos, end)
      : this.data.slice(this.pos, end);
    this.pos = end;
    return ok(bytes);
  }

  // readVarBytes reads a length prefix and that many bytes.
  // maxLen is the longest payload. Longer is VarLimitExceeded.
  readVarBytes(maxLen?: number): ValStat<Uint8Array> {
    const [len, statLen] = this.readVarInt();
    if (statLen !== Status.Success) return err(statLen);
    if (maxLen !== undefined && len > maxLen) {
      return err(Status.VarLimitExceeded);
    }
    return this.readBytes(len);
  }

  readStruct<T>(codec: ICodecStruct<T>): ValStat<T> {
    return codec.decode(this);
  }

  readStructs<T>(codec: ICodecStruct<T>): ValStat<T[]> {
    const results: T[] = [];
    while (!this.done()) {
      const [val, status] = this.readStruct(codec);
      if (status !== Status.Success) return err(status);
      results.push(val);
    }
    return ok(results);
  }

  readBytesSeq(len: number): ValStat<Uint8Array[]> {
    const results: Uint8Array[] = [];
    while (!this.done()) {
      const [bytes, status] = this.readBytes(len);
      if (status !== Status.Success) return err(status);
      results.push(bytes);
    }
    return ok(results);
  }

  done(): boolean {
    return this.pos >= this.data.length;
  }

  // Bytes left after the cursor.
  remaining(): number {
    return this.data.length - this.pos;
  }

  // Views the unread tail and advances to the end.
  // The view aliases the input, so earlier bytes stay on its buffer.
  readRest(): Uint8Array {
    const bytes = this.data.subarray(this.pos);
    this.pos = this.data.length;
    return bytes;
  }

  consumed(): number {
    return this.pos;
  }
}

export class Encoder {
  private parts: Uint8Array[] = [];

  writeBigInt(b: bigint): void {
    const arr = new Uint8Array(8);
    new DataView(arr.buffer).setBigUint64(0, b, false);
    this.parts.push(arr);
  }

  writeDate(ts: Date): Status {
    const timestampMs = ts.getTime();
    return this.writeVarInt(timestampMs);
  }

  // writeVarInt appends n.
  // maxLen is the longest encoding in bytes. Longer is VarLimitExceeded.
  writeVarInt(n: number, maxLen?: number): Status {
    const [bytes, status] = encodeVarInt(n);
    if (status !== Status.Success) return status;
    if (bytes === undefined) return Status.VarLimitExceeded;
    if (maxLen !== undefined && bytes.byteLength > maxLen) {
      return Status.VarLimitExceeded;
    }
    this.parts.push(bytes);
    return Status.Success;
  }

  // writeVarString appends s as a length prefix and UTF-8 bytes.
  // maxLen is the longest string in bytes. Longer is VarLimitExceeded.
  writeVarString(s: string, maxLen?: number): Status {
    const bytes = new TextEncoder().encode(s);
    if (maxLen !== undefined && bytes.byteLength > maxLen) {
      return Status.VarLimitExceeded;
    }
    const st = this.writeVarInt(bytes.byteLength);
    if (st !== Status.Success) return st;
    this.writeBytes(bytes);
    return Status.Success;
  }

  // Writes a var-int count, then that many var-strings.
  writeVarStrings(strs: string[]): Status {
    const st = this.writeVarInt(strs.length);
    if (st !== Status.Success) return st;
    for (const s of strs) {
      const s1 = this.writeVarString(s);
      if (s1 !== Status.Success) return s1;
    }
    return Status.Success;
  }

  prependBytes(bytes: Uint8Array): void {
    this.parts.unshift(bytes.slice());
  }

  // writeBytes appends a copy of bytes, so wiping the caller buffer leaves this part intact.
  writeBytes(bytes: Uint8Array, opts?: { zeroCopy: boolean }): void {
    // zeroCopy keeps bytes itself. A later write changes this part, and wipe zeros it.
    this.parts.push(opts?.zeroCopy ? bytes : bytes.slice());
  }

  // writeVarBytes appends bytes with a length prefix.
  // maxLen is the longest payload. Longer is VarLimitExceeded.
  writeVarBytes(bytes: Uint8Array, maxLen?: number): Status {
    if (maxLen !== undefined && bytes.byteLength > maxLen) {
      return Status.VarLimitExceeded;
    }
    const statLen = this.writeVarInt(bytes.length);
    if (statLen !== Status.Success) return statLen;
    this.writeBytes(bytes);
    return Status.Success;
  }

  writeStruct<T>(codec: ICodecStruct<T>, str: T): Status {
    return codec.encode(this, str);
  }

  writeStructs<T>(codec: ICodecStruct<T>, structs: Iterable<T>): Status {
    for (const struct of structs) {
      const status = this.writeStruct(codec, struct);
      if (status !== Status.Success) return status;
    }
    return Status.Success;
  }

  writeBytesSeq(bytesSeq: Iterable<Uint8Array>): void {
    for (const bytes of bytesSeq) {
      this.writeBytes(bytes);
    }
  }

  result(): Uint8Array {
    const totalLength = this.parts.reduce((sum, arr) => sum + arr.length, 0);
    const result = new Uint8Array(totalLength);
    let offset = 0;
    for (const part of this.parts) {
      result.set(part, offset);
      offset += part.length;
    }
    return result;
  }

  // Zeros held parts so encode copies of secrets do not outlive result().
  wipe(): void {
    for (const p of this.parts) p.fill(0);
    this.parts.length = 0;
  }

  *scan(): Generator<Uint8Array> {
    for (const part of this.parts) {
      yield part;
    }
  }
}

export interface ICodecStruct<T> {
  encode: (enc: Encoder, struct: T) => Status;
  decode: (dec: Decoder) => ValStat<T>;
}

// encodeStruct encodes str with codec and returns the bytes.
export function encodeStruct<T>(
  codec: ICodecStruct<T>,
  str: T,
): ValStat<Uint8Array> {
  const enc = new Encoder();
  const st = enc.writeStruct(codec, str);
  if (st !== Status.Success) return err(st);
  return ok(enc.result());
}
