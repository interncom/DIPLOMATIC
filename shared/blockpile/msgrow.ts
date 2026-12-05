// msgrow encodes an archived message and the keys that point at its row id.

import { Decoder, Encoder } from "../codec.ts";
import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { putBE } from "./bytes.ts";
import { prefixEnd } from "./indexes.ts";
import { spillMaxLen } from "./spill.ts";
import {
  be32,
  be64,
  eidMaxLen,
  join,
  numMaxLen,
  safe,
  typMaxLen,
  u32ok,
} from "./tabkey.ts";

// apldPending is the archive letter f. apldApplied is t. apldError is e.
export const apldPending = 0x66;
export const apldApplied = 0x74;
export const apldError = 0x65;

// rlmMaxLen is the longest realm label stored on a message, in bytes.
const rlmMaxLen = 255;

// errMaxLen is the longest status varint, in bytes.
const errMaxLen = 5;

const flagTyp = 1;
const flagBody = 2;
const flagErr = 4;
const flagRlm = 8;
const msgFlags = 15;

// MsgRow is one archived message. The hash is stored ahead of these bytes.
export type MsgRow = {
  eid: Uint8Array;
  off: number;
  ctr: number;
  typ: string;
  body?: Uint8Array;
  apld: number;
  err?: number;
  rlm?: string;
};

// MsgHit is a hash and the row it names.
export type MsgHit = { hash: Uint8Array; row: MsgRow };

// ListMsgsOpts selects an apld letter and whether the body is copied out.
export type ListMsgsOpts = { apld?: number; body?: boolean };

// isApld means n is one of the three archive letters.
export function isApld(n: number): boolean {
  return n === apldPending || n === apldApplied || n === apldError;
}

// eidPre is the length byte and the eid.
export function eidPre(eid: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + eid.byteLength);
  out[0] = eid.byteLength;
  out.set(eid, 1);
  return out;
}

// eidEnd is the first key after every eid-index key for that eid.
export function eidEnd(pre: Uint8Array): Uint8Array {
  const end = prefixEnd(pre);
  if (end !== undefined) return end;
  const out = new Uint8Array(pre.byteLength + 21);
  out.set(pre, 0);
  out.fill(0xff, pre.byteLength);
  return out;
}

// eidKey orders eid, then ctr, then off, then the row id.
export function eidKey(row: MsgRow, rowId: number): ValStat<Uint8Array> {
  if (row.eid.byteLength < 1 || row.eid.byteLength > eidMaxLen) {
    return err(Status.InvalidParam);
  }
  if (!safe(row.ctr) || !safe(row.off) || !u32ok(rowId)) {
    return err(Status.InvalidParam);
  }
  return ok(join([eidPre(row.eid), be64(row.ctr), be64(row.off), be32(rowId)]));
}

// apldKey is the apld letter and the row id.
export function apldKey(apld: number, rowId: number): Uint8Array {
  const out = new Uint8Array(5);
  out[0] = apld;
  putBE(out, 1, rowId);
  return out;
}

// stripBody returns row without its body.
export function stripBody(row: MsgRow): MsgRow {
  const next: MsgRow = {
    eid: row.eid,
    off: row.off,
    ctr: row.ctr,
    typ: row.typ,
    apld: row.apld,
  };
  if (row.err !== undefined) next.err = row.err;
  if (row.rlm !== undefined) next.rlm = row.rlm;
  return next;
}

// encodeMsg packs a message. The hash is not in the value.
export function encodeMsg(row: MsgRow): ValStat<Uint8Array> {
  if (!isApld(row.apld)) return err(Status.InvalidParam);
  if (row.eid.byteLength < 1 || row.eid.byteLength > eidMaxLen) {
    return err(Status.InvalidParam);
  }
  if (!safe(row.off) || !safe(row.ctr)) return err(Status.InvalidParam);
  if (row.body !== undefined && row.body.byteLength > spillMaxLen) {
    return err(Status.VarLimitExceeded);
  }
  if (row.err !== undefined && !safe(row.err)) return err(Status.InvalidParam);
  let flags = 0;
  if (row.typ.length > 0) flags |= flagTyp;
  if (row.body !== undefined && row.body.byteLength > 0) flags |= flagBody;
  if (row.apld === apldError && row.err !== undefined) flags |= flagErr;
  if (row.rlm !== undefined && row.rlm.length > 0) flags |= flagRlm;
  const enc = new Encoder();
  enc.writeBytes(Uint8Array.of(row.apld, flags));
  let st = enc.writeVarBytes(row.eid, eidMaxLen);
  if (st !== Status.Success) return err(st);
  st = enc.writeVarInt(row.off, numMaxLen);
  if (st !== Status.Success) return err(st);
  st = enc.writeVarInt(row.ctr, numMaxLen);
  if (st !== Status.Success) return err(st);
  if ((flags & flagTyp) !== 0) {
    st = enc.writeVarString(row.typ, typMaxLen);
    if (st !== Status.Success) return err(st);
  }
  if ((flags & flagBody) !== 0 && row.body !== undefined) {
    st = enc.writeVarBytes(row.body, spillMaxLen);
    if (st !== Status.Success) return err(st);
  }
  if ((flags & flagErr) !== 0 && row.err !== undefined) {
    st = enc.writeVarInt(row.err, errMaxLen);
    if (st !== Status.Success) return err(st);
  }
  if ((flags & flagRlm) !== 0 && row.rlm !== undefined) {
    st = enc.writeVarString(row.rlm, rlmMaxLen);
    if (st !== Status.Success) return err(st);
  }
  return ok(enc.result());
}

// decodeMsg reads a message value.
export function decodeMsg(raw: Uint8Array): ValStat<MsgRow> {
  const dec = new Decoder(raw);
  const [head, hst] = dec.readBytes(2);
  if (hst !== Status.Success || head === undefined) return err(hst);
  const apld = head[0] ?? 0;
  const flags = head[1] ?? 0;
  if (!isApld(apld) || (flags & ~msgFlags) !== 0) {
    return err(Status.InvalidMessage);
  }
  const [eid, est] = dec.readVarBytes(eidMaxLen);
  if (est !== Status.Success || eid === undefined) return err(est);
  if (eid.byteLength < 1) return err(Status.InvalidMessage);
  const [off, ost] = dec.readVarInt(numMaxLen);
  if (ost !== Status.Success || off === undefined || !safe(off)) {
    return err(ost === Status.Success ? Status.InvalidMessage : ost);
  }
  const [ctr, cst] = dec.readVarInt(numMaxLen);
  if (cst !== Status.Success || ctr === undefined || !safe(ctr)) {
    return err(cst === Status.Success ? Status.InvalidMessage : cst);
  }
  const row: MsgRow = { eid, off, ctr, typ: "", apld };
  if ((flags & flagTyp) !== 0) {
    const [typ, st] = dec.readVarString(typMaxLen);
    if (st !== Status.Success || typ === undefined) return err(st);
    row.typ = typ;
  }
  if ((flags & flagBody) !== 0) {
    const [body, st] = dec.readVarBytes(spillMaxLen);
    if (st !== Status.Success || body === undefined) return err(st);
    row.body = body;
  }
  if ((flags & flagErr) !== 0) {
    const [code, st] = dec.readVarInt(errMaxLen);
    if (st !== Status.Success || code === undefined || !safe(code)) {
      return err(st === Status.Success ? Status.InvalidMessage : st);
    }
    row.err = code;
  }
  if ((flags & flagRlm) !== 0) {
    const [rlm, st] = dec.readVarString(rlmMaxLen);
    if (st !== Status.Success || rlm === undefined) return err(st);
    row.rlm = rlm;
  }
  if (!dec.done()) return err(Status.InvalidMessage);
  return ok(row);
}
