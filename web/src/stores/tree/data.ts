// Protocol tables for one account. Each pager is an object store in data-<acct>-tree.

import { bytesEqual } from "../../shared/binary";
import { fileGenOff } from "../../shared/blockpile/btree/btreefile";
import { Decoder } from "../../shared/codec";
import { eidCodec, makeEID } from "../../shared/codecs/eid";
import type { IKDM } from "../../shared/codecs/kdm";
import { Dns } from "../../shared/blockpile/dbs/dns";
import type { DnRow } from "../../shared/blockpile/dbs/dnrow";
import { Hosts } from "../../shared/blockpile/dbs/hosts";
import type { HostRow } from "../../shared/blockpile/dbs/hostrow";
import { msgGenOff } from "../../shared/blockpile/dbs/msgs";
import { Msgs } from "../../shared/blockpile/dbs/msgs";
import {
  apldApplied,
  apldError,
  type MsgHit,
  type MsgRow,
} from "../../shared/blockpile/dbs/msgrow";
import type { PageSeal } from "../../shared/blockpile/btree/pageseal";
import { Realms } from "../../shared/blockpile/dbs/realms";
import type { RealmRow } from "../../shared/blockpile/dbs/realmrow";
import { Seqs } from "../../shared/blockpile/dbs/seqs";
import type { SeqRow } from "../../shared/blockpile/dbs/tabkey";
import { Ups } from "../../shared/blockpile/dbs/ups";
import { hashBytes, Status } from "../../shared/consts";
import { nullKDM } from "../../shared/crypto/derivation";
import type {
  EntityID,
  Hash,
  ICrypto,
  IHostConnectionInfo,
  IHostMetadata,
  IMessageHead,
} from "../../shared/types";
import { err, ok, type ValStat } from "../../shared/valstat";
import type {
  ApldState,
  HostSeqsUpdate,
  IDownloadMessage,
  IDownloadQueue,
  IHostRow,
  IHostStore,
  IMessageStore,
  IStorableMessage,
  IStoredMessage,
  IStoredMessageData,
  IStoredMessageWrite,
  IUploadQueue,
  ListMsgsOpts,
} from "../../types";
import {
  APLD_APPLIED,
  APLD_ERROR,
  APLD_PENDING,
  toStoredMessage,
} from "../../types";
import { openAt } from "../idb/idbutil";
import { nextCursor, projectCursors, type RealmCursor } from "../cursor";
import { type IRealm, type IRealmStore, realmLabel } from "../realm";
import { advanceRealm } from "../realm";
import { Held, PageSlot, Slot, txn } from "./file";

const dataTreeVersion = 2;

const storeMsgs = "msgs";
const storeHosts = "hosts";
const storeSeqs = "seqs";
const storeUps = "ups";
const storeDns = "dns";
const storeRealms = "realms";
const storeMark = "mark";

// PagerSeals is one PageSeal per protocol file.
export type PagerSeals = {
  msgs: PageSeal;
  hosts: PageSeal;
  seqs: PageSeal;
  ups: PageSeal;
  dns: PageSeal;
  realms: PageSeal;
};

// sealsOf uses one seal for every file, or the seals it was given.
function sealsOf(seal: PageSeal | PagerSeals): PagerSeals {
  if ("open" in seal) {
    return {
      msgs: seal,
      hosts: seal,
      seqs: seal,
      ups: seal,
      dns: seal,
      realms: seal,
    };
  }
  return seal;
}
// copiedKey is the archive-copy record. It is written after the last batch.
const copiedKey = "msgs";

// DataTree is the six protocol pagers for one account.
export class DataTree {
  // walk is the pager walk in progress. The next one waits for it.
  #walk: Promise<void> = Promise.resolve();
  readonly name: string;
  readonly hosts: IHostStore<URL>;
  readonly uploads: IUploadQueue;
  readonly downloads: IDownloadQueue;
  readonly messages: IMessageStore;
  readonly realms: IRealmStore;
  readonly msgs: PageSlot<Msgs>;
  readonly hostRows: Slot<Hosts>;
  readonly seqs: Slot<Seqs>;
  readonly ups: Slot<Ups>;
  readonly dns: Slot<Dns>;
  readonly realmRows: Slot<Realms>;

  // constructor binds the open database. Stores are created on the first use.
  constructor(
    private db: IDBDatabase,
    crypto: ICrypto,
    seal: PageSeal | PagerSeals,
  ) {
    const seals = sealsOf(seal);
    this.name = db.name;
    this.msgs = new PageSlot(
      storeMsgs,
      msgGenOff,
      (io, seal) => Msgs.create(io, seal),
      (io, seal) => Msgs.open(io, seal),
      seals.msgs,
    );
    this.hostRows = new Slot(
      storeHosts,
      fileGenOff,
      (io, seal) => Hosts.create(io, seal),
      (io, seal) => Hosts.open(io, seal),
      seals.hosts,
    );
    this.seqs = new Slot(
      storeSeqs,
      fileGenOff,
      (io, seal) => Seqs.create(io, seal),
      (io, seal) => Seqs.open(io, seal),
      seals.seqs,
    );
    this.ups = new Slot(
      storeUps,
      fileGenOff,
      (io, seal) => Ups.create(io, seal),
      (io, seal) => Ups.open(io, seal),
      seals.ups,
    );
    this.dns = new Slot(
      storeDns,
      fileGenOff,
      (io, seal) => Dns.create(io, seal),
      (io, seal) => Dns.open(io, seal),
      seals.dns,
    );
    this.realmRows = new Slot(
      storeRealms,
      fileGenOff,
      (io, seal) => Realms.create(io, seal),
      (io, seal) => Realms.open(io, seal),
      seals.realms,
    );
    this.hosts = new TreeHosts(this);
    this.uploads = new TreeUps(this);
    this.downloads = new TreeDns(this);
    this.messages = new TreeMsgs(this, crypto);
    this.realms = new TreeRealms(this);
  }

  // read runs body on the latest images. It does not flush.
  read<T>(
    slots: readonly Held[],
    body: () => Promise<ValStat<T>>,
  ): Promise<ValStat<T>> {
    const seal = slots[0]?.seal ?? this.msgs.seal;
    return this.#after(() =>
      txn(this.db, slots, "readonly", seal, false, body)
    );
  }

  // write runs body and flushes those pagers in one transaction.
  async write(
    slots: readonly Held[],
    body: () => Promise<Status>,
  ): Promise<Status> {
    const seal = slots[0]?.seal ?? this.msgs.seal;
    const [, st] = await this.#after(() =>
      txn(
        this.db,
        slots,
        "readwrite",
        seal,
        true,
        async () => {
          const mst = await body();
          if (mst !== Status.Success) return err(mst);
          return ok(0);
        },
      )
    );
    return st;
  }

  // after runs job once the pager walk already in progress has finished.
  #after<T>(job: () => Promise<T>): Promise<T> {
    const prev = this.#walk;
    const run = prev.then(job, job);

    // A failed walk still lets the next one start.
    this.#walk = run.then(() => {}, () => {});
    return run;
  }

  // msgsDone reports whether the archive copy has finished.
  msgsDone(): Promise<boolean> {
    return readMark(this.db);
  }

  // markMsgs records that the archive copy has finished.
  markMsgs(): Promise<Status> {
    return writeMark(this.db);
  }

  // empty reports whether name has no pages yet.
  empty(name: string): Promise<boolean> {
    return new Promise((resolve) => {
      let tx: IDBTransaction;
      try {
        tx = this.db.transaction(name, "readonly");
      } catch {
        resolve(false);
        return;
      }
      const req = tx.objectStore(name).count();
      req.onsuccess = () => resolve(req.result === 0);
      req.onerror = () => resolve(false);
    });
  }

  // noteVersion calls fn when another connection upgrades this database.
  noteVersion(fn: () => void): void {
    this.db.onversionchange = () => fn();
  }

  // close releases the pagers and the database connection.
  close(): void {
    this.msgs.close();
    this.hostRows.close();
    this.seqs.close();
    this.ups.close();
    this.dns.close();
    this.realmRows.close();
    this.db.close();
  }
}

// openDataTree opens data-<acct>-tree, creating its six stores when missing.
export async function openDataTree(
  name: string,
  crypto: ICrypto,
  seal: PageSeal | PagerSeals,
): Promise<ValStat<DataTree>> {
  if (typeof indexedDB === "undefined") return err(Status.DatabaseClosed);
  try {
    const db = await openAt(name, dataTreeVersion, upgradeDataTree);
    return ok(new DataTree(db, crypto, seal));
  } catch {
    return err(Status.DatabaseError);
  }
}

// upgradeDataTree creates a store per protocol pager, plus the copy mark.
function upgradeDataTree(db: IDBDatabase): void {
  for (
    const name of [
      storeMsgs,
      storeHosts,
      storeSeqs,
      storeUps,
      storeDns,
      storeRealms,
      storeMark,
    ]
  ) {
    if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
  }
}

// readMark reports whether the archive copy record is present.
function readMark(db: IDBDatabase): Promise<boolean> {
  return new Promise((resolve) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(storeMark, "readonly");
    } catch {
      resolve(false);
      return;
    }
    const req = tx.objectStore(storeMark).get(copiedKey);
    req.onsuccess = () => resolve(req.result !== undefined);
    req.onerror = () => resolve(false);
  });
}

// writeMark stores the archive copy record.
function writeMark(db: IDBDatabase): Promise<Status> {
  return new Promise((resolve) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(storeMark, "readwrite");
    } catch {
      resolve(Status.DatabaseError);
      return;
    }
    tx.oncomplete = () => resolve(Status.Success);
    tx.onerror = () => resolve(Status.DatabaseError);
    tx.onabort = () => resolve(Status.DatabaseError);
    const req = tx.objectStore(storeMark).put(Uint8Array.of(1), copiedKey);
    req.onerror = () => resolve(Status.DatabaseError);
  });
}

// die throws a storage failure. The protocol methods that return no status reject.
function die(st: Status): never {
  throw new Error(`[DIPLOMATIC] ${Status[st]}`);
}

// TreeHosts serves host rows and their cursors from two pagers.
class TreeHosts implements IHostStore<URL> {
  constructor(private data: DataTree) {}

  // add upserts the host. The same handle and idx keeps cursors.
  async add(info: IHostConnectionInfo<URL>): Promise<boolean> {
    let kept = false;
    const st = await this.data.write(
      [this.data.hostRows, this.data.seqs],
      async () => {
        const hosts = this.data.hostRows.tree;
        const seqs = this.data.seqs.tree;
        if (hosts === undefined || seqs === undefined) {
          return Status.DatabaseError;
        }
        const [prev, pst] = await hosts.get(info.label);
        if (pst !== Status.Success) return pst;
        kept = prev !== undefined &&
          prev.handle === info.handle.href &&
          (prev.idx ?? 0) === (info.idx ?? 0);
        const row = hostWrite(info, kept ? prev : undefined);
        const wst = await hosts.put(row);
        if (wst !== Status.Success) return wst;
        if (kept) return Status.Success;
        return await seqs.drop(info.label);
      },
    );
    if (st !== Status.Success) die(st);
    return kept;
  }

  // get returns the host with its cursors joined on.
  async get(label: string): Promise<IHostRow<URL> | undefined> {
    const [row, st] = await this.data.read(
      [this.data.hostRows, this.data.seqs],
      () => this.#one(label),
    );
    if (st !== Status.Success) die(st);
    return row;
  }

  // del removes the host and its cursors. Queues stay for the caller.
  async del(label: string): Promise<void> {
    const st = await this.data.write(
      [this.data.hostRows, this.data.seqs],
      async () => {
        const hosts = this.data.hostRows.tree;
        const seqs = this.data.seqs.tree;
        if (hosts === undefined || seqs === undefined) {
          return Status.DatabaseError;
        }
        const dst = await hosts.del(label);
        if (dst !== Status.Success) return dst;
        return await seqs.drop(label);
      },
    );
    if (st !== Status.Success) die(st);
  }

  // set writes clock offset and subscription. Cursors stay.
  async set(label: string, meta: IHostMetadata): Promise<Status> {
    return this.data.write([this.data.hostRows], async () => {
      const hosts = this.data.hostRows.tree;
      if (hosts === undefined) return Status.DatabaseError;
      const [prev, st] = await hosts.get(label);
      if (st !== Status.Success) return st;
      if (prev === undefined) return Status.NotFound;
      const row: HostRow = { label: prev.label, handle: prev.handle };
      if (prev.idx !== undefined) row.idx = prev.idx;
      row.clockOffset = meta.clockOffset;
      row.sub = meta.subscription;
      return await hosts.put(row);
    });
  }

  // list returns every host with its cursors joined on.
  async list(): Promise<IHostRow<URL>[]> {
    const [rows, st] = await this.data.read(
      [this.data.hostRows, this.data.seqs],
      async (): Promise<ValStat<IHostRow<URL>[]>> => {
        const hosts = this.data.hostRows.tree;
        const seqs = this.data.seqs.tree;
        if (hosts === undefined || seqs === undefined) {
          return err(Status.DatabaseError);
        }
        const [all, hst] = await hosts.list();
        if (hst !== Status.Success) return err(hst);
        if (all === undefined) return err(Status.DatabaseError);
        const out: IHostRow<URL>[] = [];
        for (const row of all) {
          const [curs, cst] = await seqs.list(row.label);
          if (cst !== Status.Success) return err(cst);
          if (curs === undefined) return err(Status.DatabaseError);
          const host = project(row, curs);
          if (host !== undefined) out.push(host);
        }
        return ok(out);
      },
    );
    if (st !== Status.Success) die(st);
    if (rows === undefined) die(Status.DatabaseError);
    return rows;
  }

  // wipe drops every host and every cursor.
  async wipe(): Promise<void> {
    const st = await this.data.write(
      [this.data.hostRows, this.data.seqs],
      async () => {
        const hosts = this.data.hostRows.tree;
        const seqs = this.data.seqs.tree;
        if (hosts === undefined || seqs === undefined) {
          return Status.DatabaseError;
        }
        const hst = await hosts.wipe();
        if (hst !== Status.Success) return hst;
        return await seqs.wipe();
      },
    );
    if (st !== Status.Success) die(st);
  }

  // touch advances one cursor. It does not rewind.
  async touch(label: string, seq: number, realm?: IKDM): Promise<void> {
    await this.recordSeqs(label, { lastSeq: seq }, realm);
  }

  // recordSeqs writes one cursor. A missing host is left alone.
  async recordSeqs(
    label: string,
    u: HostSeqsUpdate,
    realm?: IKDM,
  ): Promise<void> {
    const r = realm ?? nullKDM;
    const st = await this.data.write(
      [this.data.hostRows, this.data.seqs],
      async () => {
        const hosts = this.data.hostRows.tree;
        const seqs = this.data.seqs.tree;
        if (hosts === undefined || seqs === undefined) {
          return Status.DatabaseError;
        }
        const [host, hst] = await hosts.get(label);
        if (hst !== Status.Success) return hst;
        if (host === undefined) return Status.Success;
        const [cur, cst] = await seqs.get(label, r.label, r.index);
        if (cst !== Status.Success) return cst;
        const next = nextCursor(cur ?? 0, u);
        if (next === undefined) return Status.Success;
        return await seqs.put(label, r.label, r.index, next);
      },
    );
    if (st !== Status.Success) die(st);
  }

  // hasSeqs reports whether any cursor row is stored for this host.
  async hasSeqs(label: string): Promise<boolean> {
    const [yes, st] = await this.data.read(
      [this.data.seqs],
      async (): Promise<ValStat<boolean>> => {
        const seqs = this.data.seqs.tree;
        if (seqs === undefined) return err(Status.DatabaseError);
        return await seqs.has(label);
      },
    );
    if (st !== Status.Success || yes === undefined) die(st);
    return yes;
  }

  // one reads a host and its cursors.
  async #one(label: string): Promise<ValStat<IHostRow<URL> | undefined>> {
    const hosts = this.data.hostRows.tree;
    const seqs = this.data.seqs.tree;
    if (hosts === undefined || seqs === undefined) {
      return err(Status.DatabaseError);
    }
    const [row, st] = await hosts.get(label);
    if (st !== Status.Success) return err(st);
    if (row === undefined) return ok(undefined);
    const [curs, cst] = await seqs.list(label);
    if (cst !== Status.Success) return err(cst);
    if (curs === undefined) return err(Status.DatabaseError);
    return ok(project(row, curs));
  }
}

// hostWrite builds the stored host. kept means cursors and the old meta stay.
function hostWrite(
  info: IHostConnectionInfo<URL>,
  prev: HostRow | undefined,
): HostRow {
  const row: HostRow = { label: info.label, handle: info.handle.href };
  if (prev !== undefined) {
    if (prev.idx !== undefined) row.idx = prev.idx;
    if (prev.clockOffset !== undefined) row.clockOffset = prev.clockOffset;
    if (prev.sub !== undefined) row.sub = prev.sub;
    return row;
  }
  if (info.idx !== undefined) row.idx = info.idx;
  return row;
}

// project joins cursors onto a host. A bad handle is dropped.
function project(row: HostRow, curs: SeqRow[]): IHostRow<URL> | undefined {
  let handle: URL;
  try {
    handle = new URL(row.handle);
  } catch {
    return undefined;
  }
  const joined = projectCursors(cursorsOf(curs));
  const host: IHostRow<URL> = {
    label: row.label,
    handle,
    lastSeq: joined.lastSeq,
  };
  if (row.idx !== undefined) host.idx = row.idx;
  if (row.clockOffset !== undefined) host.clockOffset = row.clockOffset;
  if (row.sub !== undefined) host.subscription = row.sub;
  if (joined.seqs !== undefined) host.seqs = joined.seqs;
  return host;
}

// cursorsOf maps stored cursor rows onto the host row shape.
function cursorsOf(rows: SeqRow[]): RealmCursor[] {
  const out: RealmCursor[] = [];
  for (const row of rows) {
    out.push({ label: row.label, index: row.index, lastSeq: row.lastSeq });
  }
  return out;
}

// TreeUps is the upload queue.
class TreeUps implements IUploadQueue {
  constructor(private data: DataTree) {}

  async enq(host: string, hshs: Iterable<Hash>): Promise<void> {
    const hashes = [...hshs];
    const st = await this.data.write([this.data.ups], async () => {
      const ups = this.data.ups.tree;
      if (ups === undefined) return Status.DatabaseError;
      return await ups.enq(host, hashes);
    });
    if (st !== Status.Success) die(st);
  }

  async deq(host: string, hshs: Iterable<Hash>): Promise<void> {
    const hashes = [...hshs];
    const st = await this.data.write([this.data.ups], async () => {
      const ups = this.data.ups.tree;
      if (ups === undefined) return Status.DatabaseError;
      return await ups.deq(host, hashes);
    });
    if (st !== Status.Success) die(st);
  }

  async list(host: string): Promise<Hash[]> {
    const [raw, st] = await this.data.read(
      [this.data.ups],
      async (): Promise<ValStat<Uint8Array[]>> => {
        const ups = this.data.ups.tree;
        if (ups === undefined) return err(Status.DatabaseError);
        return await ups.list(host);
      },
    );
    if (st !== Status.Success || raw === undefined) die(st);
    const out: Hash[] = [];
    for (const item of raw) {
      const hash = readHash(item);
      if (hash === undefined) die(Status.InvalidMessage);
      out.push(hash);
    }
    return out;
  }

  async count(): Promise<number> {
    const [n, st] = await this.data.read(
      [this.data.ups],
      async (): Promise<ValStat<number>> => {
        const ups = this.data.ups.tree;
        if (ups === undefined) return err(Status.DatabaseError);
        return await ups.count();
      },
    );
    if (st !== Status.Success || n === undefined) die(st);
    return n;
  }

  async wipe(): Promise<void> {
    const st = await this.data.write([this.data.ups], async () => {
      const ups = this.data.ups.tree;
      if (ups === undefined) return Status.DatabaseError;
      return await ups.wipe();
    });
    if (st !== Status.Success) die(st);
  }
}

// TreeDns is the download queue.
class TreeDns implements IDownloadQueue {
  constructor(private data: DataTree) {}

  async enq(msgs: Iterable<IDownloadMessage>): Promise<void> {
    const rows: DnRow[] = [];
    for (const msg of msgs) {
      const row = dnOf(msg);
      if (row === undefined) die(Status.InvalidParam);
      rows.push(row);
    }
    const st = await this.data.write([this.data.dns], async () => {
      const dns = this.data.dns.tree;
      if (dns === undefined) return Status.DatabaseError;
      for (const row of rows) {
        const pst = await dns.put(row);
        if (pst !== Status.Success) return pst;
      }
      return Status.Success;
    });
    if (st !== Status.Success) die(st);
  }

  async deq(host: string, seqs: Iterable<number>, realm?: IKDM): Promise<void> {
    const list = [...seqs];
    const label = realm === undefined || realm.label === "" ? "" : realm.label;
    const index = realm === undefined ? 0 : realm.index;
    const st = await this.data.write([this.data.dns], async () => {
      const dns = this.data.dns.tree;
      if (dns === undefined) return Status.DatabaseError;
      return await dns.del(host, list, label, index);
    });
    if (st !== Status.Success) die(st);
  }

  async list(): Promise<IDownloadMessage[]> {
    const [rows, st] = await this.data.read(
      [this.data.dns],
      async (): Promise<ValStat<DnRow[]>> => {
        const dns = this.data.dns.tree;
        if (dns === undefined) return err(Status.DatabaseError);
        return await dns.list();
      },
    );
    if (st !== Status.Success || rows === undefined) die(st);
    const out: IDownloadMessage[] = [];
    for (const row of rows) {
      const msg = dnMsg(row);
      if (msg === undefined) die(Status.InvalidMessage);
      out.push(msg);
    }
    return out;
  }

  async count(): Promise<number> {
    const [n, st] = await this.data.read(
      [this.data.dns],
      async (): Promise<ValStat<number>> => {
        const dns = this.data.dns.tree;
        if (dns === undefined) return err(Status.DatabaseError);
        return await dns.count();
      },
    );
    if (st !== Status.Success || n === undefined) die(st);
    return n;
  }

  async wipe(): Promise<void> {
    const st = await this.data.write([this.data.dns], async () => {
      const dns = this.data.dns.tree;
      if (dns === undefined) return Status.DatabaseError;
      return await dns.wipe();
    });
    if (st !== Status.Success) die(st);
  }
}

// dnOf packs a queued download. The default realm omits its label.
function dnOf(msg: IDownloadMessage): DnRow | undefined {
  const row: DnRow = {
    host: msg.host,
    seq: msg.seq,
    kdm: msg.kdm,
    eid: msg.head.eid,
    off: msg.head.off,
    ctr: msg.head.ctr,
    typ: msg.head.typ ?? "",
    len: msg.head.len,
  };
  if (msg.head.hsh !== undefined) row.hsh = msg.head.hsh;
  if (msg.headEnc !== undefined) row.headEnc = msg.headEnc;
  if (msg.headEncHash !== undefined) row.headEncHash = msg.headEncHash;
  if (msg.realm !== undefined && msg.realm.label !== "") {
    row.label = msg.realm.label;
    row.index = msg.realm.index;
  } else if (msg.realm !== undefined && msg.realm.index !== 0) {
    row.label = msg.realm.label;
    row.index = msg.realm.index;
  }
  return row;
}

// dnMsg unpacks a queued download.
function dnMsg(row: DnRow): IDownloadMessage | undefined {
  const eid = readEID(row.eid);
  if (eid === undefined) return undefined;
  const head: IMessageHead = {
    eid,
    off: row.off,
    ctr: row.ctr,
    len: row.len,
  };
  if (row.typ !== "") head.typ = row.typ;
  if (row.hsh !== undefined) head.hsh = row.hsh;
  const msg: IDownloadMessage = {
    kdm: row.kdm,
    seq: row.seq,
    head,
    host: row.host,
  };
  if (row.headEnc !== undefined) msg.headEnc = row.headEnc;
  if (row.headEncHash !== undefined) {
    const hash = readHash(row.headEncHash);
    if (hash === undefined) return undefined;
    msg.headEncHash = hash;
  }
  if (
    (row.label !== undefined && row.label !== "") ||
    (row.index !== undefined && row.index !== 0)
  ) {
    msg.realm = { label: row.label ?? "", index: row.index ?? 0 };
  }
  return msg;
}

// TreeMsgs is the message archive.
class TreeMsgs implements IMessageStore {
  constructor(private data: DataTree, private crypto: ICrypto) {}

  async add(messages: IStorableMessage[]): Promise<Status[]> {
    const results: Status[] = [];
    const st = await this.data.write([this.data.msgs], async () => {
      results.length = 0;
      const msgs = this.data.msgs.tree;
      if (msgs === undefined) return Status.DatabaseError;
      for (const item of messages) {
        const row = msgOf(item.data);
        if (row === undefined) {
          results.push(Status.InvalidParam);
          continue;
        }
        results.push(await msgs.put(item.key, row));
      }
      return Status.Success;
    });
    if (st !== Status.Success) return messages.map(() => st);
    return results;
  }

  async get(key: Hash): Promise<IStoredMessage | undefined> {
    const [row, st] = await this.data.read(
      [this.data.msgs],
      async (): Promise<ValStat<MsgRow | undefined>> => {
        const msgs = this.data.msgs.tree;
        if (msgs === undefined) return err(Status.DatabaseError);
        return await msgs.get(key);
      },
    );
    if (st !== Status.Success) die(st);
    if (row === undefined) return undefined;
    return hitMsg({ hash: key, row }, this.crypto, true);
  }

  async has(key: Hash): Promise<boolean> {
    const [yes, st] = await this.data.read(
      [this.data.msgs],
      async (): Promise<ValStat<boolean>> => {
        const msgs = this.data.msgs.tree;
        if (msgs === undefined) return err(Status.DatabaseError);
        return await msgs.has(key);
      },
    );
    if (st !== Status.Success || yes === undefined) die(st);
    return yes;
  }

  async del(keys: Iterable<Hash>): Promise<void> {
    const hashes = [...keys];
    const st = await this.data.write([this.data.msgs], async () => {
      const msgs = this.data.msgs.tree;
      if (msgs === undefined) return Status.DatabaseError;
      return await msgs.del(hashes);
    });
    if (st !== Status.Success) die(st);
  }

  async list(opts?: ListMsgsOpts): Promise<IStoredMessage[]> {
    const body = opts?.body !== false;
    const letter = opts?.apld === undefined
      ? undefined
      : opts.apld.charCodeAt(0);
    const [hits, st] = await this.data.read(
      [this.data.msgs],
      async (): Promise<ValStat<MsgHit[]>> => {
        const msgs = this.data.msgs.tree;
        if (msgs === undefined) return err(Status.DatabaseError);
        return await msgs.list({ apld: letter, body });
      },
    );
    if (st !== Status.Success || hits === undefined) die(st);
    const out: IStoredMessage[] = [];
    for (const hit of hits) {
      const row = await hitMsg(hit, this.crypto, body);
      if (row === undefined) die(Status.InvalidMessage);
      out.push(row);
    }
    return out;
  }

  async count(apld?: ApldState): Promise<number> {
    const letter = apld === undefined ? undefined : apld.charCodeAt(0);
    const [n, st] = await this.data.read(
      [this.data.msgs],
      async (): Promise<ValStat<number>> => {
        const msgs = this.data.msgs.tree;
        if (msgs === undefined) return err(Status.DatabaseError);
        return await msgs.count(letter);
      },
    );
    if (st !== Status.Success || n === undefined) die(st);
    return n;
  }

  async listKeys(): Promise<Hash[]> {
    const [raw, st] = await this.data.read(
      [this.data.msgs],
      async (): Promise<ValStat<Uint8Array[]>> => {
        const msgs = this.data.msgs.tree;
        if (msgs === undefined) return err(Status.DatabaseError);
        return await msgs.keys();
      },
    );
    if (st !== Status.Success || raw === undefined) die(st);
    const out: Hash[] = [];
    for (const item of raw) {
      const hash = readHash(item);
      if (hash === undefined) die(Status.InvalidMessage);
      out.push(hash);
    }
    return out;
  }

  async last(eid: EntityID): Promise<IStoredMessage | undefined> {
    const [hit, st] = await this.data.read(
      [this.data.msgs],
      async (): Promise<ValStat<MsgHit | undefined>> => {
        const msgs = this.data.msgs.tree;
        if (msgs === undefined) return err(Status.DatabaseError);
        return await msgs.last(eid);
      },
    );
    if (st !== Status.Success) die(st);
    if (hit === undefined) return undefined;
    return hitMsg(hit, this.crypto, true);
  }

  async markApplied(keys: Iterable<Hash>): Promise<void> {
    const hashes = [...keys];
    const st = await this.data.write([this.data.msgs], async () => {
      const msgs = this.data.msgs.tree;
      if (msgs === undefined) return Status.DatabaseError;
      return await msgs.mark(hashes, apldApplied);
    });
    if (st !== Status.Success) die(st);
  }

  async markFailed(
    entries: Iterable<{ key: Hash; err: Status }>,
  ): Promise<void> {
    const rows = [...entries];
    const st = await this.data.write([this.data.msgs], async () => {
      const msgs = this.data.msgs.tree;
      if (msgs === undefined) return Status.DatabaseError;
      for (const row of rows) {
        const mst = await msgs.mark([row.key], apldError, row.err);
        if (mst !== Status.Success) return mst;
      }
      return Status.Success;
    });
    if (st !== Status.Success) die(st);
  }

  async wipe(): Promise<void> {
    const st = await this.data.write([this.data.msgs], async () => {
      const msgs = this.data.msgs.tree;
      if (msgs === undefined) return Status.DatabaseError;
      return await msgs.wipe();
    });
    if (st !== Status.Success) die(st);
    const mst = await this.data.markMsgs();
    if (mst !== Status.Success) die(mst);
  }
}

// msgOf packs an archive write. The default realm omits its label.
function msgOf(data: IStoredMessageWrite): MsgRow | undefined {
  const row: MsgRow = {
    eid: data.eid,
    off: data.off ?? 0,
    ctr: data.ctr ?? 0,
    typ: data.typ ?? "",
    apld: data.apld.charCodeAt(0),
  };
  if (data.body !== undefined && data.body.byteLength > 0) row.body = data.body;
  if (data.err !== undefined) row.err = data.err;
  const rlm = realmLabel(data.rlm);
  if (rlm !== undefined) row.rlm = rlm;
  return row;
}

// hitMsg turns a tree hit into the archive row the client reads.
async function hitMsg(
  hit: MsgHit,
  crypto: ICrypto,
  body: boolean,
): Promise<IStoredMessage | undefined> {
  const hash = readHash(hit.hash);
  const eid = readEID(hit.row.eid);
  if (hash === undefined || eid === undefined) return undefined;
  const data: IStoredMessageData = {
    eid,
    off: hit.row.off,
    ctr: hit.row.ctr,
    apld: apldOf(hit.row.apld),
  };
  if (hit.row.typ !== "") data.typ = hit.row.typ;
  if (body && hit.row.body !== undefined) data.body = hit.row.body;
  if (hit.row.err !== undefined) data.err = hit.row.err;
  const rlm = realmLabel(hit.row.rlm);
  if (rlm !== undefined) data.rlm = rlm;
  return toStoredMessage(hash, data, crypto, { body, len: hit.row.len });
}

// apldOf maps a stored letter onto the three archive states.
function apldOf(n: number): ApldState {
  if (n === apldApplied) return APLD_APPLIED;
  if (n === apldError) return APLD_ERROR;
  return APLD_PENDING;
}

// readEID checks that bytes are a canonical eid and returns that eid.
function readEID(bytes: Uint8Array): EntityID | undefined {
  const dec = new Decoder(bytes);
  const [parsed, st] = dec.readStruct(eidCodec);
  if (st !== Status.Success || parsed === undefined || !dec.done()) {
    return undefined;
  }
  const [again, se] = makeEID(parsed);
  if (se !== Status.Success || again === undefined) return undefined;
  if (!bytesEqual(again, bytes)) return undefined;
  return again;
}

// readHash checks a 32-byte blake3 and reattaches the Hash brand.
function readHash(bytes: Uint8Array): Hash | undefined {
  if (bytes.byteLength !== hashBytes) return undefined;
  const box: { hash?: Hash } = {};
  Object.assign(box, { hash: bytes });
  return box.hash;
}

// TreeRealms is the realm-counter table. put keeps older indexes.
class TreeRealms implements IRealmStore {
  constructor(private data: DataTree) {}

  async list(): Promise<IRealm[]> {
    const [rows, st] = await this.data.read(
      [this.data.realmRows],
      async (): Promise<ValStat<IRealm[]>> => {
        const realms = this.data.realmRows.tree;
        if (realms === undefined) return err(Status.DatabaseError);
        return realms.list();
      },
    );
    if (st !== Status.Success || rows === undefined) die(st);
    return rows;
  }

  async get(label: string): Promise<IRealm | undefined> {
    const [row, st] = await this.data.read(
      [this.data.realmRows],
      async (): Promise<ValStat<IRealm | undefined>> => {
        const realms = this.data.realmRows.tree;
        if (realms === undefined) return err(Status.DatabaseError);
        return realms.get(label);
      },
    );
    if (st !== Status.Success) die(st);
    return row;
  }

  async put(label: string, index: number): Promise<Status> {
    return this.data.write([this.data.realmRows], async () => {
      const realms = this.data.realmRows.tree;
      if (realms === undefined) return Status.DatabaseError;
      const [prev, gst] = await realms.get(label);
      if (gst !== Status.Success) return gst;
      const [next, st] = advanceRealm(label, prev, index);
      if (st !== Status.Success) return st;
      if (next === undefined) return Status.DatabaseError;
      const row: RealmRow = { label: next.label, index: next.index };
      if (next.prior !== undefined) row.prior = next.prior;
      return await realms.put(row);
    });
  }

  async wipe(): Promise<void> {
    const st = await this.data.write([this.data.realmRows], async () => {
      const realms = this.data.realmRows.tree;
      if (realms === undefined) return Status.DatabaseError;
      return realms.wipe();
    });
    if (st !== Status.Success) die(st);
  }
}
