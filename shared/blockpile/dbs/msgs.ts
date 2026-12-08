// Msgs is the message archive. Its four trees share one pager, separate from the other tables.

import { hashBytes, Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { putBE, putU32, readBE, readU32 } from "../btree/bytes.ts";
import { Btree } from "../btree/btree.ts";
import { emptyVal } from "./indexes.ts";
import {
  apldApplied,
  apldError,
  apldKey,
  apldPending,
  apldVal,
  decodeHead,
  decodeMsg,
  eidEnd,
  eidKey,
  eidPre,
  encodeMsg,
  isApld,
  type ListMsgsOpts,
  type MsgHit,
  type MsgRow,
  readApldVal,
  stripBody,
} from "./msgrow.ts";
import { openDb, type PageIO, Pager } from "../btree/pager.ts";
import type { PageSeal } from "../btree/pageseal.ts";
import {
  spillChained,
  spillDrop,
  spillFold,
  spillPut,
  spillTake,
} from "../btree/spill.ts";
import { eidMaxLen } from "./tabkey.ts";

// nTrees is the row tree plus the hash, eid, and apld indexes.
const nTrees = 4;

// nextOff is the next message row id. The first id is 1.
const nextOff = nTrees * 4;

// msgGenOff is the commit count in the message meta, after the next row id.
export const msgGenOff = nextOff + 4;

// idKey is a row-id key owned by one call. A shared buffer changes during an await.
function idKey(rowId: number): Uint8Array {
  const key = new Uint8Array(4);
  putBE(key, 0, rowId);
  return key;
}

// Letter means the apld letter for one row. err is set only for an error.
type Letter = { apld: number; err?: number };

// RowBytes means a decoded message before that letter is attached.
type RowBytes = Omit<MsgRow, "apld" | "err">;

// apldProbe means the order a point read checks. Pending is first.
const apldProbe = [apldPending, apldApplied, apldError];

// finish attaches the apld letter. body false drops the payload and keeps len.
function finish(
  hash: Uint8Array,
  packed: RowBytes,
  apld: number,
  code: number | undefined,
  body: boolean,
): MsgHit {
  const row: MsgRow = { ...packed, apld };
  if (code !== undefined) row.err = code;
  return { hash, row: body ? row : stripBody(row) };
}

// Msgs appends archive rows under an autoint and indexes them by hash, eid, and apld.
export class Msgs {
  // constructor opens the four trees. commit is the count flush last wrote.
  // next is the next row id.
  private constructor(
    private pager: Pager,
    private row: Btree,
    private hash: Btree,
    private eid: Btree,
    private apld: Btree,
    private commit: number,
    private next: number,
  ) {}

  // create allocates the four trees. The first row id is 1.
  static create(io: PageIO, seal: PageSeal): Promise<ValStat<Msgs>> {
    return openDb(io, seal, async (pager) => {
      const [row, rs] = await Btree.create(pager);
      if (rs !== Status.Success) return err(rs);
      if (row === undefined) return err(Status.DatabaseError);
      const [hash, hs] = await Btree.create(pager);
      if (hs !== Status.Success) return err(hs);
      if (hash === undefined) return err(Status.DatabaseError);
      const [eid, es] = await Btree.create(pager);
      if (es !== Status.Success) return err(es);
      if (eid === undefined) return err(Status.DatabaseError);
      const [apld, als] = await Btree.create(pager);
      if (als !== Status.Success) return err(als);
      if (apld === undefined) return err(Status.DatabaseError);
      return ok(new Msgs(pager, row, hash, eid, apld, 0, 1));
    });
  }

  // open returns the trees flush stored. A root of 0, or a next below 1, is InvalidMessage.
  static open(io: PageIO, seal: PageSeal): Promise<ValStat<Msgs>> {
    return openDb(io, seal, (pager) => {
      const meta = pager.meta();
      if (meta === undefined || meta.byteLength < msgGenOff + 4) {
        return Promise.resolve(err(Status.InvalidMessage));
      }
      const next = readU32(meta, nextOff);
      if (next < 1) return Promise.resolve(err(Status.InvalidMessage));
      const ids: number[] = [];
      for (let i = 0; i < nTrees; i++) {
        const id = readU32(meta, i * 4);
        if (id === 0 || id >= pager.count) {
          return Promise.resolve(err(Status.InvalidMessage));
        }
        ids.push(id);
      }
      const row = ids[0];
      const hash = ids[1];
      const eid = ids[2];
      const apld = ids[3];
      if (
        row === undefined || hash === undefined || eid === undefined ||
        apld === undefined
      ) {
        return Promise.resolve(err(Status.InvalidMessage));
      }
      return Promise.resolve(ok(
        new Msgs(
          pager,
          Btree.open(pager, row),
          Btree.open(pager, hash),
          Btree.open(pager, eid),
          Btree.open(pager, apld),
          readU32(meta, msgGenOff),
          next,
        ),
      ));
    });
  }

  // gen is the commit count flush last wrote. The first flush stores 1.
  gen(): number {
    return this.commit;
  }

  // flush writes the four roots, the next row id, and the commit count, then syncs.
  async flush(): Promise<Status> {
    const meta = this.pager.meta();
    if (meta === undefined) return Status.DatabaseError;
    const gen = this.commit + 1;
    if (gen > 0xffffffff) return Status.DatabaseError;
    putU32(meta, 0, this.row.root);
    putU32(meta, 4, this.hash.root);
    putU32(meta, 8, this.eid.root);
    putU32(meta, 12, this.apld.root);
    putU32(meta, nextOff, this.next);
    putU32(meta, msgGenOff, gen);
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

  // keep drops every cached page except page 0.
  keep(): void {
    this.pager.keep();
  }

  // put appends row under the next row id and indexes hash.
  // A hash already stored is left as it is.
  async put(hash: Uint8Array, row: MsgRow): Promise<Status> {
    if (hash.byteLength !== hashBytes) return Status.InvalidParam;
    const [have, gst] = await this.hash.get(hash);
    if (gst !== Status.Success) return gst;
    if (have !== undefined) return Status.Success;

    // A bad letter fails before the row is written. The index holds the letter.
    const aval = apldVal(row.apld, row.err);
    if (aval[1] !== Status.Success) return aval[1];
    const rowId = this.next;
    if (rowId > 0xffffffff) return Status.DatabaseError;

    // The row id advances only after the hash, eid, and apld keys match.
    const pst = await this.#putRow(rowId, hash, row, true);
    if (pst !== Status.Success) return pst;
    const key = idKey(rowId);
    const ist = await this.hash.put(hash, key);
    if (ist !== Status.Success) {
      await this.row.remove(key);
      return ist;
    }
    const xst = await this.#index(rowId, row);
    if (xst !== Status.Success) {
      await this.#unindex(rowId, row);
      await this.hash.remove(hash);
      await this.row.remove(key);
      return xst;
    }
    this.next = rowId + 1;
    return Status.Success;
  }

  // get returns the row for hash, or undefined when it is absent.
  async get(hash: Uint8Array): Promise<ValStat<MsgRow | undefined>> {
    const [id, st] = await this.#idOf(hash);
    if (st !== Status.Success) return err(st);
    if (id === undefined) return ok(undefined);
    const [hit, hst] = await this.#at(id);
    if (hst !== Status.Success) return err(hst);
    return ok(hit?.row);
  }

  // has reports which hashes are stored, in order. Bodies are not read.
  async has(hashes: readonly Uint8Array[]): Promise<ValStat<boolean[]>> {
    const hits: boolean[] = [];
    for (const hash of hashes) {
      const [id, st] = await this.#idOf(hash);
      if (st !== Status.Success) return err(st);
      hits.push(id !== undefined);
    }
    return ok(hits);
  }

  // del removes each hash. A missing hash is success.
  async del(hashes: Iterable<Uint8Array>): Promise<Status> {
    for (const hash of hashes) {
      const st = await this.#del(hash);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  }

  // list returns archive rows. apld filters by that letter. body defaults to true.
  async list(opts?: ListMsgsOpts): Promise<ValStat<MsgHit[]>> {
    const apld = opts?.apld;
    if (apld !== undefined && !isApld(apld)) return err(Status.InvalidParam);
    const body = opts?.body !== false;
    if (apld === undefined) return this.#listAll(body);
    return this.#listApld(apld, body);
  }

  // count counts rows, or only those with apld.
  async count(apld?: number): Promise<ValStat<number>> {
    if (apld !== undefined && !isApld(apld)) return err(Status.InvalidParam);
    let n = 0;
    const tree = apld === undefined ? this.row : this.apld;
    const pre = apld === undefined ? new Uint8Array(0) : Uint8Array.of(apld);
    const st = await tree.scan(pre, async () => {
      n++;
      return true;
    });
    if (st !== Status.Success) return err(st);
    return ok(n);
  }

  // keys returns every hash. The bodies stay unread.
  async keys(): Promise<ValStat<Uint8Array[]>> {
    const out: Uint8Array[] = [];
    let fail = Status.Success;
    const st = await this.hash.scan(new Uint8Array(0), async (key) => {
      if (key.byteLength !== hashBytes) {
        fail = Status.InvalidMessage;
        return false;
      }
      out.push(key.slice());
      return true;
    });
    if (st !== Status.Success) return err(st);
    if (fail !== Status.Success) return err(fail);
    return ok(out);
  }

  // last returns the row for eid with the greatest ctr, then the greatest off.
  async last(eid: Uint8Array): Promise<ValStat<MsgHit | undefined>> {
    if (eid.byteLength < 1 || eid.byteLength > eidMaxLen) {
      return err(Status.InvalidParam);
    }
    const pre = eidPre(eid);
    const end = eidEnd(pre);
    let found: Uint8Array | undefined;
    const st = await this.eid.rscan(pre, end, async (key) => {
      found = key.slice();
      return false;
    });
    if (st !== Status.Success) return err(st);
    if (found === undefined) return ok(undefined);
    if (found.byteLength !== pre.byteLength + 20) {
      return err(Status.InvalidMessage);
    }
    const [hit, rst] = await this.#at(readBE(found, found.byteLength - 4));
    if (rst !== Status.Success) return err(rst);
    if (hit === undefined) return err(Status.DatabaseError);
    return ok(hit);
  }

  // mark sets the apld letter on each hash. A missing hash is skipped.
  async mark(
    hashes: Iterable<Uint8Array>,
    apld: number,
    code?: number,
  ): Promise<Status> {
    if (!isApld(apld)) return Status.InvalidParam;
    const [next, nst] = apldVal(apld, code);
    if (nst !== Status.Success) return nst;
    if (next === undefined) return Status.DatabaseError;

    // want means the error code stored for this letter. Only e keeps one.
    const want = apld === apldError ? code : undefined;
    for (const hash of hashes) {
      const [id, ist] = await this.#idOf(hash);
      if (ist !== Status.Success) return ist;
      if (id === undefined) continue;

      // cur means the letter stored for this row. The row bytes stay.
      const [cur, cst] = await this.#letter(id);
      if (cst !== Status.Success) return cst;
      if (cur === undefined) return Status.DatabaseError;
      if (cur.apld === apld && cur.err === want) continue;
      const pst = await this.#move(id, cur, apld, next);
      if (pst !== Status.Success) return pst;
    }
    return Status.Success;
  }

  // wipe drops every message. The next row id returns to 1.
  async wipe(): Promise<Status> {
    const [row, rs] = await Btree.create(this.pager);
    if (rs !== Status.Success) return rs;
    if (row === undefined) return Status.DatabaseError;
    const [hash, hs] = await Btree.create(this.pager);
    if (hs !== Status.Success) return hs;
    if (hash === undefined) return Status.DatabaseError;
    const [eid, es] = await Btree.create(this.pager);
    if (es !== Status.Success) return es;
    if (eid === undefined) return Status.DatabaseError;
    const [apld, as] = await Btree.create(this.pager);
    if (as !== Status.Success) return as;
    if (apld === undefined) return Status.DatabaseError;
    this.row = row;
    this.hash = hash;
    this.eid = eid;
    this.apld = apld;
    this.next = 1;
    return Status.Success;
  }

  // putRow writes hash and row bytes at rowId. The apld letter is indexed.
  async #putRow(
    rowId: number,
    hash: Uint8Array,
    row: MsgRow,
    edge: boolean,
  ): Promise<Status> {
    const [raw, rst] = encodeMsg(row);
    if (rst !== Status.Success) return rst;
    if (raw === undefined) return Status.DatabaseError;
    const bytes = new Uint8Array(hashBytes + raw.byteLength);
    bytes.set(hash, 0);
    bytes.set(raw, hashBytes);
    const [cell, cst] = await spillPut(this.pager, bytes, 4);
    if (cst !== Status.Success) return cst;
    if (cell === undefined) return Status.DatabaseError;
    return this.row.put(idKey(rowId), cell, edge);
  }

  // idOf returns the row id for hash, or undefined when the hash is absent.
  async #idOf(hash: Uint8Array): Promise<ValStat<number | undefined>> {
    if (hash.byteLength !== hashBytes) return err(Status.InvalidParam);
    const [raw, st] = await this.hash.get(hash);
    if (st !== Status.Success) return err(st);
    if (raw === undefined) return ok(undefined);
    if (raw.byteLength !== 4) return err(Status.InvalidMessage);
    return ok(readBE(raw, 0));
  }

  // at reads the message at rowId. known means the letter is already in hand.
  async #at(
    rowId: number,
    body = true,
    known?: Letter,
  ): Promise<ValStat<MsgHit | undefined>> {
    const [cell, st] = await this.row.get(idKey(rowId));
    if (st !== Status.Success) return err(st);
    if (cell === undefined) return ok(undefined);
    const [hit, hst] = await this.#hit(cell, body);
    if (hst !== Status.Success) return err(hst);
    if (hit === undefined) return err(Status.DatabaseError);
    if (known !== undefined) {
      return ok(finish(hit.hash, hit.row, known.apld, known.err, body));
    }

    // Load the letter. A row with no letter is corrupt.
    const [letter, lst] = await this.#letter(rowId);
    if (lst !== Status.Success) return err(lst);
    if (letter === undefined) return err(Status.DatabaseError);
    return ok(finish(hit.hash, hit.row, letter.apld, letter.err, body));
  }

  // hit reads a message cell. The hash is the first 32 bytes.
  // body false skips overflow bytes and records their length.
  async #hit(
    cell: Uint8Array,
    body: boolean,
  ): Promise<ValStat<{ hash: Uint8Array; row: RowBytes }>> {
    if (!body && spillChained(cell)) return this.#head(cell);
    const [raw, st] = await spillTake(this.pager, cell);
    if (st !== Status.Success || raw === undefined) return err(st);
    const dst = await spillDrop(this.pager, cell);
    if (dst !== Status.Success) return err(dst);
    if (raw.byteLength < hashBytes) return err(Status.InvalidMessage);
    const [row, rst] = decodeMsg(raw.subarray(hashBytes));
    if (rst !== Status.Success || row === undefined) return err(rst);
    const hash = raw.subarray(0, hashBytes).slice();
    return ok({ hash, row });
  }

  // head reads a spilled message without copying its body.
  async #head(
    cell: Uint8Array,
  ): Promise<ValStat<{ hash: Uint8Array; row: RowBytes }>> {
    let hash: Uint8Array | undefined;
    let row: RowBytes | undefined;
    const [, st] = await spillFold(this.pager, cell, async (pull) => {
      const [got, hs] = await pull.take(hashBytes);
      if (hs !== Status.Success || got === undefined) return err(hs);
      hash = got;
      const [decoded, rs] = await decodeHead(pull);
      if (rs !== Status.Success || decoded === undefined) return err(rs);
      row = decoded;
      return ok(0);
    });
    if (st !== Status.Success) return err(st);
    if (hash === undefined || row === undefined) {
      return err(Status.DatabaseError);
    }
    return ok({ hash, row });
  }

  // letter reads the apld index for rowId. Absent means the row has no letter.
  async #letter(rowId: number): Promise<ValStat<Letter | undefined>> {
    for (const apld of apldProbe) {
      const [val, st] = await this.apld.get(apldKey(apld, rowId));
      if (st !== Status.Success) return err(st);
      if (val === undefined) continue;
      const [code, cst] = readApldVal(apld, val);
      if (cst !== Status.Success) return err(cst);
      const letter: Letter = { apld };
      if (code !== undefined) letter.err = code;
      return ok(letter);
    }
    return ok(undefined);
  }

  // move replaces the apld key for rowId. A failed put puts the old key back.
  async #move(
    rowId: number,
    cur: Letter,
    apld: number,
    next: Uint8Array,
  ): Promise<Status> {
    const key = apldKey(apld, rowId);
    if (cur.apld === apld) return this.apld.put(key, next);
    const old = apldKey(cur.apld, rowId);
    const rst = await this.apld.remove(old);
    if (rst !== Status.Success) return rst;

    // The new key is not the right edge, so a full leaf splits at its midpoint.
    const pst = await this.apld.put(key, next);
    if (pst === Status.Success) return pst;
    const [prev, vst] = apldVal(cur.apld, cur.err);
    if (vst === Status.Success && prev !== undefined) {
      await this.apld.put(old, prev);
    }
    return pst;
  }

  // del removes one hash, its row, and its index keys. A missing hash is success.
  async #del(hash: Uint8Array): Promise<Status> {
    const [id, ist] = await this.#idOf(hash);
    if (ist !== Status.Success) return ist;
    if (id === undefined) return Status.Success;
    const [hit, hst] = await this.#at(id);
    if (hst !== Status.Success) return hst;
    if (hit === undefined) return Status.DatabaseError;
    const ust = await this.#unindex(id, hit.row);
    if (ust !== Status.Success) return ust;
    const hdel = await this.hash.remove(hash);
    if (hdel !== Status.Success) {
      await this.#index(id, hit.row);
      return hdel;
    }
    const key = idKey(id);
    const rdel = await this.row.remove(key);
    if (rdel !== Status.Success) {
      await this.hash.put(hash, key);
      await this.#index(id, hit.row);
      return rdel;
    }
    return Status.Success;
  }

  // index inserts the eid and apld keys for rowId.
  async #index(rowId: number, row: MsgRow): Promise<Status> {
    const [key, st] = eidKey(row, rowId);
    if (st !== Status.Success) return st;
    if (key === undefined) return Status.DatabaseError;
    const est = await this.eid.put(key, emptyVal, true);
    if (est !== Status.Success) return est;
    const [aval, ast] = apldVal(row.apld, row.err);
    if (ast !== Status.Success) return ast;
    if (aval === undefined) return Status.DatabaseError;
    return this.apld.put(apldKey(row.apld, rowId), aval, true);
  }

  // unindex drops the eid and apld keys. A missing key is success.
  async #unindex(rowId: number, row: MsgRow): Promise<Status> {
    const [key, st] = eidKey(row, rowId);
    if (st !== Status.Success) return st;
    if (key === undefined) return Status.DatabaseError;
    const est = await this.eid.remove(key);
    if (est !== Status.Success) return est;
    return this.apld.remove(apldKey(row.apld, rowId));
  }

  // listAll returns every message in row-id order, optionally without the body.
  async #listAll(body: boolean): Promise<ValStat<MsgHit[]>> {
    const out: MsgHit[] = [];
    let fail = Status.Success;
    const st = await this.row.scan(new Uint8Array(0), async (key, cell) => {
      if (key.byteLength !== 4) {
        fail = Status.InvalidMessage;
        return false;
      }
      const [hit, rst] = await this.#hit(cell, body);
      if (rst !== Status.Success) {
        fail = rst;
        return false;
      }
      if (hit === undefined) {
        fail = Status.DatabaseError;
        return false;
      }
      const [letter, lst] = await this.#letter(readBE(key, 0));
      if (lst !== Status.Success) {
        fail = lst;
        return false;
      }
      if (letter === undefined) {
        fail = Status.DatabaseError;
        return false;
      }
      out.push(finish(hit.hash, hit.row, letter.apld, letter.err, body));
      return true;
    });
    if (st !== Status.Success) return err(st);
    if (fail !== Status.Success) return err(fail);
    return ok(out);
  }

  // listApld returns messages whose apld letter is apld.
  async #listApld(apld: number, body: boolean): Promise<ValStat<MsgHit[]>> {
    const out: MsgHit[] = [];
    let fail = Status.Success;
    const st = await this.apld.scan(Uint8Array.of(apld), async (key, val) => {
      if (key.byteLength !== 5) {
        fail = Status.InvalidMessage;
        return false;
      }

      // The scan value is the error code. Read it before the row lookup.
      const [code, cst] = readApldVal(apld, val);
      if (cst !== Status.Success) {
        fail = cst;
        return false;
      }
      const [hit, rst] = await this.#at(readBE(key, 1), body, {
        apld,
        err: code,
      });
      if (rst !== Status.Success) {
        fail = rst;
        return false;
      }
      if (hit === undefined) {
        fail = Status.DatabaseError;
        return false;
      }
      out.push(hit);
      return true;
    });
    if (st !== Status.Success) return err(st);
    if (fail !== Status.Success) return err(fail);
    return ok(out);
  }
}
