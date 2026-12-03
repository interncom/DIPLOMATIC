// Encodes an ent body, and the full ent stored in one block entry.

import { Decoder, Encoder, encodeStruct, ICodecStruct } from "../codec.ts";
import { clkBytes, Status } from "../consts.ts";
import { EntityID, IMsgEntBody } from "../types.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { eidCodec, makeEID } from "./eid.ts";

// entStrMaxLen is the longest type, tag, or realm string, in UTF-8 bytes.
const entStrMaxLen = 10_000;

// entTagMaxNum is the most tags one stored ent holds.
const entTagMaxNum = 255;

// entEidMaxLen is the longest eid, in bytes.
const entEidMaxLen = 64;

// entCtrMaxBytes is the longest counter varint. A u32 fits in five bytes.
const entCtrMaxBytes = 5;

// entTagCountMaxBytes is the longest tag-count varint. 255 fits in two bytes.
const entTagCountMaxBytes = 2;

const empty = new Uint8Array(0);

// Ordered ent body: pid varbytes, tag count, var-strings, raw body.
export const entCodec: ICodecStruct<IMsgEntBody<Uint8Array>> = {
  encode(enc, ent) {
    if (ent.body !== undefined && !(ent.body instanceof Uint8Array)) {
      return Status.InvalidParam;
    }
    const s1 = enc.writeVarBytes(ent.pid ?? empty);
    if (s1 !== Status.Success) return s1;
    const s2 = enc.writeVarStrings(ent.tags ?? []);
    if (s2 !== Status.Success) return s2;
    if (ent.body !== undefined && ent.body.length > 0) {
      enc.writeBytes(ent.body);
    }
    return Status.Success;
  },
  decode(dec) {
    const [pidBytes, s1] = dec.readVarBytes();
    if (s1 !== Status.Success) return err(s1);
    let pid: EntityID | undefined;
    if (pidBytes.length > 0) {
      const inner = new Decoder(pidBytes);
      const [parsed, sp] = inner.readStruct(eidCodec);
      if (sp !== Status.Success) return err(sp);
      if (!inner.done()) return err(Status.InvalidMessage);
      const [eid, se] = makeEID(parsed);
      if (se !== Status.Success) return err(se);
      pid = eid;
    }
    const [tags, s2] = dec.readVarStrings();
    if (s2 !== Status.Success) return err(s2);
    const rest = dec.readRest();
    const ent: IMsgEntBody<Uint8Array> = {};
    if (pid !== undefined) ent.pid = pid;
    if (tags.length > 0) ent.tags = tags;
    if (rest.length > 0) ent.body = rest;
    return ok(ent);
  },
};

// Packs pid, tags, and body into one message body.
export function encodeEnt(
  ent: IMsgEntBody<Uint8Array>,
): ValStat<Uint8Array> {
  return encodeStruct(entCodec, ent);
}

// IEntRecord is one ent packed into a block entry. crd and upd are milliseconds.
export interface IEntRecord {
  eid: EntityID;
  crd: number;
  upd: number;
  ctr: number;
  typ: string;
  pid?: EntityID;
  tags?: string[];
  rlm?: string;
  body?: Uint8Array;
}

// entRowCodec reads and writes one stored ent.
// The order is eid, crd, upd, ctr, typ, pid, tags, rlm, then the body.
// An empty pid, tag list, rlm, or body is omitted on decode.
export const entRowCodec: ICodecStruct<IEntRecord> = {
  encode(enc, ent) {
    if (typeof ent.typ !== "string") return Status.InvalidParam;
    if (ent.body !== undefined && !(ent.body instanceof Uint8Array)) {
      return Status.InvalidParam;
    }
    if (!Number.isInteger(ent.ctr) || ent.ctr < 0 || ent.ctr > 0xffffffff) {
      return Status.InvalidParam;
    }
    const tags = ent.tags ?? [];
    if (tags.length > entTagMaxNum) return Status.VarLimitExceeded;

    // eid, created at, updated at, and the counter.
    const sEid = enc.writeVarBytes(ent.eid, entEidMaxLen);
    if (sEid !== Status.Success) return sEid;
    const sCrd = writeClk(enc, ent.crd);
    if (sCrd !== Status.Success) return sCrd;
    const sUpd = writeClk(enc, ent.upd);
    if (sUpd !== Status.Success) return sUpd;
    const sCtr = enc.writeVarInt(ent.ctr, entCtrMaxBytes);
    if (sCtr !== Status.Success) return sCtr;

    // Type, parent, tags, and realm. An absent parent or realm is empty.
    const sTyp = enc.writeVarString(ent.typ, entStrMaxLen);
    if (sTyp !== Status.Success) return sTyp;
    const sPid = enc.writeVarBytes(ent.pid ?? empty, entEidMaxLen);
    if (sPid !== Status.Success) return sPid;
    const sN = enc.writeVarInt(tags.length, entTagCountMaxBytes);
    if (sN !== Status.Success) return sN;
    for (const tag of tags) {
      if (typeof tag !== "string") return Status.InvalidParam;
      const sTag = enc.writeVarString(tag, entStrMaxLen);
      if (sTag !== Status.Success) return sTag;
    }
    const sRlm = enc.writeVarString(ent.rlm ?? "", entStrMaxLen);
    if (sRlm !== Status.Success) return sRlm;

    // The application bytes follow, with no length of their own.
    if (ent.body !== undefined && ent.body.byteLength > 0) {
      enc.writeBytes(ent.body);
    }
    return Status.Success;
  },

  decode(dec) {
    const [eidBytes, sEid] = dec.readVarBytes(entEidMaxLen);
    if (sEid !== Status.Success) return err(sEid);
    const [eid, eidSt] = readEid(eidBytes);
    if (eidSt !== Status.Success) return err(eidSt);

    const [crd, sCrd] = readClk(dec);
    if (sCrd !== Status.Success) return err(sCrd);
    const [upd, sUpd] = readClk(dec);
    if (sUpd !== Status.Success) return err(sUpd);
    const [ctr, sCtr] = dec.readVarInt(entCtrMaxBytes);
    if (sCtr !== Status.Success) return err(sCtr);
    if (!Number.isInteger(ctr) || ctr < 0 || ctr > 0xffffffff) {
      return err(Status.InvalidMessage);
    }

    const [typ, sTyp] = dec.readVarString(entStrMaxLen);
    if (sTyp !== Status.Success) return err(sTyp);
    const [pidBytes, sPid] = dec.readVarBytes(entEidMaxLen);
    if (sPid !== Status.Success) return err(sPid);
    let pid: EntityID | undefined;
    if (pidBytes.byteLength > 0) {
      const [parsed, sp] = readEid(pidBytes);
      if (sp !== Status.Success) return err(sp);
      pid = parsed;
    }

    const [n, sN] = dec.readVarInt(entTagCountMaxBytes);
    if (sN !== Status.Success) return err(sN);
    if (!Number.isInteger(n) || n < 0 || n > entTagMaxNum) {
      return err(Status.InvalidMessage);
    }
    const tags: string[] = [];
    for (let i = 0; i < n; i++) {
      const [tag, sTag] = dec.readVarString(entStrMaxLen);
      if (sTag !== Status.Success) return err(sTag);
      tags.push(tag);
    }

    const [rlm, sRlm] = dec.readVarString(entStrMaxLen);
    if (sRlm !== Status.Success) return err(sRlm);
    const rest = dec.readRest();
    const row: IEntRecord = { eid, crd, upd, ctr, typ };
    if (pid !== undefined) row.pid = pid;
    if (tags.length > 0) row.tags = tags;
    if (rlm.length > 0) row.rlm = rlm;
    if (rest.byteLength > 0) row.body = rest;
    return ok(row);
  },
};

// encodeEntRow packs one ent for a block entry.
export function encodeEntRow(ent: IEntRecord): ValStat<Uint8Array> {
  return encodeStruct(entRowCodec, ent);
}

// writeClk writes n milliseconds. A value that is not a safe integer is InvalidParam.
function writeClk(enc: Encoder, n: number): Status {
  if (!Number.isSafeInteger(n) || n < 0) return Status.InvalidParam;
  return enc.writeVarInt(n, clkBytes);
}

// readClk reads a millisecond count.
function readClk(dec: Decoder): ValStat<number> {
  const [n, st] = dec.readVarInt(clkBytes);
  if (st !== Status.Success) return err(st);
  if (!Number.isSafeInteger(n) || n < 0) return err(Status.InvalidMessage);
  return ok(n);
}

// readEid checks that bytes are one canonical eid.
function readEid(bytes: Uint8Array): ValStat<EntityID> {
  const inner = new Decoder(bytes);
  const [parsed, sp] = inner.readStruct(eidCodec);
  if (sp !== Status.Success) return err(sp);
  if (parsed === undefined || !inner.done()) return err(Status.InvalidMessage);
  const [eid, se] = makeEID(parsed);
  if (se !== Status.Success) return err(se);
  if (eid === undefined || eid.byteLength !== bytes.byteLength) {
    return err(Status.InvalidMessage);
  }
  for (let i = 0; i < eid.byteLength; i++) {
    if (eid[i] !== bytes[i]) return err(Status.InvalidMessage);
  }
  return ok(eid);
}
