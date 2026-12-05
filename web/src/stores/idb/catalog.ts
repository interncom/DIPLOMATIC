// Looks up the EntDB database name for an account.

import crypto from "../../crypto";
import { Status } from "../../shared/consts";
import { openTreeAccount } from "../tree/acct";

// Records and returns the EntDB name for `label`.
export async function entsNameFor(label: string): Promise<string> {
  const [store, st] = await openTreeAccount(crypto);
  if (st !== Status.Success || store === undefined) {
    throw new Error("[DIPLOMATIC] meta-tree open failed");
  }
  try {
    return await store.ensureEnts(label);
  } finally {
    store.close();
  }
}
