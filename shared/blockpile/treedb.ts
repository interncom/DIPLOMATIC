// TreeDB stores ents in one pager, ordered by row id, with eid, type, and tag indexes.

import { Decoder } from "../codec.ts";
import { encodeEntRow, entRowCodec, IEntRecord } from "../codecs/ent.ts";
import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { putBE, putU32, readBE, readTime, readU32 } from "./bytes.ts";
import { Btree } from "./btree.ts";
import { Ent, entOf } from "./ent.ts";
import { emptyVal, orderKey, prefixEnd, textPrefix } from "./indexes.ts";
import { Pager } from "./pager.ts";

const rowKey = new Uint8Array(4);

// TreeDB is the row tree plus eid, type, and tag indexes, in one pager.
export class TreeDB {
  // pres means the order-key prefix of a type or tag already indexed.
  #pres = new Map<string, Uint8Array>();

  // constructor opens the four trees. next is the next row id, and the first row is 1.
  private constructor(
    private pager: Pager,
    private row: Btree,
    private eid: Btree,
    private typ: Btree,
    private tag: Btree,
    private next: number,
  ) {}

  // create allocates an empty row tree and empty eid, type, and tag indexes.
  static create(pager: Pager): ValStat<TreeDB> {
    const [row, rs] = Btree.create(pager);
    if (rs !== Status.Success) return err(rs);
    const [eid, es] = Btree.create(pager);
    if (es !== Status.Success) return err(es);
    const [typ, ts] = Btree.create(pager);
    if (ts !== Status.Success) return err(ts);
    const [tag, gs] = Btree.create(pager);
    if (gs !== Status.Success) return err(gs);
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
    const [idRaw, ist] = this.eid.get(row.eid);
    if (ist !== Status.Success) return ist;

    // A new eid appends. A known eid keeps its row id and drops the old time keys.
    let rowId: number;
    if (idRaw === undefined) {
      rowId = this.next;
      if (rowId > 0xffffffff) return Status.DatabaseError;
      this.next = rowId + 1;
      putBE(rowKey, 0, rowId);
      const rst = this.row.put(rowKey, raw, true);
      if (rst !== Status.Success) return rst;
      const est = this.eid.put(row.eid, rowKey);
      if (est !== Status.Success) return est;
      return this.#indexRow(row, rowId);
    }
    if (idRaw.byteLength !== 4) return Status.InvalidMessage;
    rowId = readBE(idRaw, 0);
    putBE(rowKey, 0, rowId);
    const [oldRaw, ost] = this.row.get(rowKey);
    if (ost !== Status.Success) return ost;
    if (oldRaw === undefined) return Status.DatabaseError;
    const [old, dst] = new Decoder(oldRaw).readStruct(entRowCodec);
    if (dst !== Status.Success) return dst;
    const pst = this.row.put(rowKey, raw, true);
    if (pst !== Status.Success) return pst;
    const ust = this.#unindex(old, rowId);
    if (ust !== Status.Success) return ust;
    return this.#indexRow(row, rowId);
  }

  // get returns the ent for eid, or undefined when the eid is absent.
  get(eid: Uint8Array): ValStat<Ent | undefined> {
    const [idRaw, st] = this.eid.get(eid);
    if (st !== Status.Success) return err(st);
    if (idRaw === undefined) return ok(undefined);
    if (idRaw.byteLength !== 4) return err(Status.InvalidMessage);
    return this.#at(readBE(idRaw, 0));
  }

  // byType returns the n newest ents of typ.
  byType(typ: string, n: number): ValStat<Ent[]> {
    return this.#top(this.typ, typ, n);
  }

  // byTag returns the n newest ents that carry tag.
  byTag(tag: string, n: number): ValStat<Ent[]> {
    return this.#top(this.tag, tag, n);
  }

  // countType counts live ents of typ. An empty type is not indexed.
  countType(typ: string): ValStat<number> {
    const pre = this.#prefix(typ);
    if (pre === undefined) return err(Status.VarLimitExceeded);
    let n = 0;
    const st = this.typ.scan(pre, () => {
      n++;
      return true;
    });
    if (st !== Status.Success) return err(st);
    return ok(n);
  }

  // ofType returns live ents of typ, oldest update first.
  // lo and hi bound that time, inclusive. Omit a side to leave it open.
  ofType(typ: string, lo?: number, hi?: number): ValStat<Ent[]> {
    const pre = this.#prefix(typ);
    if (pre === undefined) return err(Status.VarLimitExceeded);
    const out: Ent[] = [];
    let fail = Status.Success;
    const st = this.typ.scan(pre, (key) => {
      if (key.byteLength < pre.byteLength + 12) {
        fail = Status.InvalidMessage;
        return false;
      }
      const ms = readTime(key, pre.byteLength);
      if (lo !== undefined && ms < lo) return true;
      if (hi !== undefined && ms > hi) return false;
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
      return true;
    });
    if (st !== Status.Success) return err(st);
    if (fail !== Status.Success) return err(fail);
    return ok(out);
  }

  // each visits every stored ent, including tombstones, in row-id order.
  // The body aliases the page until fn returns.
  each(fn: (ent: Ent) => boolean): Status {
    let fail = Status.Success;
    const st = this.row.scan(new Uint8Array(0), (_key, val) => {
      const [row, rst] = new Decoder(val).readStruct(entRowCodec);
      if (rst !== Status.Success) {
        fail = rst;
        return false;
      }
      return fn(entOf(row));
    });
    if (st !== Status.Success) return st;
    return fail;
  }

  // place installs peer pages, then re-reads the roots from page 0.
  place(pages: ReadonlyArray<readonly [number, Uint8Array]>): Status {
    const ordered = pages.slice().sort((a, b) => a[0] - b[0]);
    for (const [id, page] of ordered) {
      const st = this.pager.place(id, page);
      if (st !== Status.Success) return st;
    }
    const meta = this.pager.meta();
    if (meta === undefined || meta.byteLength < 20) {
      return Status.InvalidMessage;
    }
    this.row = Btree.open(this.pager, readU32(meta, 0));
    this.eid = Btree.open(this.pager, readU32(meta, 4));
    this.typ = Btree.open(this.pager, readU32(meta, 8));
    this.tag = Btree.open(this.pager, readU32(meta, 12));
    this.next = readU32(meta, 16);
    return Status.Success;
  }

  // flush stores the four roots and the next row id, then writes dirty pages.
  flush(): Status {
    const meta = this.pager.meta();
    if (meta === undefined) return Status.DatabaseError;
    putU32(meta, 0, this.row.root);
    putU32(meta, 4, this.eid.root);
    putU32(meta, 8, this.typ.root);
    putU32(meta, 12, this.tag.root);
    putU32(meta, 16, this.next);
    this.pager.dirty(0);
    return this.pager.flush();
  }

  // close releases the pager file. flush first to keep dirty pages.
  close(): void {
    this.pager.close();
  }

  // at reads the ent stored at rowId.
  #at(rowId: number): ValStat<Ent | undefined> {
    putBE(rowKey, 0, rowId);
    const [raw, st] = this.row.get(rowKey);
    if (st !== Status.Success) return err(st);
    if (raw === undefined) return ok(undefined);
    const [row, rst] = new Decoder(raw).readStruct(entRowCodec);
    if (rst !== Status.Success) return err(rst);
    return ok(entOf(row));
  }

  // unindex drops the type and tag entries for a row that is being replaced.
  #unindex(row: IEntRecord, rowId: number): Status {
    if (row.typ.length > 0) {
      const st = this.#drop(this.typ, row.typ, row.upd, rowId);
      if (st !== Status.Success) return st;
    }
    if (row.tags === undefined) return Status.Success;
    for (const tag of row.tags) {
      const st = this.#drop(this.tag, tag, row.upd, rowId);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  }

  // indexRow inserts the type and each tag. An empty type is a tombstone and is skipped.
  #indexRow(row: IEntRecord, rowId: number): Status {
    if (row.typ.length > 0) {
      const st = this.#index(this.typ, row.typ, row.upd, rowId);
      if (st !== Status.Success) return st;
    }
    if (row.tags === undefined) return Status.Success;
    for (const tag of row.tags) {
      const st = this.#index(this.tag, tag, row.upd, rowId);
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
