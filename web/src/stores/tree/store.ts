// Sealed protocol store. One data-tree, opened once.

import { Status } from "../../shared/consts";
import type { Enclave } from "../../shared/crypto/enclave";
import type { ICrypto } from "../../shared/types";
import { err, ok, type ValStat } from "../../shared/valstat";
import type { IAccountStore, IStore } from "../../types";
import { dummyTables, installTables, type Tables } from "../dummy";
import { IDBAccountStore } from "../idb/account";
import { treeDataName } from "../idb/names";
import { persistBestEffort } from "../persist";
import { openTreeAccount } from "./acct";
import { DataTree, openDataTree, type PagerSeals } from "./data";

// protocolSeals derives one cipher per protocol pager. The catalog is separate.
// sealPage does not bind the file name. One key would decrypt a copied leaf
// as a node of another table. The seed derives every pager key.
async function protocolSeals(enclave: Enclave): Promise<ValStat<PagerSeals>> {
  const [msgs, mst] = await enclave.pageSeal("msgs");
  if (mst !== Status.Success) return err(mst);
  const [hosts, hst] = await enclave.pageSeal("hosts");
  if (hst !== Status.Success) return err(hst);
  const [seqs, qst] = await enclave.pageSeal("seqs");
  if (qst !== Status.Success) return err(qst);
  const [uplds, ust] = await enclave.pageSeal("uplds");
  if (ust !== Status.Success) return err(ust);
  const [dnlds, dst] = await enclave.pageSeal("dnlds");
  if (dst !== Status.Success) return err(dst);
  const [realms, rst] = await enclave.pageSeal("realms");
  if (rst !== Status.Success) return err(rst);
  return ok({ msgs, hosts, seqs, uplds, dnlds, realms });
}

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

export class TreeStore implements IStore<URL> {
  account: IAccountStore;
  realms: Tables["realms"];
  hosts: Tables["hosts"];
  uploads: Tables["uploads"];
  downloads: Tables["downloads"];
  messages: Tables["messages"];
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
    const dummy = dummyTables();
    this.realms = dummy.realms;
    this.hosts = dummy.hosts;
    this.uploads = dummy.uploads;
    this.downloads = dummy.downloads;
    this.messages = dummy.messages;
    if (tree !== undefined) this.#openTree(tree);
  }

  // openTree installs this store's one data-tree.
  #openTree(tree: DataTree) {
    this.#tree = tree;
    tree.noteVersion(() => {
      if (this.#tree !== tree) return;
      this.close();
    });
    installTables(this, treeTables(tree));
  }

  // bind opens this account's data-tree once. A later call keeps that file.
  async bind(label: string, enclave?: Enclave): Promise<Status> {
    if (this.#tree !== undefined) return Status.Success;
    if (this.#lookup === undefined) return Status.NotFound;
    const data = await this.#lookup(label);
    if (data === undefined) return Status.NotFound;
    if (enclave === undefined) return Status.MissingSeed;
    const [seals, sst] = await protocolSeals(enclave);
    if (sst !== Status.Success) return sst;
    const [tree, st] = await openDataTree(
      treeDataName(data),
      this.#crypto,
      seals,
    );
    if (st !== Status.Success) return st;
    this.#openTree(tree);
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

  // close releases the data-tree and serves empty protocol stores.
  close() {
    const tree = this.#tree;
    this.#tree = undefined;
    installTables(this, dummyTables());
    if (tree !== undefined) tree.close();
  }

  async wipe() {
    await this.hosts.wipe();
    await this.uploads.wipe();
    await this.downloads.wipe();
    await this.messages.wipe();
  }
}

// openTreeStore opens the sealed catalog. The data-tree waits for bind.
export async function openTreeStore(
  crypto: ICrypto,
): Promise<ValStat<TreeStore>> {
  await persistBestEffort();
  const [account, st] = await openTreeAccount(crypto);
  if (st !== Status.Success) return err(st);
  const store = new TreeStore(
    account,
    crypto,
    (label) => account.dataName(label),
  );
  account.setCloser(() => store.close());
  return ok(store);
}

// openBoundTree opens one data-tree. The catalog stays on the main thread.
export async function openBoundTree(
  crypto: ICrypto,
  data: string,
  enclave: Enclave | undefined,
): Promise<ValStat<TreeStore>> {
  if (enclave === undefined) return err(Status.MissingSeed);
  const [seals, sst] = await protocolSeals(enclave);
  if (sst !== Status.Success) return err(sst);
  const [tree, st] = await openDataTree(treeDataName(data), crypto, seals);
  if (st !== Status.Success) return err(st);
  return ok(new TreeStore(emptyAccount(), crypto, undefined, tree));
}

function emptyAccount(): IAccountStore {
  return {
    async save() {
      return err(Status.InvalidParam);
    },
    async wipe() {},
  };
}
