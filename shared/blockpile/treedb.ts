// TreeDB stores ents in one pager, ordered by row id, with eid, type, and tag indexes.

import { Decoder } from "../codec.ts";
import { encodeEntRow, entRowCodec, IEntRecord } from "../codecs/ent.ts";
import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { putU32, readU32 } from "./bytes.ts";
import { Btree } from "./btree.ts";
import { Pager } from "./pager.ts";
import { Ent } from "./piledb.ts";

// maxKey is the longest order key, in bytes. btree rejects a longer key.
const maxKey = 1024;

// emptyVal is the order-tree value. The row tree holds the ent.
const emptyVal = new Uint8Array(0);

const utf8 = new TextEncoder();
const keyBuf = new Uint8Array(maxKey);
const rowKey = new Uint8Array(4);

// TreeDB is the row tree plus eid, type, and tag indexes, in one pager.
export class TreeDB {
  #pager: Pager;
  #row: Btree;
  #eid: Btree;
  #typ: Btree;
  #tag: Btree;
  // next is the next autoint row id. The first row is 1.
  #next: number;
  // pres means the order-key prefix of a type or tag already indexed.
  #pres = new Map<string, Uint8Array>();

  // constructor opens the four trees. create and open are the public entries.
  private constructor(
    pager: Pager,
    row: Btree,
    eid: Btree,
    typ: Btree,
    tag: Btree,
    next: number,
  ) {
    this.#pager = pager;
    this.#row = row;
    this.#eid = eid;
    this.#typ = typ;
    this.#tag = tag;
    this.#next = next;
  }

  // create allocates an empty row tree and empty eid, type, and tag indexes.
  static create(pager: Pager): ValStat<TreeDB> {
    const [row, rs] = Btree.create(pager);
    if (rs !== Status.Success || row === undefined) return err(rs);
    const [eid, es] = Btree.create(pager);
    if (es !== Status.Success || eid === undefined) return err(es);
    const [typ, ts] = Btree.create(pager);
    if (ts !== Status.Success || typ === undefined) return err(ts);
    const [tag, gs] = Btree.create(pager);
    if (gs !== Status.Success || tag === undefined) return err(gs);
    return ok(new TreeDB(pager, row, eid, typ, tag, 1));
  }

  // open returns the trees whose roots were stored by flush.
  static open(pager: Pager): ValStat<TreeDB> {
    const meta = pager.meta();
    if (meta === undefined || meta.byteLength < 20) {
      return err(Status.InvalidMessage);
    }
    return ok(
      new TreeDB(
        pager,
        Btree.open(pager, readU32(meta, 0)),
        Btree.open(pager, readU32(meta, 4)),
        Btree.open(pager, readU32(meta, 8)),
        Btree.open(pager, readU32(meta, 12)),
        readU32(meta, 16),
      ),
    );
  }

  // put stores row under the next row id, or the row id already indexed for its eid.
  put(row: IEntRecord): Status {
    const [raw, st] = encodeEntRow(row);
    if (st !== Status.Success) return st;
    if (raw === undefined) return Status.DatabaseError;
    const [idRaw, ist] = this.#eid.get(row.eid);
    if (ist !== Status.Success) return ist;

    // A new eid appends. A known eid keeps its row id and drops the old time keys.
    let rowId: number;
    if (idRaw === undefined) {
      rowId = this.#next;
      if (rowId > 0xffffffff) return Status.DatabaseError;
      this.#next = rowId + 1;
      putBE(rowKey, 0, rowId);
      const rst = this.#row.put(rowKey, raw, true);
      if (rst !== Status.Success) return rst;
      const est = this.#eid.put(row.eid, rowKey);
      if (est !== Status.Success) return est;
      return this.#indexRow(row, rowId);
    }
    if (idRaw.byteLength !== 4) return Status.InvalidMessage;
    rowId = readBE(idRaw, 0);
    putBE(rowKey, 0, rowId);
    const [oldRaw, ost] = this.#row.get(rowKey);
    if (ost !== Status.Success) return ost;
    if (oldRaw === undefined) return Status.DatabaseError;
    const [old, dst] = new Decoder(oldRaw).readStruct(entRowCodec);
    if (dst !== Status.Success) return dst;
    if (old === undefined) return Status.DatabaseError;
    const pst = this.#row.put(rowKey, raw, true);
    if (pst !== Status.Success) return pst;
    const ust = this.#unindex(old, rowId);
    if (ust !== Status.Success) return ust;
    return this.#indexRow(row, rowId);
  }

  // get returns the ent for eid, or undefined when the eid is absent.
  get(eid: Uint8Array): ValStat<Ent | undefined> {
    const [idRaw, st] = this.#eid.get(eid);
    if (st !== Status.Success) return err(st);
    if (idRaw === undefined) return ok(undefined);
    if (idRaw.byteLength !== 4) return err(Status.InvalidMessage);
    return this.#at(readBE(idRaw, 0));
  }

  // byType returns the n newest ents of typ.
  byType(typ: string, n: number): ValStat<Ent[]> {
    return this.#top(this.#typ, typ, n);
  }

  // byTag returns the n newest ents that carry tag.
  byTag(tag: string, n: number): ValStat<Ent[]> {
    return this.#top(this.#tag, tag, n);
  }

  // flush stores the four roots, the next row id, and writes dirty pages.
  flush(): Status {
    const meta = this.#pager.meta();
    if (meta === undefined) return Status.DatabaseError;
    putU32(meta, 0, this.#row.root);
    putU32(meta, 4, this.#eid.root);
    putU32(meta, 8, this.#typ.root);
    putU32(meta, 12, this.#tag.root);
    putU32(meta, 16, this.#next);
    this.#pager.dirty(0);
    return this.#pager.flush();
  }

  // close releases the pager file. flush first to keep dirty pages.
  close(): void {
    this.#pager.close();
  }

  // at reads the ent stored at rowId.
  #at(rowId: number): ValStat<Ent | undefined> {
    putBE(rowKey, 0, rowId);
    const [raw, st] = this.#row.get(rowKey);
    if (st !== Status.Success) return err(st);
    if (raw === undefined) return ok(undefined);
    const [row, rst] = new Decoder(raw).readStruct(entRowCodec);
    if (rst !== Status.Success) return err(rst);
    if (row === undefined) return err(Status.DatabaseError);
    return ok(entOf(row));
  }

  // unindex drops the type and tag entries for a row that is being replaced.
  #unindex(row: IEntRecord, rowId: number): Status {
    if (row.typ.length > 0) {
      const st = this.#drop(this.#typ, row.typ, row.upd, rowId);
      if (st !== Status.Success) return st;
    }
    if (row.tags === undefined) return Status.Success;
    for (const tag of row.tags) {
      const st = this.#drop(this.#tag, tag, row.upd, rowId);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  }

  // indexRow inserts the type and each tag. An empty type is a tombstone and is skipped.
  #indexRow(row: IEntRecord, rowId: number): Status {
    if (row.typ.length > 0) {
      const st = this.#index(this.#typ, row.typ, row.upd, rowId);
      if (st !== Status.Success) return st;
    }
    if (row.tags === undefined) return Status.Success;
    for (const tag of row.tags) {
      const st = this.#index(this.#tag, tag, row.upd, rowId);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  }

  // drop removes one order key. A missing key is success.
  #drop(index: Btree, text: string, upd: number, rowId: number): Status {
    const pre = this.#prefix(text);
    if (pre === undefined) return Status.VarLimitExceeded;
    const key = orderKey(pre, upd, rowId);
    if (key === undefined) return Status.VarLimitExceeded;
    return index.remove(key);
  }

  // index inserts text, the time, and the row id. A later time sorts after.
  #index(index: Btree, text: string, upd: number, rowId: number): Status {
    const pre = this.#prefix(text);
    if (pre === undefined) return Status.VarLimitExceeded;
    const key = orderKey(pre, upd, rowId);
    if (key === undefined) return Status.VarLimitExceeded;
    return index.put(key, emptyVal, true);
  }

  // prefix returns the leading bytes of text, remembering them for the next put.
  #prefix(text: string): Uint8Array | undefined {
    const hit = this.#pres.get(text);
    if (hit !== undefined) return hit;
    const pre = textPrefix(text);
    if (pre === undefined) return undefined;
    this.#pres.set(text, pre);
    return pre;
  }

  // top reads the n newest ents under text.
  #top(index: Btree, text: string, n: number): ValStat<Ent[]> {
    const pre = this.#prefix(text);
    if (pre === undefined) return err(Status.VarLimitExceeded);
    const end = prefixEnd(pre);
    if (end === undefined) return err(Status.VarLimitExceeded);
    const out: Ent[] = [];
    let fail = Status.Success;
    const st = index.rscan(pre, end, (key) => {
      if (key.byteLength < 4) {
        fail = Status.InvalidMessage;
        return false;
      }
      const [ent, est] = this.#at(readBE(key, key.byteLength - 4));
      if (est !== Status.Success) {
        fail = est;
        return false;
      }
      if (ent === undefined) {
        fail = Status.DatabaseError;
        return false;
      }
      out.push(ent);
      return out.length < n;
    });
    if (st !== Status.Success) return err(st);
    if (fail !== Status.Success) return err(fail);
    return ok(out);
  }
}

// entOf builds an Ent from one stored record. An absent body is empty.
function entOf(row: IEntRecord): Ent {
  const ent: Ent = {
    eid: row.eid,
    type: row.typ,
    createdAt: new Date(row.crd),
    updatedAt: new Date(row.upd),
    ctr: row.ctr,
    body: row.body ?? new Uint8Array(0),
  };
  if (row.pid !== undefined) ent.pid = row.pid;
  if (row.tags !== undefined) ent.tags = row.tags;
  return ent;
}

// textPrefix is the leading bytes of an order key: one length byte, then the text.
// A text longer than 255 bytes does not fit in that byte.
function textPrefix(text: string): Uint8Array | undefined {
  const bytes = utf8.encode(text);
  if (bytes.byteLength > 255) return undefined;
  const out = new Uint8Array(1 + bytes.byteLength);
  out[0] = bytes.byteLength;
  out.set(bytes, 1);
  return out;
}

// orderKey writes pre, the time, and the row id into keyBuf.
// Undefined means the key is longer than maxKey.
function orderKey(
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

// putBE writes n so a smaller row id sorts first.
function putBE(buf: Uint8Array, off: number, n: number): void {
  buf[off] = (n >>> 24) & 0xff;
  buf[off + 1] = (n >>> 16) & 0xff;
  buf[off + 2] = (n >>> 8) & 0xff;
  buf[off + 3] = n & 0xff;
}

// readBE reads the big-endian u32 written by putBE.
function readBE(buf: Uint8Array, off: number): number {
  const b0 = buf[off] ?? 0;
  const b1 = buf[off + 1] ?? 0;
  const b2 = buf[off + 2] ?? 0;
  const b3 = buf[off + 3] ?? 0;
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
}

// prefixEnd is the first byte string after every key that starts with pre.
function prefixEnd(pre: Uint8Array): Uint8Array | undefined {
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

// putTime writes ms so a later time sorts after an earlier one.
function putTime(buf: Uint8Array, off: number, ms: number): void {
  let x = BigInt(ms);
  for (let i = 7; i >= 0; i--) {
    buf[off + i] = Number(x & 0xffn);
    x >>= 8n;
  }
}
