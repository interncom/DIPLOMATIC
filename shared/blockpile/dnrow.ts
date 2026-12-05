// dnrow encodes one queued download. The host, realm, and seq are the key.

import { Decoder, Encoder } from "../codec.ts";
import { hashBytes, Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { type DnKey, eidMaxLen, numMaxLen, safe, typMaxLen } from "./tabkey.ts";

// headEncMaxLen is the longest encoded download head, in bytes.
const headEncMaxLen = 65_536;

// kdmMaxLen is the longest download kdm, in bytes.
const kdmMaxLen = 64;

const flagHsh = 1;
const flagEnc = 2;
const flagEncHsh = 4;

// DnRow is one queued download. label and index are the realm. Omit both for the default.
export type DnRow = {
  host: string;
  seq: number;
  kdm: Uint8Array;
  eid: Uint8Array;
  off: number;
  ctr: number;
  typ: string;
  len: number;
  hsh?: Uint8Array;
  headEnc?: Uint8Array;
  headEncHash?: Uint8Array;
  label?: string;
  index?: number;
};

// encodeDn packs the download fields that are not in the key.
export function encodeDn(row: DnRow): ValStat<Uint8Array> {
  if (row.eid.byteLength < 1 || row.eid.byteLength > eidMaxLen) {
    return err(Status.InvalidParam);
  }
  if (!safe(row.off) || !safe(row.ctr) || !safe(row.len)) {
    return err(Status.InvalidParam);
  }
  if (row.hsh !== undefined && row.hsh.byteLength !== hashBytes) {
    return err(Status.InvalidParam);
  }
  if (
    row.headEncHash !== undefined && row.headEncHash.byteLength !== hashBytes
  ) {
    return err(Status.InvalidParam);
  }
  let flags = 0;
  if (row.hsh !== undefined) flags |= flagHsh;
  if (row.headEnc !== undefined) flags |= flagEnc;
  if (row.headEncHash !== undefined) flags |= flagEncHsh;
  const enc = new Encoder();
  enc.writeBytes(Uint8Array.of(flags));
  let st = enc.writeVarBytes(row.kdm, kdmMaxLen);
  if (st !== Status.Success) return err(st);
  st = enc.writeVarBytes(row.eid, eidMaxLen);
  if (st !== Status.Success) return err(st);
  st = enc.writeVarInt(row.off, numMaxLen);
  if (st !== Status.Success) return err(st);
  st = enc.writeVarInt(row.ctr, numMaxLen);
  if (st !== Status.Success) return err(st);
  st = enc.writeVarInt(row.len, numMaxLen);
  if (st !== Status.Success) return err(st);
  st = enc.writeVarString(row.typ, typMaxLen);
  if (st !== Status.Success) return err(st);
  if (row.hsh !== undefined) enc.writeBytes(row.hsh);
  if (row.headEnc !== undefined) {
    st = enc.writeVarBytes(row.headEnc, headEncMaxLen);
    if (st !== Status.Success) return err(st);
  }
  if (row.headEncHash !== undefined) enc.writeBytes(row.headEncHash);
  return ok(enc.result());
}

// decodeDn reads a download value and joins the key fields.
export function decodeDn(key: DnKey, raw: Uint8Array): ValStat<DnRow> {
  const dec = new Decoder(raw);
  const [flagB, fst] = dec.readBytes(1);
  if (fst !== Status.Success || flagB === undefined) return err(fst);
  const flags = flagB[0] ?? 0;
  if ((flags & ~7) !== 0) return err(Status.InvalidMessage);
  const [kdm, kst] = dec.readVarBytes(kdmMaxLen);
  if (kst !== Status.Success || kdm === undefined) return err(kst);
  const [eid, est] = dec.readVarBytes(eidMaxLen);
  if (est !== Status.Success || eid === undefined || eid.byteLength < 1) {
    return err(est === Status.Success ? Status.InvalidMessage : est);
  }
  const [off, ost] = dec.readVarInt(numMaxLen);
  if (ost !== Status.Success || off === undefined || !safe(off)) {
    return err(ost === Status.Success ? Status.InvalidMessage : ost);
  }
  const [ctr, cst] = dec.readVarInt(numMaxLen);
  if (cst !== Status.Success || ctr === undefined || !safe(ctr)) {
    return err(cst === Status.Success ? Status.InvalidMessage : cst);
  }
  const [len, lst] = dec.readVarInt(numMaxLen);
  if (lst !== Status.Success || len === undefined || !safe(len)) {
    return err(lst === Status.Success ? Status.InvalidMessage : lst);
  }
  const [typ, tst] = dec.readVarString(typMaxLen);
  if (tst !== Status.Success || typ === undefined) return err(tst);
  const row: DnRow = {
    host: key.host,
    seq: key.seq,
    kdm,
    eid,
    off,
    ctr,
    typ,
    len,
  };
  if (key.label !== "" || key.index !== 0) {
    row.label = key.label;
    row.index = key.index;
  }
  if ((flags & flagHsh) !== 0) {
    const [hsh, st] = dec.readBytes(hashBytes);
    if (st !== Status.Success || hsh === undefined) return err(st);
    row.hsh = hsh;
  }
  if ((flags & flagEnc) !== 0) {
    const [head, st] = dec.readVarBytes(headEncMaxLen);
    if (st !== Status.Success || head === undefined) return err(st);
    row.headEnc = head;
  }
  if ((flags & flagEncHsh) !== 0) {
    const [hsh, st] = dec.readBytes(hashBytes);
    if (st !== Status.Success || hsh === undefined) return err(st);
    row.headEncHash = hsh;
  }
  if (!dec.done()) return err(Status.InvalidMessage);
  return ok(row);
}
