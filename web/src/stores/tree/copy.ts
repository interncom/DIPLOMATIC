// Copies an existing catalog and protocol database into the tree files once.

import { b64tob, bytesEqual, htob } from "../../shared/binary";
import { Decoder } from "../../shared/codec";
import { eidCodec, makeEID } from "../../shared/codecs/eid";
import type { IKDM } from "../../shared/codecs/kdm";
import type { HostRow } from "../../shared/blockpile/dbs/hostrow";
import type { RealmRow } from "../../shared/blockpile/dbs/realmrow";
import { hashBytes, Status } from "../../shared/consts";
import type {
  EntityID,
  Hash,
  IMessageHead,
  ISubscriptionMetadata,
} from "../../shared/types";
import { nullKDM } from "../../shared/crypto/derivation";
import type {
  IDownloadMessage,
  IStorableMessage,
  IStoredMessageWrite,
} from "../../types";
import { apldFromStored } from "../../types";
import { isDefaultRealm } from "../cursor";
import { decodeAccount, type IDBAccountStore } from "../idb/account";
import { META_DB_NAME } from "../idb/names";
import {
  ACCOUNTS_TABLE,
  DOWNLOAD_QUEUE_TABLE,
  HOST_SEQS_TABLE,
  HOSTS_TABLE,
  MESSAGES_TABLE,
  REALMS_TABLE,
  UPLOAD_QUEUE_TABLE,
} from "../idb/store";
import { decodeRealm, realmLabel } from "../realm";
import type { DataTree } from "./data";

const batchMax = 32;
const batchBytes = 1 << 20;

// copyData copies the non-tree protocol database into tree when those stores are empty.
export async function copyData(tree: DataTree): Promise<Status> {
  const from = sourceName(tree.name);
  if (from === undefined) return Status.Success;
  let old: IDBDatabase | undefined;
  try {
    old = await openExisting(from);
  } catch (e) {
    console.warn(`[DIPLOMATIC] could not open ${from} to copy`, e);
    return Status.DatabaseError;
  }
  if (old === undefined) return Status.Success;
  try {
    const st = await copyFrom(tree, old);
    if (st !== Status.Success) {
      console.warn(`[DIPLOMATIC] copy of ${from} failed (${Status[st]})`);
    }
    return st;
  } finally {
    old.close();
  }
}

// copyMeta copies the non-tree catalog into store when meta-tree is still empty.
// The old catalog is opened by name. A missing database is left uncreated.
export async function copyMeta(
  store: IDBAccountStore,
  pages: IDBDatabase,
): Promise<Status> {
  if (!(await countZero(pages, "pages"))) return Status.Success;
  let old: IDBDatabase | undefined;
  try {
    old = await openExisting(META_DB_NAME);
  } catch {
    return Status.DatabaseError;
  }
  if (old === undefined) return Status.Success;
  try {
    const rows = await getAll(old, ACCOUNTS_TABLE);
    const accts = [];
    for (const raw of rows) {
      const acct = decodeAccount(raw);
      if (acct !== undefined) accts.push(acct);
    }
    await store.importRows(accts);
    return Status.Success;
  } catch {
    return Status.DatabaseError;
  } finally {
    old.close();
  }
}

// copyFrom copies old's protocol rows into tree. A store that already has pages is skipped.
export async function copyFrom(
  tree: DataTree,
  old: IDBDatabase,
): Promise<Status> {
  try {
    const msgsDone = await tree.msgsDone();
    if (!msgsDone) console.info(`[DIPLOMATIC] copying ${old.name}`);
    if (await tree.empty(tree.hostRows.name)) {
      const st = await copyHosts(tree, old);
      if (st !== Status.Success) return fail("hosts", st);
    }
    if (await tree.empty(tree.ups.name)) {
      const st = await copyUps(tree, old);
      if (st !== Status.Success) return fail("uploads", st);
    }
    if (await tree.empty(tree.dns.name)) {
      const st = await copyDns(tree, old);
      if (st !== Status.Success) return fail("downloads", st);
    }
    if (await tree.empty(tree.realmRows.name)) {
      const st = await copyRealms(tree, old);
      if (st !== Status.Success) return fail("realms", st);
    }
    // The mark is written after the last batch. Pages alone are not finished.
    if (!msgsDone) {
      const st = await copyMsgs(tree, old);
      if (st !== Status.Success) return fail("messages", st);
      const mst = await tree.markMsgs();
      if (mst !== Status.Success) return fail("messages", mst);
    }
    return Status.Success;
  } catch (e) {
    console.warn("[DIPLOMATIC] copy failed", e);
    return Status.DatabaseError;
  }
}

// fail logs which table rejected the copy and returns that status.
function fail(step: string, st: Status): Status {
  console.warn(`[DIPLOMATIC] copy ${step} failed (${Status[st]})`);
  return st;
}

// sourceName strips the -tree suffix. A name that is only that suffix is skipped.
function sourceName(treeName: string): string | undefined {
  const suffix = "-tree";
  if (!treeName.endsWith(suffix) || treeName.length <= suffix.length) {
    return undefined;
  }
  return treeName.slice(0, -suffix.length);
}

// openExisting opens name at the version it already has.
// A database that does not exist yet is left uncreated.
function openExisting(name: string): Promise<IDBDatabase | undefined> {
  return new Promise((resolve, reject) => {
    let created = false;
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(name);
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    req.onupgradeneeded = () => {
      created = true;
      req.transaction?.abort();
    };
    req.onsuccess = () => {
      const db = req.result;
      if (!created) {
        resolve(db);
        return;
      }
      db.close();
      dropNew(name, resolve);
    };
    req.onerror = (ev) => {
      if (!created) {
        reject(
          req.error ?? new Error(`[DIPLOMATIC] IDB open failed (${name})`),
        );
        return;
      }
      ev.preventDefault();
      dropNew(name, resolve);
    };
  });
}

// dropNew deletes a database openExisting aborted while creating.
function dropNew(name: string, resolve: (db: undefined) => void): void {
  const del = indexedDB.deleteDatabase(name);
  del.onsuccess = () => resolve(undefined);
  del.onerror = () => resolve(undefined);
}

// copyHosts writes host rows and every cursor, including a stored zero.
async function copyHosts(tree: DataTree, old: IDBDatabase): Promise<Status> {
  const hosts = readHosts(await getAll(old, HOSTS_TABLE));
  const labels = new Set<string>();
  for (const row of hosts) labels.add(row.label);
  const cursors = readCursors(await getAll(old, HOST_SEQS_TABLE)).filter((
    cur,
  ) => labels.has(cur.host));
  if (hosts.length === 0 && cursors.length === 0) return Status.Success;
  return tree.write([tree.hostRows, tree.seqs], async () => {
    const hostTree = tree.hostRows.tree;
    const seqs = tree.seqs.tree;
    if (hostTree === undefined || seqs === undefined) {
      return Status.DatabaseError;
    }
    for (const row of hosts) {
      const st = await hostTree.put(row);
      if (st !== Status.Success) return st;
    }
    for (const cur of cursors) {
      const st = await seqs.put(cur.host, cur.label, cur.index, cur.lastSeq);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  });
}

// copyUps writes queued upload hashes.
async function copyUps(tree: DataTree, old: IDBDatabase): Promise<Status> {
  const grouped = new Map<string, Hash[]>();
  for (const raw of await getAll(old, UPLOAD_QUEUE_TABLE)) {
    const row = readUp(raw);
    if (row === undefined) continue;
    const list = grouped.get(row.host) ?? [];
    list.push(row.hash);
    grouped.set(row.host, list);
  }
  return tree.write([tree.ups], async () => {
    const ups = tree.ups.tree;
    if (ups === undefined) return Status.DatabaseError;
    for (const [host, hashes] of grouped) {
      const st = await ups.enq(host, hashes);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  });
}

// copyDns writes queued downloads.
async function copyDns(tree: DataTree, old: IDBDatabase): Promise<Status> {
  const msgs: IDownloadMessage[] = [];
  for (const raw of await getAll(old, DOWNLOAD_QUEUE_TABLE)) {
    const msg = readDn(raw);
    if (msg !== undefined) msgs.push(msg);
  }
  if (msgs.length === 0) return Status.Success;
  try {
    await tree.downloads.enq(msgs);
    return Status.Success;
  } catch {
    return Status.DatabaseError;
  }
}

// copyRealms writes realm counters, keeping older indexes.
async function copyRealms(tree: DataTree, old: IDBDatabase): Promise<Status> {
  const rows: RealmRow[] = [];
  for (const raw of await getAll(old, REALMS_TABLE)) {
    const realm = decodeRealm(raw);
    if (realm === undefined) continue;
    const row: RealmRow = { label: realm.label, index: realm.index };
    if (realm.prior !== undefined) row.prior = realm.prior;
    rows.push(row);
  }
  return tree.write([tree.realmRows], async () => {
    const realms = tree.realmRows.tree;
    if (realms === undefined) return Status.DatabaseError;
    for (const row of rows) {
      const st = await realms.put(row);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  });
}

// MsgPage is one batch of archive rows.
// more means the cursor stopped early.
// bad means a stored key did not decode, so the copy must not be marked done.
type MsgPage = {
  rows: IStorableMessage[];
  after: string;
  more: boolean;
  bad: boolean;
};

// copyMsgs copies the archive in batches so one flush does not hold every body.
async function copyMsgs(tree: DataTree, old: IDBDatabase): Promise<Status> {
  if (!old.objectStoreNames.contains(MESSAGES_TABLE)) return Status.Success;
  let after: string | undefined;
  for (;;) {
    const page = await readMsgBatch(old, after);
    if (page.bad) return Status.InvalidMessage;
    if (page.rows.length === 0) return Status.Success;
    const sts = await tree.messages.add(page.rows);
    for (const st of sts) {
      if (st !== Status.Success) return st;
    }
    if (!page.more) return Status.Success;
    after = page.after;
  }
}

// readMsgBatch reads the next archive rows after `after`. The key is the head hash.
function readMsgBatch(
  old: IDBDatabase,
  after: string | undefined,
): Promise<MsgPage> {
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = old.transaction(MESSAGES_TABLE, "readonly");
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    const range = after === undefined
      ? undefined
      : IDBKeyRange.lowerBound(after, true);
    const req = range === undefined
      ? tx.objectStore(MESSAGES_TABLE).openCursor()
      : tx.objectStore(MESSAGES_TABLE).openCursor(range);
    const rows: IStorableMessage[] = [];
    let bytes = 0;
    let last = "";
    req.onerror = () => reject(req.error ?? new Error("cursor"));
    req.onsuccess = () => {
      const cur = req.result;
      if (cur === null) {
        resolve({ rows, after: last, more: false, bad: false });
        return;
      }
      const key = typeof cur.key === "string" ? cur.key : undefined;
      if (key === undefined) {
        cur.continue();
        return;
      }
      let hash: Hash | undefined;
      try {
        hash = readHash(b64tob(key));
      } catch {
        hash = undefined;
      }
      const data = hash === undefined ? undefined : msgWrite(cur.value);
      if (hash === undefined || data === undefined) {
        resolve({ rows, after: last, more: false, bad: true });
        return;
      }
      const size = data.body?.byteLength ?? 0;
      if (
        rows.length > 0 &&
        (rows.length >= batchMax || bytes + size > batchBytes)
      ) {
        resolve({ rows, after: last, more: true, bad: false });
        return;
      }
      rows.push({ key: hash, data });
      bytes += size;
      last = key;
      cur.continue();
    };
  });
}

// readHosts keeps rows whose handle is a URL.
function readHosts(raws: unknown[]): HostRow[] {
  const out: HostRow[] = [];
  for (const raw of raws) {
    if (!isRec(raw) || typeof raw.label !== "string") continue;
    if (typeof raw.handle !== "string") continue;
    try {
      new URL(raw.handle);
    } catch {
      continue;
    }
    const row: HostRow = { label: raw.label, handle: raw.handle };
    if (
      typeof raw.idx === "number" && Number.isInteger(raw.idx) && raw.idx >= 0
    ) {
      row.idx = raw.idx;
    }
    if (typeof raw.clockOffset === "number") row.clockOffset = raw.clockOffset;
    if (isSub(raw.subscription)) row.sub = raw.subscription;
    out.push(row);
  }
  return out;
}

// readCursors keeps cursor rows. lastSeq may be zero.
function readCursors(
  raws: unknown[],
): { host: string; label: string; index: number; lastSeq: number }[] {
  const out = [];
  for (const raw of raws) {
    if (!isRec(raw) || typeof raw.host !== "string") continue;
    if (typeof raw.label !== "string") continue;
    if (typeof raw.index !== "number" || !Number.isInteger(raw.index)) continue;
    if (typeof raw.lastSeq !== "number" || !Number.isInteger(raw.lastSeq)) {
      continue;
    }
    if (raw.index < 0 || raw.lastSeq < 0) continue;
    out.push({
      host: raw.host,
      label: raw.label,
      index: raw.index,
      lastSeq: raw.lastSeq,
    });
  }
  return out;
}

// readUp reads one upload. The hash is stored as hex.
function readUp(raw: unknown): { host: string; hash: Hash } | undefined {
  if (!isRec(raw) || typeof raw.host !== "string") return undefined;
  if (typeof raw.hash !== "string") return undefined;
  let bytes: Uint8Array;
  try {
    bytes = htob(raw.hash);
  } catch {
    return undefined;
  }
  const hash = readHash(bytes);
  if (hash === undefined) return undefined;
  return { host: raw.host, hash };
}

// readDn reads one queued download.
function readDn(raw: unknown): IDownloadMessage | undefined {
  if (!isRec(raw) || typeof raw.host !== "string") return undefined;
  if (typeof raw.seq !== "number" || !(raw.kdm instanceof Uint8Array)) {
    return undefined;
  }
  if (!isRec(raw.head) || !(raw.head.eid instanceof Uint8Array)) {
    return undefined;
  }
  const eid = readEID(raw.head.eid);
  if (eid === undefined) return undefined;
  if (typeof raw.head.off !== "number" || typeof raw.head.ctr !== "number") {
    return undefined;
  }
  if (typeof raw.head.len !== "number") return undefined;
  const head: IMessageHead = {
    eid,
    off: raw.head.off,
    ctr: raw.head.ctr,
    len: raw.head.len,
  };
  if (typeof raw.head.typ === "string" && raw.head.typ !== "") {
    head.typ = raw.head.typ;
  }
  if (raw.head.hsh instanceof Uint8Array) head.hsh = raw.head.hsh;
  const msg: IDownloadMessage = {
    host: raw.host,
    seq: raw.seq,
    kdm: raw.kdm,
    head,
  };
  if (raw.headEnc instanceof Uint8Array) msg.headEnc = raw.headEnc;
  if (raw.headEncHash instanceof Uint8Array) {
    const hash = readHash(raw.headEncHash);
    if (hash !== undefined) msg.headEncHash = hash;
  }
  const realm = readRealm(raw.realm);
  if (realm !== undefined && !isDefaultRealm(realm)) msg.realm = realm;
  return msg;
}

// msgWrite reads one archive value. The hash is the cursor key, not a field.
function msgWrite(raw: unknown): IStoredMessageWrite | undefined {
  if (!isRec(raw) || !(raw.eid instanceof Uint8Array)) return undefined;
  const eid = readEID(raw.eid);
  if (eid === undefined) return undefined;
  const data: IStoredMessageWrite = { eid, apld: apldFromStored(raw.apld) };
  if (typeof raw.off === "number") data.off = raw.off;
  if (typeof raw.ctr === "number") data.ctr = raw.ctr;
  if (typeof raw.typ === "string" && raw.typ !== "") data.typ = raw.typ;
  if (raw.body instanceof Uint8Array && raw.body.byteLength > 0) {
    data.body = raw.body;
  }
  if (typeof raw.err === "number") data.err = raw.err;
  const rlm = realmLabel(raw.rlm);
  if (rlm !== undefined) data.rlm = rlm;
  return data;
}

// readRealm reads a realm KDM stored on a download.
function readRealm(raw: unknown): IKDM | undefined {
  if (!isRec(raw) || typeof raw.label !== "string") return undefined;
  if (typeof raw.index !== "number" || !Number.isInteger(raw.index)) {
    return undefined;
  }
  if (raw.index < 0) return undefined;
  if (raw.label === "" && raw.index === 0) return nullKDM;
  return { label: raw.label, index: raw.index };
}

// isSub accepts a subscription with numeric quotas.
function isSub(v: unknown): v is ISubscriptionMetadata {
  if (
    !isRec(v) || typeof v.term !== "number" || typeof v.elapsed !== "number"
  ) {
    return false;
  }
  if (!isRec(v.stat) || typeof v.stat.quota !== "number") return false;
  if (!isRec(v.dyn) || typeof v.dyn.quota !== "number") return false;
  return true;
}

// readEID checks that bytes are a canonical eid.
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

function isRec(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object";
}

// getAll reads every value in store. A missing store is an empty list.
function getAll(db: IDBDatabase, name: string): Promise<unknown[]> {
  if (!db.objectStoreNames.contains(name)) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(name, "readonly");
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    const req = tx.objectStore(name).getAll();
    req.onsuccess = () => {
      resolve(Array.isArray(req.result) ? req.result : []);
    };
    req.onerror = () => reject(req.error ?? new Error(name));
  });
}

// countZero reports whether store has no rows.
function countZero(db: IDBDatabase, name: string): Promise<boolean> {
  if (!db.objectStoreNames.contains(name)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(name, "readonly");
    } catch {
      resolve(false);
      return;
    }
    const req = tx.objectStore(name).count();
    req.onsuccess = () => resolve(req.result === 0);
    req.onerror = () => resolve(false);
  });
}
