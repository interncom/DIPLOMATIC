// Accounts is the catalog pager. One row per account, keyed by label.

import { Decoder, Encoder } from "../codec.ts";
import { hashBytes, Status } from "../consts.ts";
import { SEALED_MASTER_KEY_LEN } from "../seed.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { putU32, readU32 } from "./bytes.ts";
import { Btree } from "./btree.ts";
import { textPrefix } from "./indexes.ts";
import { openDb, type PageIO, Pager } from "./pager.ts";
import { PageSeal } from "./pageseal.ts";
import { spillPut, spillTake } from "./spill.ts";

// acctRootOff is the accounts tree root. acctGenOff is the commit count.
const acctRootOff = 0;
const acctGenOff = 4;

// nameMaxLen is the longest acct, data, or ents name, in bytes.
const nameMaxLen = 128;

// nonceMaxLen is the longest key-tag nonce, in bytes.
const nonceMaxLen = 64;

// saltMaxLen is the longest keyring salt, in bytes.
const saltMaxLen = 64;

// credMaxLen is the longest binding cred id, in bytes.
const credMaxLen = 1024;

// nickMaxLen is the longest binding nick, in bytes.
const nickMaxLen = 64;

// userMaxLen is the longest binding user id, in bytes.
const userMaxLen = 64;

// noteMaxLen is the longest attachment or OS name, in bytes.
const noteMaxLen = 32;

// transMaxLen is the longest transport name, in bytes.
const transMaxLen = 32;

// transMaxNum is the most transports one binding lists.
const transMaxNum = 8;

// ringMaxNum is the most bindings one keyring holds.
const ringMaxNum = 8;

// numMaxLen is the longest varint for a safe integer, in bytes.
const numMaxLen = 8;

const flagAcct = 1;
const flagData = 2;
const flagEnts = 4;
const flagTag = 8;
const flagRing = 16;

const flagUser = 1;
const flagNick = 2;
const flagUsed = 4;
const flagAtt = 8;
const flagTrans = 16;
const flagAaguid = 32;
const flagOs = 64;
const entryFlags = 127;

// RingEntry is one binding stored on an account row.
export type RingEntry = {
  sealed: Uint8Array;
  credId: Uint8Array;
  tag: Uint8Array;
  userId?: Uint8Array;
  nick?: string;
  enrolledAt: number;
  lastUsedAt?: number;
  attachment?: string;
  transports?: string[];
  aaguid?: Uint8Array;
  enrolledOs?: string;
};

// Ring is the on-device keyring stored on an account row.
export type Ring = {
  salt: Uint8Array;
  entries: RingEntry[];
};

// AcctRow is one catalog row. The label is the key.
export type AcctRow = {
  label: string;
  acct?: string;
  data?: string;
  ents?: string;
  nonce?: Uint8Array;
  fingerprint?: Uint8Array;
  ring?: Ring;
};

// Accounts maps an account label to its catalog row, in its own pager.
export class Accounts {
  // constructor opens the tree. commit is the count flush last wrote.
  private constructor(
    private pager: Pager,
    private tree: Btree,
    private commit: number,
  ) {}

  // create allocates an empty accounts tree.
  static create(io: PageIO, seal: PageSeal): ValStat<Accounts> {
    return openDb(io, seal, (pager) => {
      const [tree, st] = Btree.create(pager);
      if (st !== Status.Success || tree === undefined) return err(st);
      return ok(new Accounts(pager, tree, 0));
    });
  }

  // open returns the tree flush stored. A root of 0 is InvalidMessage.
  static open(io: PageIO, seal: PageSeal): ValStat<Accounts> {
    return openDb(io, seal, (pager) => {
      const meta = pager.meta();
      if (meta === undefined || meta.byteLength < acctGenOff + 4) {
        return err(Status.InvalidMessage);
      }
      const root = readU32(meta, acctRootOff);
      const gen = readU32(meta, acctGenOff);
      if (root === 0 || root >= pager.count) return err(Status.InvalidMessage);
      return ok(new Accounts(pager, Btree.open(pager, root), gen));
    });
  }

  // gen is the commit count flush last wrote. The first flush stores 1.
  gen(): number {
    return this.commit;
  }

  // put stores row under its label.
  put(row: AcctRow): Status {
    const [key, kst] = labelKey(row.label);
    if (kst !== Status.Success || key === undefined) return kst;
    const [raw, rst] = encodeAcct(row);
    if (rst !== Status.Success || raw === undefined) return rst;
    const [cell, cst] = spillPut(this.pager, raw, key.byteLength);
    if (cst !== Status.Success || cell === undefined) return cst;
    return this.tree.put(key, cell);
  }

  // get returns the row for label, or undefined when it is absent.
  get(label: string): ValStat<AcctRow | undefined> {
    const [key, kst] = labelKey(label);
    if (kst !== Status.Success || key === undefined) return err(kst);
    const [raw, st] = this.#load(key);
    if (st !== Status.Success) return err(st);
    if (raw === undefined) return ok(undefined);
    const [row, rst] = decodeAcct(label, raw);
    if (rst !== Status.Success) return err(rst);
    return ok(row);
  }

  // list returns every account row.
  list(): ValStat<AcctRow[]> {
    const out: AcctRow[] = [];
    let fail = Status.Success;
    const st = this.tree.scan(new Uint8Array(0), (key, cell) => {
      const [raw, rst] = spillTake(this.pager, cell);
      if (rst !== Status.Success || raw === undefined) {
        fail = rst;
        return false;
      }
      const label = readLabel(key);
      if (label === undefined) {
        fail = Status.InvalidMessage;
        return false;
      }
      const [row, dst] = decodeAcct(label, raw);
      if (dst !== Status.Success || row === undefined) {
        fail = dst;
        return false;
      }
      out.push(row);
      return true;
    });
    if (st !== Status.Success) return err(st);
    if (fail !== Status.Success) return err(fail);
    return ok(out);
  }

  // del removes label. A missing label is success.
  del(label: string): Status {
    const [key, kst] = labelKey(label);
    if (kst !== Status.Success || key === undefined) return kst;
    return this.tree.remove(key);
  }

  // wipe drops every account. Old pages stay allocated.
  wipe(): Status {
    const [tree, st] = Btree.create(this.pager);
    if (st !== Status.Success || tree === undefined) return st;
    this.tree = tree;
    return Status.Success;
  }

  // flush writes the root and the commit count, then syncs.
  flush(): Status {
    const meta = this.pager.meta();
    if (meta === undefined) return Status.DatabaseError;
    const gen = this.commit + 1;
    if (gen > 0xffffffff) return Status.DatabaseError;
    putU32(meta, acctRootOff, this.tree.root);
    putU32(meta, acctGenOff, gen);
    this.pager.dirty(0);
    const st = this.pager.flush();
    if (st !== Status.Success) return st;
    this.commit = gen;
    return Status.Success;
  }

  // close releases the pager file. flush first to keep dirty pages.
  close(): void {
    this.pager.close();
  }

  // load reads one spilled value.
  #load(key: Uint8Array): ValStat<Uint8Array | undefined> {
    const [cell, st] = this.tree.get(key);
    if (st !== Status.Success) return err(st);
    if (cell === undefined) return ok(undefined);
    return spillTake(this.pager, cell);
  }
}

// labelKey is the length byte and the label. Longer than 255 is VarLimitExceeded.
function labelKey(label: string): ValStat<Uint8Array> {
  const key = textPrefix(label);
  if (key === undefined) return err(Status.VarLimitExceeded);
  return ok(key);
}

// readLabel reads a length-prefixed label key.
function readLabel(key: Uint8Array): string | undefined {
  const n = key[0];
  if (n === undefined || key.byteLength !== 1 + n) return undefined;
  return new TextDecoder().decode(key.subarray(1));
}

// encodeAcct packs the fields other than the label.
function encodeAcct(row: AcctRow): ValStat<Uint8Array> {
  let flags = 0;
  if (row.acct !== undefined) flags |= flagAcct;
  if (row.data !== undefined) flags |= flagData;
  if (row.ents !== undefined) flags |= flagEnts;
  if (row.nonce !== undefined || row.fingerprint !== undefined) {
    flags |= flagTag;
  }
  if (row.ring !== undefined) flags |= flagRing;
  const enc = new Encoder();
  enc.writeBytes(Uint8Array.of(flags));
  if ((flags & flagAcct) !== 0 && row.acct !== undefined) {
    const st = enc.writeVarString(row.acct, nameMaxLen);
    if (st !== Status.Success) return err(st);
  }
  if ((flags & flagData) !== 0 && row.data !== undefined) {
    const st = enc.writeVarString(row.data, nameMaxLen);
    if (st !== Status.Success) return err(st);
  }
  if ((flags & flagEnts) !== 0 && row.ents !== undefined) {
    const st = enc.writeVarString(row.ents, nameMaxLen);
    if (st !== Status.Success) return err(st);
  }
  if ((flags & flagTag) !== 0) {
    const nonce = row.nonce;
    const fp = row.fingerprint;
    if (nonce === undefined || fp === undefined) {
      return err(Status.InvalidParam);
    }
    if (fp.byteLength !== hashBytes) return err(Status.InvalidParam);
    const st = enc.writeVarBytes(nonce, nonceMaxLen);
    if (st !== Status.Success) return err(st);
    enc.writeBytes(fp);
  }
  if ((flags & flagRing) !== 0 && row.ring !== undefined) {
    const st = encodeRing(enc, row.ring);
    if (st !== Status.Success) return err(st);
  }
  return ok(enc.result());
}

// encodeRing writes salt and each binding.
function encodeRing(enc: Encoder, ring: Ring): Status {
  if (ring.entries.length > ringMaxNum) return Status.VarLimitExceeded;
  const st = enc.writeVarBytes(ring.salt, saltMaxLen);
  if (st !== Status.Success) return st;
  const nst = enc.writeVarInt(ring.entries.length, 1);
  if (nst !== Status.Success) return nst;
  for (const e of ring.entries) {
    const est = encodeEntry(enc, e);
    if (est !== Status.Success) return est;
  }
  return Status.Success;
}

// encodeEntry writes one binding. sealed is 72 bytes and tag is 32.
function encodeEntry(enc: Encoder, e: RingEntry): Status {
  if (e.sealed.byteLength !== SEALED_MASTER_KEY_LEN) return Status.InvalidParam;
  if (e.tag.byteLength !== hashBytes) return Status.InvalidParam;
  if (!safe(e.enrolledAt)) return Status.InvalidParam;
  let flags = 0;
  if (e.userId !== undefined) flags |= flagUser;
  if (e.nick !== undefined) flags |= flagNick;
  if (e.lastUsedAt !== undefined) flags |= flagUsed;
  if (e.attachment !== undefined) flags |= flagAtt;
  if (e.transports !== undefined && e.transports.length > 0) flags |= flagTrans;
  if (e.aaguid !== undefined) flags |= flagAaguid;
  if (e.enrolledOs !== undefined) flags |= flagOs;
  enc.writeBytes(e.sealed);
  const cst = enc.writeVarBytes(e.credId, credMaxLen);
  if (cst !== Status.Success) return cst;
  enc.writeBytes(e.tag);
  const tst = enc.writeVarInt(e.enrolledAt, numMaxLen);
  if (tst !== Status.Success) return tst;
  enc.writeBytes(Uint8Array.of(flags));
  if ((flags & flagUser) !== 0 && e.userId !== undefined) {
    const st = enc.writeVarBytes(e.userId, userMaxLen);
    if (st !== Status.Success) return st;
  }
  if ((flags & flagNick) !== 0 && e.nick !== undefined) {
    const st = enc.writeVarString(e.nick, nickMaxLen);
    if (st !== Status.Success) return st;
  }
  if ((flags & flagUsed) !== 0 && e.lastUsedAt !== undefined) {
    if (!safe(e.lastUsedAt)) return Status.InvalidParam;
    const st = enc.writeVarInt(e.lastUsedAt, numMaxLen);
    if (st !== Status.Success) return st;
  }
  if ((flags & flagAtt) !== 0 && e.attachment !== undefined) {
    const st = enc.writeVarString(e.attachment, noteMaxLen);
    if (st !== Status.Success) return st;
  }
  if ((flags & flagTrans) !== 0 && e.transports !== undefined) {
    if (e.transports.length > transMaxNum) return Status.VarLimitExceeded;
    const st = enc.writeVarInt(e.transports.length, 1);
    if (st !== Status.Success) return st;
    for (const t of e.transports) {
      const tst = enc.writeVarString(t, transMaxLen);
      if (tst !== Status.Success) return tst;
    }
  }
  if ((flags & flagAaguid) !== 0 && e.aaguid !== undefined) {
    if (e.aaguid.byteLength !== 16) return Status.InvalidParam;
    enc.writeBytes(e.aaguid);
  }
  if ((flags & flagOs) !== 0 && e.enrolledOs !== undefined) {
    const st = enc.writeVarString(e.enrolledOs, noteMaxLen);
    if (st !== Status.Success) return st;
  }
  return Status.Success;
}

// decodeAcct reads a row whose key is label.
function decodeAcct(label: string, raw: Uint8Array): ValStat<AcctRow> {
  const dec = new Decoder(raw);
  const [flagB, fst] = dec.readBytes(1);
  if (fst !== Status.Success || flagB === undefined) return err(fst);
  const flags = flagB[0] ?? 0;
  if ((flags & ~31) !== 0) return err(Status.InvalidMessage);
  const row: AcctRow = { label };
  if ((flags & flagAcct) !== 0) {
    const [s, st] = dec.readVarString(nameMaxLen);
    if (st !== Status.Success || s === undefined) return err(st);
    row.acct = s;
  }
  if ((flags & flagData) !== 0) {
    const [s, st] = dec.readVarString(nameMaxLen);
    if (st !== Status.Success || s === undefined) return err(st);
    row.data = s;
  }
  if ((flags & flagEnts) !== 0) {
    const [s, st] = dec.readVarString(nameMaxLen);
    if (st !== Status.Success || s === undefined) return err(st);
    row.ents = s;
  }
  if ((flags & flagTag) !== 0) {
    const [nonce, nst] = dec.readVarBytes(nonceMaxLen);
    if (nst !== Status.Success || nonce === undefined) return err(nst);
    const [fp, pst] = dec.readBytes(hashBytes);
    if (pst !== Status.Success || fp === undefined) return err(pst);
    row.nonce = nonce;
    row.fingerprint = fp;
  }
  if ((flags & flagRing) !== 0) {
    const [ring, st] = decodeRing(dec);
    if (st !== Status.Success || ring === undefined) return err(st);
    row.ring = ring;
  }
  if (!dec.done()) return err(Status.InvalidMessage);
  return ok(row);
}

// decodeRing reads salt and the binding list.
function decodeRing(dec: Decoder): ValStat<Ring> {
  const [salt, sst] = dec.readVarBytes(saltMaxLen);
  if (sst !== Status.Success || salt === undefined) return err(sst);
  const [n, nst] = dec.readVarInt(1);
  if (nst !== Status.Success || n === undefined) return err(nst);
  if (n < 0 || n > ringMaxNum) return err(Status.VarLimitExceeded);
  const entries: RingEntry[] = [];
  for (let i = 0; i < n; i++) {
    const [e, st] = decodeEntry(dec);
    if (st !== Status.Success || e === undefined) return err(st);
    entries.push(e);
  }
  return ok({ salt, entries });
}

// decodeEntry reads one binding.
function decodeEntry(dec: Decoder): ValStat<RingEntry> {
  const [sealed, sst] = dec.readBytes(SEALED_MASTER_KEY_LEN);
  if (sst !== Status.Success || sealed === undefined) return err(sst);
  const [credId, cst] = dec.readVarBytes(credMaxLen);
  if (cst !== Status.Success || credId === undefined) return err(cst);
  const [tag, tst] = dec.readBytes(hashBytes);
  if (tst !== Status.Success || tag === undefined) return err(tst);
  const [enrolledAt, est] = dec.readVarInt(numMaxLen);
  if (est !== Status.Success || enrolledAt === undefined) return err(est);
  if (!safe(enrolledAt)) return err(Status.InvalidMessage);
  const [flagB, fst] = dec.readBytes(1);
  if (fst !== Status.Success || flagB === undefined) return err(fst);
  const flags = flagB[0] ?? 0;
  if ((flags & ~entryFlags) !== 0) return err(Status.InvalidMessage);
  const e: RingEntry = { sealed, credId, tag, enrolledAt };
  if ((flags & flagUser) !== 0) {
    const [b, st] = dec.readVarBytes(userMaxLen);
    if (st !== Status.Success || b === undefined) return err(st);
    e.userId = b;
  }
  if ((flags & flagNick) !== 0) {
    const [s, st] = dec.readVarString(nickMaxLen);
    if (st !== Status.Success || s === undefined) return err(st);
    e.nick = s;
  }
  if ((flags & flagUsed) !== 0) {
    const [n, st] = dec.readVarInt(numMaxLen);
    if (st !== Status.Success || n === undefined) return err(st);
    if (!safe(n)) return err(Status.InvalidMessage);
    e.lastUsedAt = n;
  }
  if ((flags & flagAtt) !== 0) {
    const [s, st] = dec.readVarString(noteMaxLen);
    if (st !== Status.Success || s === undefined) return err(st);
    e.attachment = s;
  }
  if ((flags & flagTrans) !== 0) {
    const [n, st] = dec.readVarInt(1);
    if (st !== Status.Success || n === undefined) return err(st);
    if (n < 0 || n > transMaxNum) return err(Status.VarLimitExceeded);
    const transports: string[] = [];
    for (let i = 0; i < n; i++) {
      const [s, sst] = dec.readVarString(transMaxLen);
      if (sst !== Status.Success || s === undefined) return err(sst);
      transports.push(s);
    }
    e.transports = transports;
  }
  if ((flags & flagAaguid) !== 0) {
    const [b, st] = dec.readBytes(16);
    if (st !== Status.Success || b === undefined) return err(st);
    e.aaguid = b;
  }
  if ((flags & flagOs) !== 0) {
    const [s, st] = dec.readVarString(noteMaxLen);
    if (st !== Status.Success || s === undefined) return err(st);
    e.enrolledOs = s;
  }
  return ok(e);
}

// safe means a non-negative integer varint can hold n.
function safe(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}
