// Looks up the EntDB database name for an account.

import crypto from "../../crypto";
import { IDBAccountStore } from "./account";
import { openMetaDB } from "./migrate";

// entsNameFor returns the EntDB name for label from the object-store catalog.
export async function entsNameFor(label: string): Promise<string> {
  const meta = await openMetaDB();
  try {
    const store = new IDBAccountStore(meta, crypto);
    return await store.ensureEnts(label);
  } finally {
    meta.close();
  }
}
