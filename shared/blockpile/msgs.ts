// Msgs is the message archive. Its four trees share one pager, separate from the other tables.

import { hashBytes, Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { putBE, putU32, readBE, readU32 } from "./bytes.ts";
import { Btree } from "./btree.ts";
import { emptyVal } from "./indexes.ts";
import {
  apldError,
  apldKey,
  decodeMsg,
  eidEnd,
  eidKey,
  eidPre,
  encodeMsg,
  isApld,
  type ListMsgsOpts,
  type MsgHit,
  type MsgRow,
  stripBody,
} from "./msgrow.ts";
import { openDb, type PageIO, Pager } from "./pager.ts";
import { PageSeal } from "./pageseal.ts";
import { spillPut, spillTake } from "./spill.ts";
import { eidMaxLen } from "./tabkey.ts";

// nTrees is the row tree plus the hash, eid, and apld indexes.
const nTrees = 4;

// nextOff is the next message row id. The first id is 1.
const nextOff = nTrees * 4;

// genOff is the commit count, after the next row id.
const genOff = nextOff + 4;

// idKey is the shared 4-byte row id. Callers copy it out before the next write.
const idKey = new Uint8Array(4);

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
  static create(io: PageIO, seal: PageSeal): ValStat<Msgs> {
    return openDb(io, seal, (pager) => {
      const [row, rs] = Btree.create(pager);
      if (rs !== Status.Success || row === undefined) return err(rs);
      const [hash, hs] = Btree.create(pager);
      if (hs !== Status.Success || hash === undefined) return err(hs);
      const [eid, es] = Btree.create(pager);
      if (es !== Status.Success || eid === undefined) return err(es);
      const [apld, als] = Btree.create(pager);
      if (als !== Status.Success || apld === undefined) return err(als);
      return ok(new Msgs(pager, row, hash, eid, apld, 0, 1));
    });
  }

  // open returns the trees flush stored. A root of 0, or a next below 1, is InvalidMessage.
  static open(io: PageIO, seal: PageSeal): ValStat<Msgs> {
    return openDb(io, seal, (pager) => {
      const meta = pager.meta();
      if (meta === undefined || meta.byteLength < genOff + 4) {
        return err(Status.InvalidMessage);
      }
      const next = readU32(meta, nextOff);
      if (next < 1) return err(Status.InvalidMessage);
      const ids: number[] = [];
      for (let i = 0; i < nTrees; i++) {
        const id = readU32(meta, i * 4);
        if (id === 0 || id >= pager.count) return err(Status.InvalidMessage);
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
        return err(Status.InvalidMessage);
      }
      return ok(
        new Msgs(
          pager,
          Btree.open(pager, row),
          Btree.open(pager, hash),
          Btree.open(pager, eid),
          Btree.open(pager, apld),
          readU32(meta, genOff),
          next,
        ),
      );
    });
  }

  // gen is the commit count flush last wrote. The first flush stores 1.
  gen(): number {
    return this.commit;
  }

  // flush writes the four roots, the next row id, and the commit count, then syncs.
  flush(): Status {
    const meta = this.pager.meta();
    if (meta === undefined) return Status.DatabaseError;
    const gen = this.commit + 1;
    if (gen > 0xffffffff) return Status.DatabaseError;
    putU32(meta, 0, this.row.root);
    putU32(meta, 4, this.hash.root);
    putU32(meta, 8, this.eid.root);
    putU32(meta, 12, this.apld.root);
    putU32(meta, nextOff, this.next);
    putU32(meta, genOff, gen);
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

  // put appends row under the next row id and indexes hash.
  // A hash already stored is left as it is.
  put(hash: Uint8Array, row: MsgRow): Status {
    if (hash.byteLength !== hashBytes) return Status.InvalidParam;
    const [have, gst] = this.hash.get(hash);
    if (gst !== Status.Success) return gst;
    if (have !== undefined) return Status.Success;
    const rowId = this.next;
    if (rowId > 0xffffffff) return Status.DatabaseError;

    // The row id advances only after the hash, eid, and apld keys match.
    const pst = this.#putRow(rowId, hash, row, true);
    if (pst !== Status.Success) return pst;
    putBE(idKey, 0, rowId);
    const ist = this.hash.put(hash, idKey);
    if (ist !== Status.Success) {
      putBE(idKey, 0, rowId);
      this.row.remove(idKey);
      return ist;
    }
    const xst = this.#index(rowId, row);
    if (xst !== Status.Success) {
      this.#unindex(rowId, row);
      this.hash.remove(hash);
      putBE(idKey, 0, rowId);
      this.row.remove(idKey);
      return xst;
    }
    this.next = rowId + 1;
    return Status.Success;
  }

  // get returns the row for hash, or undefined when it is absent.
  get(hash: Uint8Array): ValStat<MsgRow | undefined> {
    const [id, st] = this.#idOf(hash);
    if (st !== Status.Success) return err(st);
    if (id === undefined) return ok(undefined);
    const [hit, hst] = this.#at(id);
    if (hst !== Status.Success) return err(hst);
    return ok(hit?.row);
  }

  // has reports whether hash is stored. It does not read the body.
  has(hash: Uint8Array): ValStat<boolean> {
    const [id, st] = this.#idOf(hash);
    if (st !== Status.Success) return err(st);
    return ok(id !== undefined);
  }

  // del removes each hash. A missing hash is success.
  del(hashes: Iterable<Uint8Array>): Status {
    for (const hash of hashes) {
      const st = this.#del(hash);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  }

  // list returns archive rows. apld filters by that letter. body defaults to true.
  list(opts?: ListMsgsOpts): ValStat<MsgHit[]> {
    const apld = opts?.apld;
    if (apld !== undefined && !isApld(apld)) return err(Status.InvalidParam);
    const body = opts?.body !== false;
    if (apld === undefined) return this.#listAll(body);
    return this.#listApld(apld, body);
  }

  // count counts rows, or only those with apld.
  count(apld?: number): ValStat<number> {
    if (apld !== undefined && !isApld(apld)) return err(Status.InvalidParam);
    const tree = apld === undefined ? this.row : this.apld;
    const pre = apld === undefined ? new Uint8Array(0) : Uint8Array.of(apld);
    let n = 0;
    const st = tree.scan(pre, () => {
      n++;
      return true;
    });
    if (st !== Status.Success) return err(st);
    return ok(n);
  }

  // keys returns every hash. The bodies stay unread.
  keys(): ValStat<Uint8Array[]> {
    const out: Uint8Array[] = [];
    let fail = Status.Success;
    const st = this.hash.scan(new Uint8Array(0), (key) => {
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
  last(eid: Uint8Array): ValStat<MsgHit | undefined> {
    if (eid.byteLength < 1 || eid.byteLength > eidMaxLen) {
      return err(Status.InvalidParam);
    }
    const pre = eidPre(eid);
    const end = eidEnd(pre);
    let found: Uint8Array | undefined;
    const st = this.eid.rscan(pre, end, (key) => {
      found = key.slice();
      return false;
    });
    if (st !== Status.Success) return err(st);
    if (found === undefined) return ok(undefined);
    if (found.byteLength !== pre.byteLength + 20) {
      return err(Status.InvalidMessage);
    }
    const [hit, rst] = this.#at(readBE(found, found.byteLength - 4));
    if (rst !== Status.Success) return err(rst);
    if (hit === undefined) return err(Status.DatabaseError);
    return ok(hit);
  }

  // mark sets apld on each hash. A missing hash is skipped. err is kept only for an error.
  mark(hashes: Iterable<Uint8Array>, apld: number, code?: number): Status {
    if (!isApld(apld)) return Status.InvalidParam;
    for (const hash of hashes) {
      const [row, st] = this.get(hash);
      if (st !== Status.Success) return st;
      if (row === undefined) continue;
      const next: MsgRow = {
        eid: row.eid,
        off: row.off,
        ctr: row.ctr,
        typ: row.typ,
        apld,
      };
      if (row.body !== undefined) next.body = row.body;
      if (row.rlm !== undefined) next.rlm = row.rlm;
      if (apld === apldError && code !== undefined) next.err = code;
      const [id, ist] = this.#idOf(hash);
      if (ist !== Status.Success) return ist;
      if (id === undefined) continue;

      // The row id stays. Only the apld letter moves.
      const ust = this.#unindex(id, row);
      if (ust !== Status.Success) return ust;
      const pst = this.#putRow(id, hash, next, false);
      if (pst !== Status.Success) {
        this.#index(id, row);
        return pst;
      }
      const xst = this.#index(id, next);
      if (xst !== Status.Success) {
        this.#unindex(id, next);
        this.#putRow(id, hash, row, false);
        this.#index(id, row);
        return xst;
      }
    }
    return Status.Success;
  }

  // wipe drops every message. The next row id returns to 1.
  wipe(): Status {
    const [row, rs] = Btree.create(this.pager);
    if (rs !== Status.Success || row === undefined) return rs;
    const [hash, hs] = Btree.create(this.pager);
    if (hs !== Status.Success || hash === undefined) return hs;
    const [eid, es] = Btree.create(this.pager);
    if (es !== Status.Success || eid === undefined) return es;
    const [apld, as] = Btree.create(this.pager);
    if (as !== Status.Success || apld === undefined) return as;
    this.row = row;
    this.hash = hash;
    this.eid = eid;
    this.apld = apld;
    this.next = 1;
    return Status.Success;
  }

  // putRow writes hash and row at rowId. edge is set when the id is new.
  #putRow(rowId: number, hash: Uint8Array, row: MsgRow, edge: boolean): Status {
    const [raw, rst] = encodeMsg(row);
    if (rst !== Status.Success || raw === undefined) return rst;
    const bytes = new Uint8Array(hashBytes + raw.byteLength);
    bytes.set(hash, 0);
    bytes.set(raw, hashBytes);
    const [cell, cst] = spillPut(this.pager, bytes, 4);
    if (cst !== Status.Success || cell === undefined) return cst;
    putBE(idKey, 0, rowId);
    return this.row.put(idKey, cell, edge);
  }

  // idOf returns the row id for hash, or undefined when the hash is absent.
  #idOf(hash: Uint8Array): ValStat<number | undefined> {
    if (hash.byteLength !== hashBytes) return err(Status.InvalidParam);
    const [raw, st] = this.hash.get(hash);
    if (st !== Status.Success) return err(st);
    if (raw === undefined) return ok(undefined);
    if (raw.byteLength !== 4) return err(Status.InvalidMessage);
    return ok(readBE(raw, 0));
  }

  // at reads the message stored at rowId.
  #at(rowId: number): ValStat<MsgHit | undefined> {
    putBE(idKey, 0, rowId);
    const [cell, st] = this.row.get(idKey);
    if (st !== Status.Success) return err(st);
    if (cell === undefined) return ok(undefined);
    return this.#hit(cell);
  }

  // hit reads a message cell. The hash is the first 32 bytes.
  #hit(cell: Uint8Array): ValStat<MsgHit> {
    const [raw, st] = spillTake(this.pager, cell);
    if (st !== Status.Success || raw === undefined) return err(st);
    if (raw.byteLength < hashBytes) return err(Status.InvalidMessage);
    const [row, rst] = decodeMsg(raw.subarray(hashBytes));
    if (rst !== Status.Success || row === undefined) return err(rst);
    return ok({ hash: raw.subarray(0, hashBytes).slice(), row });
  }

  // del removes one hash, its row, and its index keys. A missing hash is success.
  #del(hash: Uint8Array): Status {
    const [id, ist] = this.#idOf(hash);
    if (ist !== Status.Success) return ist;
    if (id === undefined) return Status.Success;
    const [hit, hst] = this.#at(id);
    if (hst !== Status.Success) return hst;
    if (hit === undefined) return Status.DatabaseError;
    const ust = this.#unindex(id, hit.row);
    if (ust !== Status.Success) return ust;
    const hdel = this.hash.remove(hash);
    if (hdel !== Status.Success) {
      this.#index(id, hit.row);
      return hdel;
    }
    putBE(idKey, 0, id);
    const rdel = this.row.remove(idKey);
    if (rdel !== Status.Success) {
      putBE(idKey, 0, id);
      this.hash.put(hash, idKey.slice());
      this.#index(id, hit.row);
      return rdel;
    }
    return Status.Success;
  }

  // index inserts the eid and apld keys for rowId.
  #index(rowId: number, row: MsgRow): Status {
    const [key, st] = eidKey(row, rowId);
    if (st !== Status.Success || key === undefined) return st;
    const est = this.eid.put(key, emptyVal, true);
    if (est !== Status.Success) return est;
    return this.apld.put(apldKey(row.apld, rowId), emptyVal, true);
  }

  // unindex drops the eid and apld keys. A missing key is success.
  #unindex(rowId: number, row: MsgRow): Status {
    const [key, st] = eidKey(row, rowId);
    if (st !== Status.Success || key === undefined) return st;
    const est = this.eid.remove(key);
    if (est !== Status.Success) return est;
    return this.apld.remove(apldKey(row.apld, rowId));
  }

  // listAll returns every message in row-id order, optionally without the body.
  #listAll(body: boolean): ValStat<MsgHit[]> {
    const out: MsgHit[] = [];
    let fail = Status.Success;
    const st = this.row.scan(new Uint8Array(0), (key, cell) => {
      if (key.byteLength !== 4) {
        fail = Status.InvalidMessage;
        return false;
      }
      const [hit, rst] = this.#hit(cell);
      if (rst !== Status.Success || hit === undefined) {
        fail = rst;
        return false;
      }
      out.push(body ? hit : { hash: hit.hash, row: stripBody(hit.row) });
      return true;
    });
    if (st !== Status.Success) return err(st);
    if (fail !== Status.Success) return err(fail);
    return ok(out);
  }

  // listApld returns messages whose apld letter is apld.
  #listApld(apld: number, body: boolean): ValStat<MsgHit[]> {
    const out: MsgHit[] = [];
    let fail = Status.Success;
    const st = this.apld.scan(Uint8Array.of(apld), (key) => {
      if (key.byteLength !== 5) {
        fail = Status.InvalidMessage;
        return false;
      }
      const [hit, rst] = this.#at(readBE(key, 1));
      if (rst !== Status.Success || hit === undefined) {
        fail = rst === Status.Success ? Status.DatabaseError : rst;
        return false;
      }
      out.push(body ? hit : { hash: hit.hash, row: stripBody(hit.row) });
      return true;
    });
    if (st !== Status.Success) return err(st);
    if (fail !== Status.Success) return err(fail);
    return ok(out);
  }
}
