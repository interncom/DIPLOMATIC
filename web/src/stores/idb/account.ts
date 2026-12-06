// Accounts table: one row per account, keyed by label. The default is "".
// The account key is the master seed for that label. Several can live in one app.
// The row stores a binding (the PRF keyring: seals of that key), not the key.
// The session enclave holds the plaintext. A passphrase seal would be another field.
//
// keyTag names the key, so setSeed / largeBlob restore cannot switch keys
// under that account. unlock() returns the account whose passkey was asserted.
// The client holds the open account.

import { bytesEqual } from "../../shared/binary";
import { Status } from "../../shared/consts";
import { Enclave, MUSEC_MIN_LEN } from "../../shared/crypto/enclave";
import type { ICrypto } from "../../shared/types";
import { err, ok, type ValStat } from "../../shared/valstat";
import type { PrfRp } from "../../shared/webauthn/prf";
import type { IAccountStore, SetSeedOpts } from "../../types";
import {
  cloneKeyring,
  decodeKeyring,
  type Keyring,
  type KeyringEntry,
  PrfSeedStore,
  type PrfSeedStoreOpts,
  touchKeyring,
} from "../../passkey/prf-store";
import {
  cloneKeyTag,
  decodeKeyTag,
  type KeyTag,
  keyTagMatches,
  makeKeyTag,
} from "../keyTag";
import { accountLabel } from "../label";
import { deleteDatabase } from "./idbutil";
import { assignEnts, placeAccount, treeDataName, treeEntsName } from "./names";
import { ACCOUNTS_TABLE } from "./store";

/**
 * One account: its label, catalog id, database names, key tag, and the
 * binding that unseals its key.
 */
export type Account = {
  label: string;
  /** Stable id. Database names are derived from this. */
  acct?: string;
  /** Protocol database name. */
  data?: string;
  /** EntDB name. Absent until EntDB is opened. */
  ents?: string;
  keyTag?: KeyTag;
  keyring?: Keyring;
};

// AcctIO is the catalog a store reads. The meta database and meta-tree both implement it.
export interface AcctIO {
  get(label: string): Promise<Account | undefined>;
  list(): Promise<Account[]>;
  put(row: Account): Promise<void>;
  // putAll writes every row in one transaction. An empty list writes nothing.
  putAll(rows: readonly Account[]): Promise<void>;
  del(label: string): Promise<void>;
  clear(): Promise<void>;
  close(): void;
}

function isRec(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object";
}

function strField(
  raw: Record<string, unknown>,
  key: string,
): string | undefined {
  const v = raw[key];
  if (typeof v !== "string" || v === "") return undefined;
  return v;
}

// Copies catalog fields the editor did not set.
function carry(cur: Account | undefined, next: Account): Account {
  if (cur === undefined) return next;
  if (next.acct === undefined) next.acct = cur.acct;
  if (next.data === undefined) next.data = cur.data;
  if (next.ents === undefined) next.ents = cur.ents;
  return next;
}

// Reads an account row.
export function decodeAccount(raw: unknown): Account | undefined {
  if (!isRec(raw) || typeof raw.label !== "string") return undefined;
  const row: Account = { label: raw.label };
  const acct = strField(raw, "acct");
  const data = strField(raw, "data");
  const ents = strField(raw, "ents");
  if (acct !== undefined) row.acct = acct;
  if (data !== undefined) row.data = data;
  if (ents !== undefined) row.ents = ents;
  const keyTag = decodeKeyTag(raw.keyTag);
  const keyring = decodeKeyring(raw.keyring);
  if (keyTag !== undefined) row.keyTag = keyTag;
  if (keyring !== undefined) row.keyring = keyring;
  return row;
}

type PasskeyCred = {
  label: string;
  salt: Uint8Array;
  sealedMaster: KeyringEntry["sealedMaster"];
  credId: Uint8Array;
};

// Collects passkeys that unseal an account.
// The same credId on two labels is InvalidParam.
function passkeyCreds(accts: Account[]): ValStat<PasskeyCred[]> {
  const out: PasskeyCred[] = [];
  for (const acct of accts) {
    const ring = acct.keyring;
    if (ring === undefined) continue;
    for (const e of ring.entries) {
      if (e.credId.byteLength === 0) continue;
      let same = false;
      for (const prev of out) {
        if (!bytesEqual(prev.credId, e.credId)) continue;
        if (prev.label !== acct.label) return err(Status.InvalidParam);
        same = true;
        break;
      }
      if (same) continue;
      out.push({
        label: acct.label,
        salt: ring.salt,
        sealedMaster: e.sealedMaster,
        credId: e.credId,
      });
    }
  }
  return ok(out);
}

function accountsFrom(raw: unknown): Account[] {
  if (!Array.isArray(raw)) return [];
  const out: Account[] = [];
  for (const item of raw) {
    const row = decodeAccount(item);
    if (row !== undefined) out.push(row);
  }
  return out;
}

// storedAccount is the object IndexedDB keeps. Absent sides are omitted.
function storedAccount(row: Account): {
  label: string;
  acct?: string;
  data?: string;
  ents?: string;
  keyTag?: KeyTag;
  keyring?: Keyring;
} {
  const out: {
    label: string;
    acct?: string;
    data?: string;
    ents?: string;
    keyTag?: KeyTag;
    keyring?: Keyring;
  } = { label: row.label };
  if (row.acct !== undefined) out.acct = row.acct;
  if (row.data !== undefined) out.data = row.data;
  if (row.ents !== undefined) out.ents = row.ents;
  if (row.keyTag !== undefined) out.keyTag = row.keyTag;
  if (row.keyring !== undefined) out.keyring = row.keyring;
  return out;
}

// idbAcctIO is the accounts object store.
function idbAcctIO(db: IDBDatabase): AcctIO {
  return {
    get(label) {
      const tx = db.transaction(ACCOUNTS_TABLE, "readonly");
      const store = tx.objectStore(ACCOUNTS_TABLE);
      return new Promise((resolve, reject) => {
        const req = store.get(label);
        req.onsuccess = () => resolve(decodeAccount(req.result));
        req.onerror = () => reject(req.error);
      });
    },
    list() {
      const tx = db.transaction(ACCOUNTS_TABLE, "readonly");
      const store = tx.objectStore(ACCOUNTS_TABLE);
      return new Promise((resolve, reject) => {
        const req = store.getAll();
        req.onsuccess = () => resolve(accountsFrom(req.result));
        req.onerror = () => reject(req.error);
      });
    },
    put(row) {
      const tx = db.transaction(ACCOUNTS_TABLE, "readwrite");
      const store = tx.objectStore(ACCOUNTS_TABLE);
      return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        store.put(storedAccount(row));
      });
    },
    putAll(rows) {
      if (rows.length === 0) return Promise.resolve();
      const tx = db.transaction(ACCOUNTS_TABLE, "readwrite");
      const store = tx.objectStore(ACCOUNTS_TABLE);
      return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        for (const row of rows) store.put(storedAccount(row));
      });
    },
    del(label) {
      const tx = db.transaction(ACCOUNTS_TABLE, "readwrite");
      const store = tx.objectStore(ACCOUNTS_TABLE);
      return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        store.delete(label);
      });
    },
    clear() {
      const tx = db.transaction(ACCOUNTS_TABLE, "readwrite");
      const store = tx.objectStore(ACCOUNTS_TABLE);
      return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        store.clear();
      });
    },
    close() {},
  };
}

export class IDBAccountStore implements IAccountStore {
  db: IDBDatabase | undefined;
  #crypto: ICrypto;
  #io: AcctIO;
  /** Closes the open protocol database before it is deleted. */
  #closeData: (() => void) | undefined;

  constructor(db: IDBDatabase | undefined, crypto: ICrypto, io?: AcctIO) {
    this.db = db;
    this.#crypto = crypto;
    if (io !== undefined) this.#io = io;
    else if (db !== undefined) this.#io = idbAcctIO(db);
    else throw new Error("[DIPLOMATIC] account store has no catalog");
  }

  // close releases the catalog connection. The IndexedDB catalog stays open.
  close(): void {
    this.#io.close();
  }

  // importRows writes catalog rows from another database, in one transaction.
  async importRows(rows: readonly Account[]): Promise<void> {
    await this.#io.putAll(rows);
  }

  // Closes the open protocol database before a seed wipe deletes it.
  setCloser(close: () => void) {
    this.#closeData = close;
  }

  /**
   * Mint an account key with {@link Enclave.fromRandom} and store its key tag.
   * A blank label is "". A label that already names a key is unchanged.
   * An existing keyring on that row is kept. musec is wiped.
   */
  async create(
    label: string,
    musec: Uint8Array,
  ): Promise<ValStat<Enclave>> {
    const [name, lst] = accountLabel(label);
    if (lst !== Status.Success || name === undefined) {
      musec.fill(0);
      return err(Status.InvalidParam);
    }
    const got = await this.#get(name);
    if (got?.keyTag !== undefined) {
      musec.fill(0);
      return err(Status.HashMismatch);
    }
    if (musec.byteLength < MUSEC_MIN_LEN) {
      musec.fill(0);
      return err(Status.InvalidParam);
    }
    const [enclave, est] = await Enclave.fromRandom(musec);
    if (est !== Status.Success) return err(est);
    return this.save(enclave, { label: name });
  }

  /**
   * Record the key tag for `opts.label`. Does not open the account.
   * Durable identity is the account keyring
   * ({@link openPrfStore} / {@link persistKeyring}), never plain seed.
   * The row is created on the first save. A later save must match that
   * account's key tag. `opts.persist` is ignored (kept for API compatibility).
   *
   * TODO(passphrase): when PRF is missing, seal under a passphrase KDF
   * and store that ciphertext on this account row.
   */
  async save(
    enclave: Enclave,
    opts?: SetSeedOpts,
  ): Promise<ValStat<Enclave>> {
    const [label, lst] = accountLabel(opts?.label);
    if (lst !== Status.Success || label === undefined) {
      return err(Status.InvalidParam);
    }
    const st = await this.#assertKeyTag(enclave, label);
    if (st !== Status.Success) return err(st);
    return ok(enclave);
  }

  // Protocol database for `label`, or undefined when that account has no row.
  async dataName(label: string): Promise<string | undefined> {
    const got = await this.#get(label);
    if (got === undefined) return undefined;
    if (got.data !== undefined && got.data !== "") return got.data;
    await this.#change(label, (cur) => {
      if (cur === undefined) return undefined;
      return { ...cur };
    });
    const again = await this.#get(label);
    return again?.data;
  }

  // EntDB name for `label`. Creates the catalog row when this account is new.
  async ensureEnts(label: string): Promise<string> {
    const [name, lst] = accountLabel(label);
    if (lst !== Status.Success || name === undefined) {
      throw new Error("[DIPLOMATIC] invalid account label");
    }
    const got = await this.#get(name);
    const placed = placeAccount(got?.acct, got?.data);
    const ents = assignEnts(placed.acct, got?.ents);
    await this.#change(name, (cur) => {
      const base: Account = cur === undefined ? { label: name } : { ...cur };
      return { ...base, acct: placed.acct, data: placed.data, ents };
    });
    return ents;
  }

  async wipe() {
    const rows = await this.#list();
    this.#closeData?.();
    for (const row of rows) {
      if (row.data !== undefined) {
        await deleteDatabase(row.data);
        await deleteDatabase(treeDataName(row.data));
      }
      if (row.ents !== undefined) {
        await deleteDatabase(row.ents);
        await deleteDatabase(treeEntsName(row.ents));
      }
    }
    await this.#io.clear();
  }

  async loadKeyring(label?: string): Promise<Keyring | undefined> {
    const [name, st] = await this.#boundLabel(label);
    if (st !== Status.Success || name === undefined) return undefined;
    const got = await this.#get(name);
    return got?.keyring;
  }

  async persistKeyring(
    ring: Keyring | undefined,
    label?: string,
  ): Promise<Status> {
    let copy: Keyring | undefined;
    if (ring !== undefined) {
      const [cloned, st] = cloneKeyring(ring);
      if (st !== Status.Success) return st;
      copy = cloned;
    }
    const [name, lst] = await this.#boundLabel(label);
    if (lst !== Status.Success) return lst;
    if (name === undefined) return Status.NotFound;
    await this.#change(name, (cur) => {
      if (copy === undefined) {
        if (cur?.keyTag === undefined) return undefined;
        return { label: name, keyTag: cur.keyTag };
      }
      const next: Account = { label: name, keyring: copy };
      if (cur?.keyTag !== undefined) next.keyTag = cur.keyTag;
      return next;
    });
    return Status.Success;
  }

  async hasKeyring(label?: string): Promise<boolean> {
    const r = await this.loadKeyring(label);
    return r !== undefined && r.entries.length > 0;
  }

  // Passkey UV. Returns the account whose credId was asserted.
  // A key tag that does not match is HashMismatch. The account list is unchanged.
  async unlock(
    opts: PrfRp,
  ): Promise<ValStat<{ enclave: Enclave; label: string }>> {
    const [creds, cst] = passkeyCreds(await this.#list());
    if (cst !== Status.Success) return err(cst);
    if (creds === undefined || creds.length === 0) {
      return err(Status.MissingSeed);
    }
    const first = creds[0];
    if (first === undefined) return err(Status.MissingSeed);
    const [out, ust] = await Enclave.unsealWithPasskey(
      creds.map((c) => ({
        sealedMaster: c.sealedMaster,
        credId: c.credId,
        salt: c.salt,
      })),
      { rpId: opts.rpId, rpName: opts.rpName, salt: first.salt },
    );
    if (ust !== Status.Success) return err(ust);
    if (out === undefined) return err(Status.DecryptionError);
    const hit = creds.find((c) => bytesEqual(c.credId, out.credId));
    if (hit === undefined) return err(Status.NotFound);
    const got = await this.#get(hit.label);
    const tag = got?.keyTag;
    if (tag !== undefined) {
      const match = await keyTagMatches(out.enclave, tag);
      if (!match) return err(Status.HashMismatch);
    }
    const ring = got?.keyring;
    if (ring === undefined) return err(Status.NotFound);
    const [next, tst] = touchKeyring(ring, out.credId);
    if (tst !== Status.Success) return err(tst);
    if (next !== undefined) {
      await this.#change(hit.label, (cur) => {
        const row: Account = { label: hit.label, keyring: next };
        if (cur?.keyTag !== undefined) row.keyTag = cur.keyTag;
        return row;
      });
    }
    return ok({ enclave: out.enclave, label: hit.label });
  }

  // One account's keyring, for bind / rename / remove.
  // Unlock on the returned store picks the account by credId.
  async openPrfStore(
    opts: Omit<
      PrfSeedStoreOpts,
      "persistKeyring" | "keyring" | "unlockAccount"
    >,
    label?: string,
  ): Promise<ValStat<PrfSeedStore>> {
    const [name, nst] = await this.#boundLabel(label);
    const keyring = nst === Status.Success
      ? await this.loadKeyring(name)
      : undefined;
    let bound = nst === Status.Success ? name : undefined;
    return PrfSeedStore.open({
      rpId: opts.rpId,
      rpName: opts.rpName,
      userName: opts.userName,
      keyring,
      persistKeyring: (r) => this.persistKeyring(r, bound),
      unlockAccount: async () => {
        const [opened, st] = await this.unlock(opts);
        if (st !== Status.Success) return err(st);
        if (opened === undefined) return err(Status.NotFound);
        bound = opened.label;
        return ok({
          enclave: opened.enclave,
          keyring: await this.loadKeyring(opened.label),
        });
      },
    });
  }

  // Checks the key tag on `label`, or writes one and creates the row.
  async #assertKeyTag(enclave: Enclave, label: string): Promise<Status> {
    const cur = await this.#get(label);
    if (cur?.keyTag !== undefined) {
      const hit = await keyTagMatches(enclave, cur.keyTag);
      if (!hit) return Status.HashMismatch;
      return Status.Success;
    }
    const [tag, tst] = await makeKeyTag(this.#crypto, enclave);
    if (tst !== Status.Success) return tst;
    const cloned = cloneKeyTag(tag);
    let raced = false;
    await this.#change(label, (row) => {
      if (row?.keyTag !== undefined) {
        raced = true;
        return row;
      }
      const next: Account = { label, keyTag: cloned };
      if (row?.keyring !== undefined) next.keyring = row.keyring;
      return next;
    });
    if (!raced) return Status.Success;
    return this.#assertKeyTag(enclave, label);
  }

  // Label for a keyring read or write. An omitted label is the only account.
  async #boundLabel(label?: string): Promise<ValStat<string>> {
    if (label !== undefined) {
      const [name, st] = accountLabel(label);
      if (st !== Status.Success || name === undefined) {
        return err(Status.InvalidParam);
      }
      return ok(name);
    }
    const all = await this.#list();
    const one = all.length === 1 ? all[0] : undefined;
    if (one !== undefined) return ok(one.label);
    if (all.length === 0) return err(Status.NotFound);
    return err(Status.InvalidParam);
  }

  // Reads one account.
  #get(label: string): Promise<Account | undefined> {
    return this.#io.get(label);
  }

  #list(): Promise<Account[]> {
    return this.#io.list();
  }

  // Updates the account `label`. Creates the row when `edit` returns one.
  async #change(
    label: string,
    edit: (cur: Account | undefined) => Account | undefined,
  ): Promise<void> {
    const cur = await this.#get(label);
    const edited = edit(cur);
    if (edited === undefined) {
      if (cur !== undefined) await this.#io.del(label);
      return;
    }
    const next = carry(cur, edited === cur ? { ...edited } : edited);
    const placed = placeAccount(next.acct, next.data);
    next.acct = placed.acct;
    next.data = placed.data;
    if (
      edited === cur &&
      cur?.acct === next.acct &&
      cur?.data === next.data &&
      cur?.ents === next.ents
    ) {
      return;
    }
    await this.#io.put(next);
  }
}
