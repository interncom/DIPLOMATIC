// TreeDB stores ents in one pager: an eid tree plus type and tag order trees.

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

// emptyVal is the order-tree value. The eid tree holds the ent.
const emptyVal = new Uint8Array(0);

const utf8 = new TextEncoder();
const keyBuf = new Uint8Array(maxKey);

// TreeDB is the eid tree and the two order indexes, in one pager.
export class TreeDB {
  #pager: Pager;
  #eid: Btree;
  #typ: Btree;
  #tag: Btree;
  // pres means the order-key prefix of a type or tag already indexed.
  #pres = new Map<string, Uint8Array>();

  // constructor opens the three trees. create and open are the public entries.
  private constructor(pager: Pager, eid: Btree, typ: Btree, tag: Btree) {
    this.#pager = pager;
    this.#eid = eid;
    this.#typ = typ;
    this.#tag = tag;
  }

  // create allocates an empty eid tree and empty type and tag trees.
  static create(pager: Pager): ValStat<TreeDB> {
    const [eid, es] = Btree.create(pager);
    if (es !== Status.Success || eid === undefined) return err(es);
    const [typ, ts] = Btree.create(pager);
    if (ts !== Status.Success || typ === undefined) return err(ts);
    const [tag, gs] = Btree.create(pager);
    if (gs !== Status.Success || tag === undefined) return err(gs);
    return ok(new TreeDB(pager, eid, typ, tag));
  }

  // open returns the trees whose roots were stored by flush.
  static open(pager: Pager): ValStat<TreeDB> {
    const meta = pager.meta();
    if (meta === undefined || meta.byteLength < 12) {
      return err(Status.InvalidMessage);
    }
    return ok(
      new TreeDB(
        pager,
        Btree.open(pager, readU32(meta, 0)),
        Btree.open(pager, readU32(meta, 4)),
        Btree.open(pager, readU32(meta, 8)),
      ),
    );
  }

  // put stores row under its eid. A non-empty type and each tag are indexed by updated time.
  put(row: IEntRecord): Status {
    const [raw, st] = encodeEntRow(row);
    if (st !== Status.Success) return st;
    if (raw === undefined) return Status.DatabaseError;
    const pst = this.#eid.put(row.eid, raw);
    if (pst !== Status.Success) return pst;

    // An empty type is not indexed. A tombstone uses that.
    if (row.typ.length > 0) {
      const tst = this.#index(this.#typ, row.typ, row.upd, row.eid);
      if (tst !== Status.Success) return tst;
    }
    if (row.tags === undefined) return Status.Success;
    for (const tag of row.tags) {
      const gst = this.#index(this.#tag, tag, row.upd, row.eid);
      if (gst !== Status.Success) return gst;
    }
    return Status.Success;
  }

  // get returns the ent for eid, or undefined when the eid is absent.
  get(eid: Uint8Array): ValStat<Ent | undefined> {
    const [raw, st] = this.#eid.get(eid);
    if (st !== Status.Success) return err(st);
    if (raw === undefined) return ok(undefined);
    const [row, rst] = new Decoder(raw).readStruct(entRowCodec);
    if (rst !== Status.Success) return err(rst);
    if (row === undefined) return err(Status.DatabaseError);
    return ok(entOf(row));
  }

  // byType returns the n newest ents of typ.
  byType(typ: string, n: number): ValStat<Ent[]> {
    return this.#top(this.#typ, typ, n);
  }

  // byTag returns the n newest ents that carry tag.
  byTag(tag: string, n: number): ValStat<Ent[]> {
    return this.#top(this.#tag, tag, n);
  }

  // flush stores the three roots and writes dirty pages.
  flush(): Status {
    const meta = this.#pager.meta();
    if (meta === undefined) return Status.DatabaseError;
    putU32(meta, 0, this.#eid.root);
    putU32(meta, 4, this.#typ.root);
    putU32(meta, 8, this.#tag.root);
    this.#pager.dirty(0);
    return this.#pager.flush();
  }

  // close releases the pager file. flush first to keep dirty pages.
  close(): void {
    this.#pager.close();
  }

  // index inserts text, the inverted time, and eid into index.
  #index(index: Btree, text: string, upd: number, eid: Uint8Array): Status {
    const pre = this.#prefix(text);
    if (pre === undefined) return Status.VarLimitExceeded;
    const key = orderKey(pre, upd, eid);
    if (key === undefined) return Status.VarLimitExceeded;
    return index.put(key, emptyVal);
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

  // top reads the first n ents under text, newest first.
  #top(index: Btree, text: string, n: number): ValStat<Ent[]> {
    const pre = this.#prefix(text);
    if (pre === undefined) return err(Status.VarLimitExceeded);
    const out: Ent[] = [];
    let fail = Status.Success;
    const st = index.scan(pre, (key) => {
      const id = key.subarray(pre.byteLength + 8);
      const [ent, est] = this.get(id);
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

// orderKey writes pre, the inverted time, and eid into keyBuf.
// Undefined means the key is longer than maxKey.
function orderKey(
  pre: Uint8Array,
  upd: number,
  eid: Uint8Array,
): Uint8Array | undefined {
  const n = pre.byteLength + 8 + eid.byteLength;
  if (n > maxKey) return undefined;
  keyBuf.set(pre, 0);
  putInv(keyBuf, pre.byteLength, upd);
  keyBuf.set(eid, pre.byteLength + 8);
  return keyBuf.subarray(0, n);
}

// putInv writes ms so a newer time sorts first.
function putInv(buf: Uint8Array, off: number, ms: number): void {
  let inv = (1n << 64n) - 1n - BigInt(ms);
  for (let i = 7; i >= 0; i--) {
    buf[off + i] = Number(inv & 0xffn);
    inv >>= 8n;
  }
}
