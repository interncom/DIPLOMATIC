// IndexedDB protocol store. One object-store database, opened once.

import { Status } from "../../shared/consts";
import { ICrypto } from "../../shared/types";
import { err, ok, type ValStat } from "../../shared/valstat";
import { IAccountStore, IStore } from "../../types";
import { dummyTables, installTables, type Tables } from "../dummy";
import { persistBestEffort } from "../persist";
import { IDBAccountStore } from "./account";
import { IDBDownloadQueue } from "./dnlds";
import { IDBHostStore } from "./hosts";
import { openDataDB, openMetaDB } from "./migrate";
import { IDBMessageStore } from "./msgs";
import { IDBRealmStore } from "./realms";
import { IDBUploadQueue } from "./uplds";

export const ACCOUNTS_TABLE = "accounts";
export const HOSTS_TABLE = "hosts";
/** Host-realm cursors. Key is host, realm label, realm index. */
export const HOST_SEQS_TABLE = "host_seqs";
export const UPLOAD_QUEUE_TABLE = "uploadQueue";
export const DOWNLOAD_QUEUE_TABLE = "downloadQueue";
export const MESSAGES_TABLE = "messages";
/**
 * Index on messages.apld ({@link APLD_PENDING} / {@link APLD_APPLIED} /
 * {@link APLD_ERROR}). Booleans are not valid IndexedDB keys; single-char
 * strings keep keys compact.
 */
export const MESSAGES_APLD_INDEX = "apld";
/** Realm label. Default-realm rows omit rlm and are not in this index. */
export const MESSAGES_RLM_INDEX = "rlm";
export const REALMS_TABLE = "realms";

// openTables is the protocol stores on one IndexedDB database.
function openTables(db: IDBDatabase, crypto: ICrypto): Tables {
  return {
    realms: new IDBRealmStore(db),
    hosts: new IDBHostStore(db),
    uploads: new IDBUploadQueue(db),
    downloads: new IDBDownloadQueue(db),
    messages: new IDBMessageStore(db, crypto),
  };
}

export class IDBStore implements IStore<URL> {
  account: IAccountStore;
  realms: Tables["realms"];
  hosts: Tables["hosts"];
  uploads: Tables["uploads"];
  downloads: Tables["downloads"];
  messages: Tables["messages"];
  #db: IDBDatabase | undefined;
  #crypto: ICrypto;
  #lookup: ((label: string) => Promise<string | undefined>) | undefined;

  constructor(
    account: IAccountStore,
    crypto: ICrypto,
    lookup?: (label: string) => Promise<string | undefined>,
    db?: IDBDatabase,
  ) {
    this.account = account;
    this.#crypto = crypto;
    this.#lookup = lookup;
    const dummy = dummyTables();
    this.realms = dummy.realms;
    this.hosts = dummy.hosts;
    this.uploads = dummy.uploads;
    this.downloads = dummy.downloads;
    this.messages = dummy.messages;
    if (db !== undefined) this.#openDb(db);
  }

  // openDb installs this store's one database.
  #openDb(db: IDBDatabase) {
    this.#db = db;
    db.onversionchange = () => {
      if (this.#db !== db) return;
      this.close();
    };
    installTables(this, openTables(db, this.#crypto));
  }

  // bind opens this account's database once. A later call keeps that database.
  async bind(label: string): Promise<Status> {
    if (this.#db !== undefined) return Status.Success;
    if (this.#lookup === undefined) return Status.NotFound;
    const data = await this.#lookup(label);
    if (data === undefined) return Status.NotFound;
    this.#openDb(await openDataDB(data));
    return Status.Success;
  }

  // prepareWorker returns the data and ents names the worker should open.
  async prepareWorker(
    label: string,
  ): Promise<ValStat<{ data: string; ents: string }>> {
    const data = await this.#lookup?.(label);
    if (data === undefined) return err(Status.NotFound);
    if (!(this.account instanceof IDBAccountStore)) {
      return err(Status.InvalidParam);
    }
    const ents = await this.account.ensureEnts(label);
    return ok({ data, ents });
  }

  // close releases the database and serves empty protocol stores.
  close() {
    const db = this.#db;
    this.#db = undefined;
    installTables(this, dummyTables());
    if (db !== undefined) db.close();
  }

  /**
   * Clear protocol tables only (not seed). Seed is wiped only via
   * {@link IAccountStore.wipe} when client.wipe({ seed: true }).
   */
  async wipe() {
    await this.hosts.wipe();
    await this.uploads.wipe();
    await this.downloads.wipe();
    await this.messages.wipe();
  }
}

// openIDBStore opens the object-store catalog and, when present, its data.
export async function openIDBStore(crypto: ICrypto) {
  await persistBestEffort();
  const meta = await openMetaDB();
  const account = new IDBAccountStore(meta, crypto);
  const store = new IDBStore(
    account,
    crypto,
    (label) => account.dataName(label),
  );
  account.setCloser(() => store.close());
  const home = await account.dataName("");
  if (home !== undefined) await store.bind("");
  return store;
}

// openBoundIDB opens one data database. The catalog stays on the main thread.
export async function openBoundIDB(
  crypto: ICrypto,
  data: string,
): Promise<IDBStore> {
  const db = await openDataDB(data);
  return new IDBStore(emptyAccount(), crypto, undefined, db);
}

function emptyAccount(): IAccountStore {
  return {
    async save() {
      return err(Status.InvalidParam);
    },
    async wipe() {},
  };
}
