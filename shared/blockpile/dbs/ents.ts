// Ents stores ents in one pager, ordered by row id, with eid, type, and tag indexes.

import { Decoder } from "../../codec.ts";
import { encodeEntRow, entRowCodec, IEntRecord } from "../../codecs/ent.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { headBytes } from "../btree/btreenode.ts";
import { putBE, putU32, readBE, readTime, readU32 } from "../btree/bytes.ts";
import { Btree } from "../btree/btree.ts";
import { overflowCell, overflowMax, overflowOf } from "../btree/overflow.ts";
import { Ent, entOf } from "./ent.ts";
import { emptyVal, orderKey, prefixEnd, textPrefix } from "./indexes.ts";
import { openDb, type PageIO, Pager } from "../btree/pager.ts";
import type { PageSeal } from "../btree/pageseal.ts";

// metaGenOff is the commit count, after the roots and the next row id.
export const metaGenOff = 20;

// rowMax is the longest ent record a leaf can hold. The row key is four bytes.
function rowMax(pager: Pager): number {
  return pager.plainBytes - headBytes - 10;
}

// idKey is a row-id key owned by one call. A shared buffer changes during an await.
function idKey(rowId: number): Uint8Array {
  const key = new Uint8Array(4);
  putBE(key, 0, rowId);
  return key;
}

// entAt decodes one row value into an ent.
function entAt(res: ValStat<Uint8Array | undefined>): ValStat<Ent | undefined> {
  const [raw, st] = res;
  if (st !== Status.Success) return err(st);
  if (raw === undefined) return ok(undefined);
  const [row, rst] = new Decoder(raw).readStruct(entRowCodec);
  if (rst !== Status.Success) return err(rst);
  return ok(entOf(row));
}

// Cell is the leaf value. overflow means the record lives on its own page.
type Cell = {
  raw: Uint8Array;
  overflow?: { id: number; len: number };
};

// Roots is four tree roots, the next row id, and the commit count.
type Roots = {
  row: number;
  eid: number;
  typ: number;
  tag: number;
  next: number;
  gen: number;
};

// rootsOf reads the header. A bad root or a next below 1 is InvalidMessage.
function rootsOf(pager: Pager, meta: Uint8Array): ValStat<Roots> {
  if (meta.byteLength < 20) return err(Status.InvalidMessage);
  const row = readU32(meta, 0);
  const eid = readU32(meta, 4);
  const typ = readU32(meta, 8);
  const tag = readU32(meta, 12);
  const next = readU32(meta, 16);
  const gen = meta.byteLength < metaGenOff + 4 ? 0 : readU32(meta, metaGenOff);
  const n = pager.count;
  if (row === 0 || row >= n) return err(Status.InvalidMessage);
  if (eid === 0 || eid >= n) return err(Status.InvalidMessage);
  if (typ === 0 || typ >= n) return err(Status.InvalidMessage);
  if (tag === 0 || tag >= n) return err(Status.InvalidMessage);
  if (next < 1) return err(Status.InvalidMessage);
  return ok({ row, eid, typ, tag, next, gen });
}

// Ents is the row tree plus eid, type, and tag indexes, in one pager.
export class Ents {
  // pres means the order-key prefix of a type or tag already indexed.
  #pres = new Map<string, Uint8Array>();

  // constructor opens the four trees. next is the next row id, and the first row is 1.
  // commit is the commit count. The first flush stores 1.
  private constructor(
    private pager: Pager,
    private row: Btree,
    private eid: Btree,
    private typ: Btree,
    private tag: Btree,
    private next: number,
    private commit: number,
  ) {}

  // create allocates an empty row tree and empty eid, type, and tag indexes.
  static async create(io: PageIO, seal: PageSeal): Promise<ValStat<Ents>> {
    return openDb(io, seal, async (pager) => {
      const [row, rs] = await Btree.create(pager);
      if (rs !== Status.Success) return err(rs);
      const [eid, es] = await Btree.create(pager);
      if (es !== Status.Success) return err(es);
      const [typ, ts] = await Btree.create(pager);
      if (ts !== Status.Success) return err(ts);
      const [tag, gs] = await Btree.create(pager);
      if (gs !== Status.Success) return err(gs);
      return ok(new Ents(pager, row, eid, typ, tag, 1, 0));
    });
  }

  // open returns the trees whose roots were stored by flush.
  static async open(io: PageIO, seal: PageSeal): Promise<ValStat<Ents>> {
    return openDb(io, seal, async (pager) => {
      const meta = pager.meta();
      if (meta === undefined) return err(Status.InvalidMessage);
      const [roots, st] = rootsOf(pager, meta);
      if (st !== Status.Success) return err(st);
      return ok(
        new Ents(
          pager,
          Btree.open(pager, roots.row),
          Btree.open(pager, roots.eid),
          Btree.open(pager, roots.typ),
          Btree.open(pager, roots.tag),
          roots.next,
          roots.gen,
        ),
      );
    });
  }

  // gen is the commit count flush last wrote. The first flush stores 1.
  gen(): number {
    return this.commit;
  }

  // keep drops every cached page except page 0. Dirty pages stay.
  keep(): void {
    this.pager.keep();
  }

  // put stores row under the next row id, or the row id already indexed for its eid.
  async put(row: IEntRecord): Promise<Status> {
    const [raw, st] = encodeEntRow(row);
    if (st !== Status.Success) return st;
    const fst = this.#fits(row);
    if (fst !== Status.Success) return fst;

    // A record that fits in a leaf stays there. A longer one is an overflow.
    const [cell, cst] = await this.#cell(raw);
    if (cst !== Status.Success) return cst;
    const [idRaw, ist] = await this.eid.get(row.eid);
    if (ist !== Status.Success) return this.#releaseOverflow(cell, ist);

    // A new eid appends. A known eid keeps its row id and drops the old time keys.
    if (idRaw === undefined) return await this.#append(row, cell);
    if (idRaw.byteLength !== 4) {
      return this.#releaseOverflow(cell, Status.InvalidMessage);
    }
    return await this.#replace(row, cell, readBE(idRaw, 0));
  }

  // get returns the ent for eid, or undefined when the eid is absent.
  async get(eid: Uint8Array): Promise<ValStat<Ent | undefined>> {
    const [idRaw, st] = await this.eid.get(eid);
    if (st !== Status.Success) return err(st);
    if (idRaw === undefined) return ok(undefined);
    if (idRaw.byteLength !== 4) return err(Status.InvalidMessage);
    return await this.#at(readBE(idRaw, 0));
  }

  // byType returns the n newest ents of typ.
  async byType(typ: string, n: number): Promise<ValStat<Ent[]>> {
    return await this.#top(this.typ, typ, n);
  }

  // byTag returns the n newest ents that carry tag.
  async byTag(tag: string, n: number): Promise<ValStat<Ent[]>> {
    return await this.#top(this.tag, tag, n);
  }

  // countType counts live ents of typ. An empty type is not indexed.
  async countType(typ: string): Promise<ValStat<number>> {
    const pre = this.#prefix(typ);
    if (pre === undefined) return err(Status.VarLimitExceeded);
    let n = 0;
    const st = await this.typ.scan(pre, () => {
      n++;
      return true;
    });
    if (st !== Status.Success) return err(st);
    return ok(n);
  }

  // ofType returns live ents of typ, oldest update first.
  // lo and hi bound that time, inclusive. Omit a side to leave it open.
  ofType(typ: string, lo?: number, hi?: number): Promise<ValStat<Ent[]>> {
    return this.#listed(this.typ, typ, lo, hi);
  }

  // ofTag returns live ents that carry tag, oldest update first.
  ofTag(tag: string): Promise<ValStat<Ent[]>> {
    return this.#listed(this.tag, tag);
  }

  // listed scans index for text. lo and hi bound the time, inclusive.
  async #listed(
    index: Btree,
    text: string,
    lo?: number,
    hi?: number,
  ): Promise<ValStat<Ent[]>> {
    const pre = this.#prefix(text);
    if (pre === undefined) return err(Status.VarLimitExceeded);
    const out: Ent[] = [];
    let fail = Status.Success;
    // take keeps one decoded ent. A cache hit does not yield.
    const take = (res: ValStat<Ent | undefined>): boolean => {
      const [ent, est] = res;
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
    };
    const st = await index.scan(pre, (key) => {
      if (key.byteLength < pre.byteLength + 12) {
        fail = Status.InvalidMessage;
        return false;
      }
      const ms = readTime(key, pre.byteLength);
      if (lo !== undefined && ms < lo) return true;
      if (hi !== undefined && ms > hi) return false;
      const got = this.#at(readBE(key, key.byteLength - 4));
      if (got instanceof Promise) return got.then(take);
      return take(got);
    });
    if (st !== Status.Success) return err(st);
    if (fail !== Status.Success) return err(fail);
    return ok(out);
  }

  // each visits every stored ent, including tombstones, in row-id order.
  // The body aliases the page until fn returns.
  async each(
    fn: (ent: Ent) => boolean | Promise<boolean>,
  ): Promise<Status> {
    let fail = Status.Success;
    const st = await this.row.scan(new Uint8Array(0), (_key, val) => {
      // overflowOf copies the pointer before the record page is read.
      const ptr = overflowOf(val);
      if (ptr !== undefined) {
        return this.#eachOverflow(ptr, fn, (st) => {
          fail = st;
        });
      }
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

  // pagePlain returns the plaintext of an at-rest page. The cache is not changed.
  pagePlain(id: number, stored: Uint8Array): ValStat<Uint8Array> {
    return this.pager.plain(id, stored);
  }

  // plant caches plaintext pages, then re-reads the roots from page 0.
  plant(
    pages: ReadonlyArray<readonly [number, Uint8Array]>,
  ): Status {
    let head: Uint8Array | undefined;
    for (const [id, page] of pages) {
      if (id === 0) head = page;
    }
    if (head === undefined) return Status.InvalidMessage;
    const st0 = this.pager.plant(0, head);
    if (st0 !== Status.Success) return st0;
    for (const [id, page] of pages) {
      if (id === 0) continue;
      const st = this.pager.plant(id, page);
      if (st !== Status.Success) return st;
    }
    const fst = this.pager.catchFree();
    if (fst !== Status.Success) return fst;
    return this.#roots();
  }

  // place installs at-rest peer pages, then re-reads the roots from page 0.
  async place(
    pages: ReadonlyArray<readonly [number, Uint8Array]>,
  ): Promise<Status> {
    const ordered = pages.slice().sort((a, b) => a[0] - b[0]);
    for (const [id, page] of ordered) {
      const st = await this.pager.place(id, page);
      if (st !== Status.Success) return st;
    }
    const fst = this.pager.catchFree();
    if (fst !== Status.Success) return fst;
    return this.#roots();
  }

  // roots reopens the four trees from page 0.
  #roots(): Status {
    const meta = this.pager.meta();
    if (meta === undefined) return Status.InvalidMessage;
    const [roots, st] = rootsOf(this.pager, meta);
    if (st !== Status.Success) return st;
    this.row = Btree.open(this.pager, roots.row);
    this.eid = Btree.open(this.pager, roots.eid);
    this.typ = Btree.open(this.pager, roots.typ);
    this.tag = Btree.open(this.pager, roots.tag);
    this.next = roots.next;
    this.commit = roots.gen;
    return Status.Success;
  }

  // flush writes the roots, the next row id, and the commit count, then syncs.
  async flush(): Promise<Status> {
    const meta = this.pager.meta();
    if (meta === undefined) return Status.DatabaseError;
    const gen = this.commit + 1;
    if (gen > 0xffffffff) return Status.DatabaseError;
    putU32(meta, 0, this.row.root);
    putU32(meta, 4, this.eid.root);
    putU32(meta, 8, this.typ.root);
    putU32(meta, 12, this.tag.root);
    putU32(meta, 16, this.next);
    putU32(meta, metaGenOff, gen);
    this.pager.dirty(0);
    const st = await this.pager.flush();
    if (st !== Status.Success) return st;
    this.commit = gen;
    return Status.Success;
  }

  // close releases the pager file. flush first to keep dirty pages.
  close(): void {
    this.pager.close();
  }

  // append stores a new eid. The row id advances only after the indexes match.
  async #append(row: IEntRecord, cell: Cell): Promise<Status> {
    const rowId = this.next;
    if (rowId > 0xffffffff) {
      return this.#releaseOverflow(cell, Status.DatabaseError);
    }
    const key = idKey(rowId);
    const rst = await this.row.put(key, cell.raw, true);
    if (rst !== Status.Success) return this.#releaseOverflow(cell, rst);
    const est = await this.eid.put(row.eid, key);
    if (est !== Status.Success) {
      await this.row.remove(key);
      return this.#releaseOverflow(cell, est);
    }
    const ist = await this.#indexRow(row, rowId);
    if (ist !== Status.Success) {
      await this.#unindex(row, rowId);
      await this.eid.remove(row.eid);
      await this.row.remove(key);
      return this.#releaseOverflow(cell, ist);
    }
    this.next = rowId + 1;
    return Status.Success;
  }

  // replace keeps rowId. A failed index write puts the previous row back.
  async #replace(
    row: IEntRecord,
    cell: Cell,
    rowId: number,
  ): Promise<Status> {
    const key = idKey(rowId);
    const [oldRaw, ost] = await this.row.get(key);
    if (ost !== Status.Success) return this.#releaseOverflow(cell, ost);
    if (oldRaw === undefined) {
      return this.#releaseOverflow(cell, Status.DatabaseError);
    }
    const [old, dst] = await this.#record(oldRaw);
    if (dst !== Status.Success) return this.#releaseOverflow(cell, dst);
    const pst = await this.row.put(key, cell.raw);
    if (pst !== Status.Success) return this.#releaseOverflow(cell, pst);
    const ust = await this.#unindex(old, rowId);
    if (ust !== Status.Success) {
      await this.#restore(old, oldRaw, rowId);
      return this.#releaseOverflow(cell, ust);
    }
    const ist = await this.#indexRow(row, rowId);
    if (ist !== Status.Success) {
      await this.#unindex(row, rowId);
      await this.#restore(old, oldRaw, rowId);
      return this.#releaseOverflow(cell, ist);
    }

    // The new cell is stored. The previous record page can be freed.
    const prev = overflowOf(oldRaw);
    if (prev === undefined) return Status.Success;
    return this.pager.freeOverflow(prev.id, prev.len);
  }

  // cell keeps a short record in the leaf. A longer record is an overflow.
  async #cell(raw: Uint8Array): Promise<ValStat<Cell>> {
    if (raw.byteLength <= rowMax(this.pager)) return ok({ raw });
    if (raw.byteLength > overflowMax) return err(Status.VarLimitExceeded);
    const [id, st] = this.pager.allocOverflow(raw.byteLength);
    if (st !== Status.Success) return err(st);
    const got = this.pager.page(id);
    const [buf, bst] = got instanceof Promise ? await got : got;
    if (bst !== Status.Success) {
      this.pager.freeOverflow(id, raw.byteLength);
      return err(bst);
    }
    if (buf.byteLength !== raw.byteLength) {
      this.pager.freeOverflow(id, raw.byteLength);
      return err(Status.DatabaseError);
    }
    buf.set(raw);
    return ok({
      raw: overflowCell(id, raw.byteLength),
      overflow: { id, len: raw.byteLength },
    });
  }

  // releaseOverflow frees an overflow this put did not keep. An inline cell returns st.
  #releaseOverflow(cell: Cell, st: Status): Status {
    if (cell.overflow === undefined) return st;
    const dst = this.pager.freeOverflow(cell.overflow.id, cell.overflow.len);
    if (dst !== Status.Success) return dst;
    return st;
  }

  // record reads the ent stored in a leaf cell. An overflow pointer loads its page.
  async #record(cell: Uint8Array): Promise<ValStat<IEntRecord>> {
    const ptr = overflowOf(cell);
    if (ptr !== undefined) return await this.#overflowRow(ptr);
    return new Decoder(cell).readStruct(entRowCodec);
  }

  // overflowRow reads one overflow page and decodes it, then drops that page from the cache.
  async #overflowRow(
    ptr: { id: number; len: number },
  ): Promise<ValStat<IEntRecord>> {
    const got = this.pager.readOverflow(ptr.id, ptr.len);
    const [page, st] = got instanceof Promise ? await got : got;
    if (st !== Status.Success) return err(st);
    const decoded = new Decoder(page).readStruct(entRowCodec);
    this.pager.release(ptr.id);
    return decoded;
  }

  // eachOverflow visits the ent on an overflow page. bad records the decode failure.
  async #eachOverflow(
    ptr: { id: number; len: number },
    fn: (ent: Ent) => boolean | Promise<boolean>,
    bad: (st: Status) => void,
  ): Promise<boolean> {
    const [row, rst] = await this.#overflowRow(ptr);
    if (rst !== Status.Success) {
      bad(rst);
      return false;
    }
    return fn(entOf(row));
  }

  // restore puts the previous row and its order keys back.
  async #restore(
    old: IEntRecord,
    oldRaw: Uint8Array,
    rowId: number,
  ): Promise<void> {
    await this.row.put(idKey(rowId), oldRaw);
    await this.#indexRow(old, rowId);
  }

  // fits rejects a type or tag the order key cannot hold.
  #fits(row: IEntRecord): Status {
    if (row.typ.length > 0 && this.#prefix(row.typ) === undefined) {
      return Status.VarLimitExceeded;
    }
    if (row.tags === undefined) return Status.Success;
    for (const tag of row.tags) {
      if (this.#prefix(tag) === undefined) return Status.VarLimitExceeded;
    }
    return Status.Success;
  }

  // at reads the ent stored at rowId. A cached inline row does not wait.
  #at(
    rowId: number,
  ): ValStat<Ent | undefined> | Promise<ValStat<Ent | undefined>> {
    const got = this.row.get(idKey(rowId));
    if (got instanceof Promise) return got.then((res) => this.#seen(res));
    return this.#seen(got);
  }

  // seen decodes a row cell. An overflow pointer loads the record page.
  #seen(
    res: ValStat<Uint8Array | undefined>,
  ): ValStat<Ent | undefined> | Promise<ValStat<Ent | undefined>> {
    const [raw, st] = res;
    if (st !== Status.Success) return err(st);
    if (raw === undefined) return ok(undefined);
    const ptr = overflowOf(raw);
    if (ptr === undefined) return entAt(res);
    return this.#overflowEnt(ptr);
  }

  // overflowEnt reads the ent stored on an overflow page.
  async #overflowEnt(
    ptr: { id: number; len: number },
  ): Promise<ValStat<Ent | undefined>> {
    const [row, st] = await this.#overflowRow(ptr);
    if (st !== Status.Success) return err(st);
    return ok(entOf(row));
  }

  // unindex drops the type and tag entries for a row that is being replaced.
  async #unindex(row: IEntRecord, rowId: number): Promise<Status> {
    if (row.typ.length > 0) {
      const st = await this.#drop(this.typ, row.typ, row.upd, rowId);
      if (st !== Status.Success) return st;
    }
    if (row.tags === undefined) return Status.Success;
    for (const tag of row.tags) {
      const st = await this.#drop(this.tag, tag, row.upd, rowId);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  }

  // indexRow inserts the type and each tag. An empty type is a tombstone and is skipped.
  async #indexRow(row: IEntRecord, rowId: number): Promise<Status> {
    if (row.typ.length > 0) {
      const st = await this.#index(this.typ, row.typ, row.upd, rowId);
      if (st !== Status.Success) return st;
    }
    if (row.tags === undefined) return Status.Success;
    for (const tag of row.tags) {
      const st = await this.#index(this.tag, tag, row.upd, rowId);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  }

  // drop removes one order key. A missing key is success.
  async #drop(
    index: Btree,
    text: string,
    upd: number,
    rowId: number,
  ): Promise<Status> {
    const pre = this.#prefix(text);
    if (pre === undefined) return Status.VarLimitExceeded;
    const made = orderKey(pre, upd, rowId);
    if (made === undefined) return Status.VarLimitExceeded;
    // Copy. orderKey reuses one buffer, and remove awaits.
    return await index.remove(made.slice());
  }

  // index inserts text, the time, and the row id. A later time sorts after.
  async #index(
    index: Btree,
    text: string,
    upd: number,
    rowId: number,
  ): Promise<Status> {
    const pre = this.#prefix(text);
    if (pre === undefined) return Status.VarLimitExceeded;
    const made = orderKey(pre, upd, rowId);
    if (made === undefined) return Status.VarLimitExceeded;
    // Copy. orderKey reuses one buffer, and put awaits.
    return await index.put(made.slice(), emptyVal, true);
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
  async #top(
    index: Btree,
    text: string,
    n: number,
  ): Promise<ValStat<Ent[]>> {
    const pre = this.#prefix(text);
    if (pre === undefined) return err(Status.VarLimitExceeded);
    const end = prefixEnd(pre);
    if (end === undefined) return err(Status.VarLimitExceeded);
    const out: Ent[] = [];
    let fail = Status.Success;
    const st = await index.rscan(pre, end, async (key) => {
      if (key.byteLength < 4) {
        fail = Status.InvalidMessage;
        return false;
      }
      const [ent, est] = await this.#at(readBE(key, key.byteLength - 4));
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
