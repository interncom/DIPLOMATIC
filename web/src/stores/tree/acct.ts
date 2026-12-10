// Account catalog rows stored in the meta-tree pager.

import {
  Accounts,
  acctGenOff,
  type AcctRow,
  type Ring,
  type RingEntry,
} from "../../shared/blockpile/dbs/accounts";
import { plainSeal } from "../../shared/blockpile/btree/pageseal";
import { Status } from "../../shared/consts";
import crypto from "../../crypto";
import { asChildKey, Purpose } from "../../shared/crypto/derivation";
import { asSealedMasterKey } from "../../shared/seed";
import type { ICrypto } from "../../shared/types";
import { err, ok, type ValStat } from "../../shared/valstat";
import type {
  AuthenticatorAttachmentName,
  EnrolledOs,
} from "../../shared/webauthn/common";
import type { Keyring, KeyringEntry } from "../../passkey/prf-store";
import { openAt } from "../idb/idbutil";
import { type Account, type AcctIO, IDBAccountStore } from "../idb/account";
import type { KeyTag } from "../keyTag";
import { treeMetaName } from "../idb/names";
import { Slot, txn } from "./file";

const metaTreeVersion = 1;
const pageStore = "pages";

// accountTree wraps an open meta-tree database.
export function accountTree(
  db: IDBDatabase,
  crypto: ICrypto,
): IDBAccountStore {
  return new IDBAccountStore(undefined, crypto, new TreeAcctIO(db));
}

// treeEntsFor returns the EntDB name for label from the meta-tree catalog.
export async function treeEntsFor(label: string): Promise<ValStat<string>> {
  const [store, st] = await openTreeAccount(crypto);
  if (st !== Status.Success) return err(st);
  try {
    return ok(await store.ensureEnts(label));
  } finally {
    store.close();
  }
}

// openTreeAccount opens the meta-tree catalog.
export async function openTreeAccount(
  crypto: ICrypto,
): Promise<ValStat<IDBAccountStore>> {
  if (typeof indexedDB === "undefined") return err(Status.DatabaseClosed);
  try {
    const db = await openAt(treeMetaName(), metaTreeVersion, upgradeMetaTree);
    return ok(new IDBAccountStore(undefined, crypto, new TreeAcctIO(db)));
  } catch {
    return err(Status.DatabaseError);
  }
}

// upgradeMetaTree creates the catalog page store.
function upgradeMetaTree(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains(pageStore)) db.createObjectStore(pageStore);
}

// TreeAcctIO reads and writes account rows in the catalog pager.
class TreeAcctIO implements AcctIO {
  readonly slot: Slot<Accounts>;

  // constructor opens the pager on db. seal leaves pages unchanged.
  constructor(private db: IDBDatabase, private seal = plainSeal) {
    this.slot = new Slot(
      pageStore,
      acctGenOff,
      (io, seal) => Accounts.create(io, seal),
      (io, seal) => Accounts.open(io, seal),
      seal,
    );
  }

  // close releases the pager and the database connection.
  close(): void {
    this.slot.close();
    this.db.close();
  }

  // get returns the account, or undefined when the label is absent.
  async get(label: string): Promise<Account | undefined> {
    const [row, st] = await this.#read(async (accts) => accts.get(label));
    if (st !== Status.Success) die(st);
    if (row === undefined) return undefined;
    const [acct, ast] = fromAcct(row);
    if (ast !== Status.Success) die(ast);
    if (acct === undefined) die(Status.DatabaseError);
    return acct;
  }

  // list returns every account row.
  async list(): Promise<Account[]> {
    const [rows, st] = await this.#read(async (accts) => accts.list());
    if (st !== Status.Success) die(st);
    if (rows === undefined) die(Status.DatabaseError);
    const out: Account[] = [];
    for (const row of rows) {
      const [acct, ast] = fromAcct(row);
      if (ast !== Status.Success) die(ast);
      if (acct === undefined) die(Status.DatabaseError);
      out.push(acct);
    }
    return out;
  }

  // put stores the account under its label.
  async put(row: Account): Promise<void> {
    await this.putAll([row]);
  }

  // putAll stores the accounts in one transaction. An empty list writes nothing.
  async putAll(rows: readonly Account[]): Promise<void> {
    if (rows.length === 0) return;
    const packed: AcctRow[] = [];
    for (const row of rows) {
      const [acct, st] = toAcct(row);
      if (st !== Status.Success) die(st);
      if (acct === undefined) die(Status.DatabaseError);
      packed.push(acct);
    }
    const wst = await this.#write(async (accts) => {
      for (const acct of packed) {
        const pst = await accts.put(acct);
        if (pst !== Status.Success) return pst;
      }
      return Status.Success;
    });
    if (wst !== Status.Success) die(wst);
  }

  // del removes the label. A missing label is success.
  async del(label: string): Promise<void> {
    const st = await this.#write(async (accts) => accts.del(label));
    if (st !== Status.Success) die(st);
  }

  // clear drops every account.
  async clear(): Promise<void> {
    const st = await this.#write(async (accts) => accts.wipe());
    if (st !== Status.Success) die(st);
  }

  // read runs body on the latest catalog. It does not flush.
  #read<T>(
    body: (accts: Accounts) => Promise<ValStat<T>>,
  ): Promise<ValStat<T>> {
    return txn(this.db, [this.slot], "readonly", this.seal, false, async () => {
      const accts = this.slot.tree;
      if (accts === undefined) return err(Status.DatabaseError);
      return body(accts);
    });
  }

  // write runs body and flushes the catalog in one transaction.
  async #write(body: (accts: Accounts) => Promise<Status>): Promise<Status> {
    const [, st] = await txn(
      this.db,
      [this.slot],
      "readwrite",
      this.seal,
      true,
      async () => {
        const accts = this.slot.tree;
        if (accts === undefined) return err(Status.DatabaseError);
        const mst = await body(accts);
        if (mst !== Status.Success) return err(mst);
        return ok(0);
      },
    );
    return st;
  }
}

// die throws a catalog failure. Account methods reject instead of returning it.
function die(st: Status): never {
  throw new Error(`[DIPLOMATIC] ${Status[st]}`);
}

// toAcct packs an account into the catalog row.
function toAcct(row: Account): ValStat<AcctRow> {
  const out: AcctRow = { label: row.label };
  if (row.acct !== undefined) out.acct = row.acct;
  if (row.data !== undefined) out.data = row.data;
  if (row.ents !== undefined) out.ents = row.ents;
  if (row.keyTag !== undefined) {
    out.nonce = row.keyTag.n;
    out.fingerprint = row.keyTag.h;
  }
  if (row.keyring !== undefined) {
    const [ring, st] = toRing(row.keyring);
    if (st !== Status.Success) return err(st);
    out.ring = ring;
  }
  return ok(out);
}

// fromAcct unpacks a catalog row. Brands are checked on the way out.
function fromAcct(row: AcctRow): ValStat<Account> {
  const out: Account = { label: row.label };
  if (row.acct !== undefined) out.acct = row.acct;
  if (row.data !== undefined) out.data = row.data;
  if (row.ents !== undefined) out.ents = row.ents;
  if (row.nonce !== undefined || row.fingerprint !== undefined) {
    if (row.nonce === undefined || row.fingerprint === undefined) {
      return err(Status.InvalidMessage);
    }
    const [h, st] = asChildKey(row.fingerprint, Purpose.Fingerprint);
    if (st !== Status.Success) return err(st);
    if (h === undefined) return err(Status.DatabaseError);
    const tag: KeyTag = { n: row.nonce, h };
    out.keyTag = tag;
  }
  if (row.ring !== undefined) {
    const [ring, st] = fromRing(row.ring);
    if (st !== Status.Success) return err(st);
    out.keyring = ring;
  }
  return ok(out);
}

// toRing packs the keyring. sealedMaster is stored as sealed.
function toRing(ring: Keyring): ValStat<Ring> {
  const entries: RingEntry[] = [];
  for (const e of ring.entries) {
    const entry: RingEntry = {
      sealed: e.sealedMaster,
      credId: e.credId,
      tag: e.tag,
      enrolledAt: e.enrolledAt,
    };
    if (e.userId !== undefined) entry.userId = e.userId;
    if (e.nick !== undefined) entry.nick = e.nick;
    if (e.lastUsedAt !== undefined) entry.lastUsedAt = e.lastUsedAt;
    if (e.attachment !== undefined) entry.attachment = e.attachment;
    if (e.transports !== undefined && e.transports.length > 0) {
      entry.transports = e.transports;
    }
    if (e.aaguid !== undefined) entry.aaguid = e.aaguid;
    if (e.enrolledOs !== undefined) entry.enrolledOs = e.enrolledOs;
    entries.push(entry);
  }
  return ok({ salt: ring.salt, entries });
}

// fromRing unpacks the keyring and brands the seal and the bind tag.
function fromRing(ring: Ring): ValStat<Keyring> {
  const entries: KeyringEntry[] = [];
  for (const e of ring.entries) {
    const [entry, st] = fromEntry(e);
    if (st !== Status.Success) return err(st);
    if (entry === undefined) return err(Status.DatabaseError);
    entries.push(entry);
  }
  return ok({ salt: ring.salt, entries });
}

// fromEntry unpacks one binding.
function fromEntry(e: RingEntry): ValStat<KeyringEntry> {
  const [sealedMaster, sst] = asSealedMasterKey(e.sealed);
  if (sst !== Status.Success) return err(sst);
  if (sealedMaster === undefined) return err(Status.DatabaseError);
  const [tag, tst] = asChildKey(e.tag, Purpose.BindTag);
  if (tst !== Status.Success) return err(tst);
  if (tag === undefined) return err(Status.DatabaseError);
  const out: KeyringEntry = {
    type: "prf",
    sealedMaster,
    credId: e.credId,
    tag,
    enrolledAt: e.enrolledAt,
  };
  if (e.userId !== undefined) out.userId = e.userId;
  if (e.nick !== undefined) out.nick = e.nick;
  if (e.lastUsedAt !== undefined) out.lastUsedAt = e.lastUsedAt;
  const attachment = readAtt(e.attachment);
  if (attachment !== undefined) out.attachment = attachment;
  if (e.transports !== undefined && e.transports.length > 0) {
    out.transports = e.transports;
  }
  if (e.aaguid !== undefined) out.aaguid = e.aaguid;
  const os = readOs(e.enrolledOs);
  if (os !== undefined) out.enrolledOs = os;
  return ok(out);
}

// readAtt accepts the two attachment names.
function readAtt(
  v: string | undefined,
): AuthenticatorAttachmentName | undefined {
  if (v === "platform" || v === "cross-platform") return v;
  return undefined;
}

// readOs accepts the stored OS names.
function readOs(v: string | undefined): EnrolledOs | undefined {
  if (
    v === "ios" || v === "macos" || v === "android" || v === "windows" ||
    v === "linux" || v === "other"
  ) {
    return v;
  }
  return undefined;
}
