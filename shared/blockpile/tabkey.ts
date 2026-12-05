// tabkey builds the byte keys for hosts, cursors, and queues.

import { hashBytes, Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { putBE, putTime, readBE, readTime } from "./bytes.ts";
import { textPrefix } from "./indexes.ts";

// numMaxLen is the longest varint for a safe integer, in bytes.
export const numMaxLen = 8;

// eidMaxLen is the longest eid stored in a protocol row, in bytes.
export const eidMaxLen = 64;

// typMaxLen is the longest type string stored in a protocol row, in bytes.
export const typMaxLen = 10_000;

const utf8 = new TextDecoder();

// SeqRow is one host cursor. lastSeq is the newest bag seq for that realm.
export type SeqRow = {
  host: string;
  label: string;
  index: number;
  lastSeq: number;
};

// DnKey is the host, realm, and seq stored in a download key.
export type DnKey = {
  host: string;
  label: string;
  index: number;
  seq: number;
};

// safe means a non-negative integer a varint or an 8-byte time can hold.
export function safe(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}

// u32ok means n fits a big-endian u32 key field.
export function u32ok(n: number): boolean {
  return Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
}

// labelKey is the length byte and the label. Longer than 255 is VarLimitExceeded.
export function labelKey(label: string): ValStat<Uint8Array> {
  const key = textPrefix(label);
  if (key === undefined) return err(Status.VarLimitExceeded);
  return ok(key);
}

// readLabel reads a key that is only a length-prefixed label.
export function readLabel(key: Uint8Array): string | undefined {
  const n = key[0];
  if (n === undefined || key.byteLength !== 1 + n) return undefined;
  return utf8.decode(key.subarray(1));
}

// cutLabel reads one length-prefixed label at off.
export function cutLabel(
  key: Uint8Array,
  off: number,
): { text: string; next: number } | undefined {
  const n = key[off];
  if (n === undefined) return undefined;
  const end = off + 1 + n;
  if (end > key.byteLength) return undefined;
  return { text: utf8.decode(key.subarray(off + 1, end)), next: end };
}

// join concatenates parts into one key.
export function join(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.byteLength;
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.byteLength;
  }
  return out;
}

// be32 encodes n as four big-endian bytes.
export function be32(n: number): Uint8Array {
  const out = new Uint8Array(4);
  putBE(out, 0, n);
  return out;
}

// be64 encodes n as eight big-endian bytes.
export function be64(n: number): Uint8Array {
  const out = new Uint8Array(8);
  putTime(out, 0, n);
  return out;
}

// seqKey is the host label, the realm label, and the realm index.
export function seqKey(
  host: string,
  label: string,
  index: number,
): ValStat<Uint8Array> {
  const [hp, hs] = labelKey(host);
  if (hs !== Status.Success || hp === undefined) return err(hs);
  const [rp, rs] = labelKey(label);
  if (rs !== Status.Success || rp === undefined) return err(rs);
  if (!u32ok(index)) return err(Status.InvalidParam);
  return ok(join([hp, rp, be32(index)]));
}

// dnKey is the cursor key plus the bag seq.
export function dnKey(
  host: string,
  label: string,
  index: number,
  seq: number,
): ValStat<Uint8Array> {
  const [base, st] = seqKey(host, label, index);
  if (st !== Status.Success || base === undefined) return err(st);
  if (!safe(seq)) return err(Status.InvalidParam);
  return ok(join([base, be64(seq)]));
}

// upKey is the host label and the 32-byte hash.
export function upKey(host: string, hash: Uint8Array): ValStat<Uint8Array> {
  if (hash.byteLength !== hashBytes) return err(Status.InvalidParam);
  const [pre, st] = labelKey(host);
  if (st !== Status.Success || pre === undefined) return err(st);
  return ok(join([pre, hash]));
}

// readSeq reads one cursor key and its lastSeq.
export function readSeq(
  host: string,
  off: number,
  key: Uint8Array,
  val: Uint8Array,
): SeqRow | undefined {
  const realm = cutLabel(key, off);
  if (realm === undefined || val.byteLength !== 8) return undefined;
  if (key.byteLength !== realm.next + 4) return undefined;
  return {
    host,
    label: realm.text,
    index: readBE(key, realm.next),
    lastSeq: readTime(val, 0),
  };
}

// readDnKey splits a download key. Undefined means the key is the wrong shape.
export function readDnKey(key: Uint8Array): DnKey | undefined {
  const host = cutLabel(key, 0);
  if (host === undefined) return undefined;
  const realm = cutLabel(key, host.next);
  if (realm === undefined) return undefined;
  if (key.byteLength !== realm.next + 4 + 8) return undefined;
  return {
    host: host.text,
    label: realm.text,
    index: readBE(key, realm.next),
    seq: readTime(key, realm.next + 4),
  };
}
