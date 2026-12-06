import { Status } from "../../shared/consts";
import { ICrypto } from "../../shared/types";
import { err, ok, type ValStat } from "../../shared/valstat";
import {
  IAccountStore,
  IDownloadQueue,
  IHostStore,
  IMessageStore,
  IStore,
  IUploadQueue,
} from "../../types";
import type { IRealmStore } from "../realm";
import { PageSeal } from "../../shared/blockpile/btree/pageseal";
import { openTreeAccount } from "../tree/acct";
import { copyData } from "../tree/copy";
import { DataTree, openDataTree } from "../tree/data";
import { IDBAccountStore } from "./account";
import { treeDataName } from "./names";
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

type Tables = {
  realms: IRealmStore;
  hosts: IHostStore<URL>;
  uploads: IUploadQueue;
  downloads: IDownloadQueue;
  messages: IMessageStore;
};

// treeTables is the protocol stores on one data-tree.
function treeTables(tree: DataTree): Tables {
  return {
    realms: tree.realms,
    hosts: tree.hosts,
    uploads: tree.uploads,
    downloads: tree.downloads,
    messages: tree.messages,
  };
}

// Protocol stores before a data database is open. Reads are empty.
function idleTables(): Tables {
  return {
    realms: {
      async list() {
        return [];
      },
      async get() {
        return undefined;
      },
      async put() {
        return Status.NotFound;
      },
      async wipe() {},
    },
    hosts: {
      async add() {
        return false;
      },
      async get() {
        return undefined;
      },
      async del() {},
      async set() {
        return Status.NotFound;
      },
      async list() {
        return [];
      },
      async wipe() {},
      async touch() {},
      async recordSeqs() {},
      async hasSeqs() {
        return false;
      },
    },
    uploads: {
      async enq() {},
      async deq() {},
      async list() {
        return [];
      },
      async count() {
        return 0;
      },
      async wipe() {},
    },
    downloads: {
      async enq() {},
      async deq() {},
      async list() {
        return [];
      },
      async count() {
        return 0;
      },
      async wipe() {},
    },
    messages: {
      async add(rows) {
        return rows.map(() => Status.DatabaseError);
      },
      async get() {
        return undefined;
      },
      async has() {
        return false;
      },
      async del() {},
      async list() {
        return [];
      },
      async count() {
        return 0;
      },
      async listKeys() {
        return [];
      },
      async last() {
        return undefined;
      },
      async markApplied() {},
      async markFailed() {},
      async wipe() {},
    },
  };
}

export class IDBStore implements IStore<URL> {
  account: IAccountStore;
  realms: IRealmStore;
  hosts: IHostStore<URL>;
  uploads: IUploadQueue;
  downloads: IDownloadQueue;
  messages: IMessageStore;
  #tree: DataTree | undefined;
  #crypto: ICrypto;
  #lookup: ((label: string) => Promise<string | undefined>) | undefined;

  constructor(
    account: IAccountStore,
    crypto: ICrypto,
    lookup?: (label: string) => Promise<string | undefined>,
    tree?: DataTree,
  ) {
    this.account = account;
    this.#crypto = crypto;
    this.#lookup = lookup;
    const idle = idleTables();
    this.realms = idle.realms;
    this.hosts = idle.hosts;
    this.uploads = idle.uploads;
    this.downloads = idle.downloads;
    this.messages = idle.messages;
    if (tree !== undefined) this.#mount(tree);
  }

  // Points the protocol stores at `tree` and closes the previous connection.
  #mount(tree: DataTree) {
    const prev = this.#tree;
    this.#tree = tree;
    tree.noteVersion(() => {
      if (this.#tree !== tree) return;
      this.#drop();
    });
    this.#use(treeTables(tree));
    if (prev !== undefined && prev !== tree) prev.close();
  }

  // Closes the open data tree and serves empty protocol stores.
  #drop() {
    const tree = this.#tree;
    this.#tree = undefined;
    this.#use(idleTables());
    if (tree !== undefined) tree.close();
  }

  // Installs one set of protocol stores.
  #use(tables: Tables) {
    this.realms = tables.realms;
    this.hosts = tables.hosts;
    this.uploads = tables.uploads;
    this.downloads = tables.downloads;
    this.messages = tables.messages;
  }

  // Opens this account's protocol tree. A worker store is already open.
  async bind(label: string): Promise<Status> {
    if (this.#lookup === undefined) {
      return this.#tree === undefined ? Status.NotFound : Status.Success;
    }
    const data = await this.#lookup(label);
    if (data === undefined) return Status.NotFound;
    const name = treeDataName(data);
    if (this.#tree !== undefined && this.#tree.name === name) {
      return Status.Success;
    }
    const [tree, st] = await openDataTree(name, this.#crypto, new PageSeal());
    if (st !== Status.Success) return st;
    if (tree === undefined) return Status.DatabaseError;
    const cst = await copyData(tree);
    if (cst !== Status.Success) {
      tree.close();
      return cst;
    }
    this.#mount(tree);
    return Status.Success;
  }

  // Data and ents names the worker should open. Does not open ents here.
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

  close() {
    this.#drop();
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

// Opens the catalog and, when the default account already has one, its data.
export async function openIDBStore(crypto: ICrypto) {
  await persistBestEffort();
  const [account, st] = await openTreeAccount(crypto);
  if (st !== Status.Success || account === undefined) {
    throw new Error("[DIPLOMATIC] meta-tree open failed");
  }
  const store = new IDBStore(
    account,
    crypto,
    (label) => account.dataName(label),
  );
  account.setCloser(() => store.close());
  const home = await account.dataName("");
  if (home !== undefined) {
    const bst = await store.bind("");
    if (bst !== Status.Success) {
      console.warn(`[DIPLOMATIC] bind failed (${Status[bst]})`);
    }
  }
  return store;
}

// Worker protocol tree. The catalog stays on the main thread.
export async function openBoundStore(
  crypto: ICrypto,
  data: string,
): Promise<IDBStore> {
  const [tree, st] = await openDataTree(
    treeDataName(data),
    crypto,
    new PageSeal(),
  );
  if (st !== Status.Success || tree === undefined) {
    throw new Error("[DIPLOMATIC] data-tree open failed");
  }
  const cst = await copyData(tree);
  if (cst !== Status.Success) {
    tree.close();
    throw new Error("[DIPLOMATIC] data-tree copy failed");
  }
  const account: IAccountStore = {
    async save() {
      return err(Status.InvalidParam);
    },
    async wipe() {},
  };
  return new IDBStore(account, crypto, undefined, tree);
}

async function persistBestEffort() {
  // persist() can be slow or unavailable in workers; never block worker ready.
  if (typeof navigator !== "undefined" && navigator.storage?.persist) {
    try {
      await Promise.race([
        navigator.storage.persist(),
        new Promise<boolean>((resolve) => {
          setTimeout(() => resolve(false), 2_000);
        }),
      ]);
    } catch {
      // Non-fatal: durable storage request is best-effort.
    }
  }
}
