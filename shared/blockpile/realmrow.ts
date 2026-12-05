// realmrow encodes one realm counter. The label is the key.

import { Decoder, Encoder } from "../codec.ts";
import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { numMaxLen, u32ok } from "./tabkey.ts";

// priorMaxNum is the most older realm indexes one row holds.
const priorMaxNum = 255;

// RealmRow is one realm counter. prior holds older indexes.
export type RealmRow = {
  label: string;
  index: number;
  prior?: number[];
};

// encodeRealm packs the current index and the older ones. The label is the key.
export function encodeRealm(row: RealmRow): ValStat<Uint8Array> {
  if (!u32ok(row.index)) return err(Status.InvalidParam);
  const prior = row.prior ?? [];
  if (prior.length > priorMaxNum) return err(Status.VarLimitExceeded);
  const enc = new Encoder();
  let st = enc.writeVarInt(row.index, numMaxLen);
  if (st !== Status.Success) return err(st);
  st = enc.writeVarInt(prior.length, 2);
  if (st !== Status.Success) return err(st);
  for (const n of prior) {
    if (!u32ok(n)) return err(Status.InvalidParam);
    st = enc.writeVarInt(n, numMaxLen);
    if (st !== Status.Success) return err(st);
  }
  return ok(enc.result());
}

// decodeRealm reads a realm value whose key is label.
export function decodeRealm(label: string, raw: Uint8Array): ValStat<RealmRow> {
  const dec = new Decoder(raw);
  const [index, ist] = dec.readVarInt(numMaxLen);
  if (ist !== Status.Success || index === undefined || !u32ok(index)) {
    return err(ist === Status.Success ? Status.InvalidMessage : ist);
  }
  const [n, nst] = dec.readVarInt(2);
  if (nst !== Status.Success || n === undefined) return err(nst);
  if (n < 0 || n > priorMaxNum) return err(Status.VarLimitExceeded);
  const prior: number[] = [];
  for (let i = 0; i < n; i++) {
    const [p, st] = dec.readVarInt(numMaxLen);
    if (st !== Status.Success || p === undefined || !u32ok(p)) {
      return err(st === Status.Success ? Status.InvalidMessage : st);
    }
    prior.push(p);
  }
  if (!dec.done()) return err(Status.InvalidMessage);
  const row: RealmRow = { label, index };
  if (prior.length > 0) row.prior = prior;
  return ok(row);
}
