// ent turns a stored record into an Ent.

import { IEntRecord } from "../codecs/ent.ts";
import { Ent } from "./piledb.ts";

// entOf builds an Ent from one stored record. An absent body is empty.
export function entOf(row: IEntRecord): Ent {
  const ent: Ent = {
    eid: row.eid,
    type: row.typ,
    createdAt: new Date(row.crd),
    updatedAt: new Date(row.upd),
    ctr: row.ctr,
    body: row.body ?? new Uint8Array(0),
  };
  if (row.pid !== undefined) ent.pid = row.pid;
  if (row.tags !== undefined) ent.tags = row.tags;
  return ent;
}
