// Chooses the protocol store. The choice is fixed for that store's life.

import type { Enclave } from "../shared/crypto/enclave";
import type { ICrypto } from "../shared/types";
import { ok, type ValStat } from "../shared/valstat";
import type { IStore, StorageEngine } from "../types";
import { openBoundIDB, openIDBStore } from "./idb/store";
import { openBoundTree, openTreeStore } from "./tree/store";

export type BrowserStore = IStore<URL> & { close(): void };

// openStore opens the protocol store. storage selects the files.
export async function openStore(
  crypto: ICrypto,
  storage: StorageEngine = "btree",
): Promise<ValStat<BrowserStore>> {
  if (storage === "idb") return ok(await openIDBStore(crypto));
  return openTreeStore(crypto);
}

// openBoundStore opens one account database. The catalog stays on main.
export async function openBoundStore(
  crypto: ICrypto,
  data: string,
  enclave: Enclave | undefined,
  storage: StorageEngine = "btree",
): Promise<ValStat<BrowserStore>> {
  if (storage === "idb") return ok(await openBoundIDB(crypto, data));
  return openBoundTree(crypto, data, enclave);
}
