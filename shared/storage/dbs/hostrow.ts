// hostrow encodes one linked host. The label is the key, not a field.

import { Decoder, Encoder } from "../../codec.ts";
import { usageQuotaCodec } from "../../codecs/usageQuota.ts";
import { Status } from "../../consts.ts";
import type { ISubscriptionMetadata } from "../../types.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { numMaxLen, safe, u32ok } from "./tabkey.ts";

// handleMaxLen is the longest host handle, in bytes.
const handleMaxLen = 2048;

const flagIdx = 1;
const flagClock = 2;
const flagSub = 4;

// HostRow is one linked host. The label is the key.
export type HostRow = {
  label: string;
  handle: string;
  idx?: number;
  clockOffset?: number;
  sub?: ISubscriptionMetadata;
};

// zig maps a signed clock offset onto a non-negative varint.
function zig(n: number): number | undefined {
  if (!Number.isSafeInteger(n)) return undefined;
  const z = n >= 0 ? n * 2 : -n * 2 - 1;
  if (!Number.isSafeInteger(z) || z < 0) return undefined;
  return z;
}

// zag undoes zig.
function zag(z: number): number | undefined {
  if (!safe(z)) return undefined;
  if ((z & 1) === 0) return z / 2;
  return -((z + 1) / 2);
}

// encodeHost packs the handle and the optional fields. The label is the key.
export function encodeHost(row: HostRow): ValStat<Uint8Array> {
  if (row.handle.length < 1) return err(Status.InvalidParam);
  if (row.idx !== undefined && !u32ok(row.idx)) return err(Status.InvalidParam);
  if (
    row.sub !== undefined && (!safe(row.sub.term) || !safe(row.sub.elapsed))
  ) {
    return err(Status.InvalidParam);
  }
  let clock: number | undefined;
  if (row.clockOffset !== undefined) {
    // NTP averages the two delays, so the offset can be a half millisecond.
    if (!Number.isFinite(row.clockOffset)) return err(Status.InvalidParam);
    clock = zig(Math.round(row.clockOffset));
    if (clock === undefined) return err(Status.InvalidParam);
  }
  let flags = 0;
  if (row.idx !== undefined) flags |= flagIdx;
  if (clock !== undefined) flags |= flagClock;
  if (row.sub !== undefined) flags |= flagSub;
  const enc = new Encoder();
  let st = enc.writeVarString(row.handle, handleMaxLen);
  if (st !== Status.Success) return err(st);
  enc.writeBytes(Uint8Array.of(flags));
  if (row.idx !== undefined) {
    st = enc.writeVarInt(row.idx, numMaxLen);
    if (st !== Status.Success) return err(st);
  }
  if (clock !== undefined) {
    st = enc.writeVarInt(clock, numMaxLen);
    if (st !== Status.Success) return err(st);
  }
  if (row.sub !== undefined) {
    st = enc.writeStruct(usageQuotaCodec, row.sub.stat);
    if (st !== Status.Success) return err(st);
    st = enc.writeStruct(usageQuotaCodec, row.sub.dyn);
    if (st !== Status.Success) return err(st);
    st = enc.writeVarInt(row.sub.term, numMaxLen);
    if (st !== Status.Success) return err(st);
    st = enc.writeVarInt(row.sub.elapsed, numMaxLen);
    if (st !== Status.Success) return err(st);
  }
  return ok(enc.result());
}

// decodeHost reads a host value whose key is label.
export function decodeHost(label: string, raw: Uint8Array): ValStat<HostRow> {
  const dec = new Decoder(raw);
  const [handle, hst] = dec.readVarString(handleMaxLen);
  if (hst !== Status.Success || handle.length < 1) {
    return err(hst === Status.Success ? Status.InvalidMessage : hst);
  }
  const [flagB, fst] = dec.readBytes(1);
  if (fst !== Status.Success) return err(fst);
  const flags = flagB[0] ?? 0;
  if ((flags & ~7) !== 0) return err(Status.InvalidMessage);
  const row: HostRow = { label, handle };
  if ((flags & flagIdx) !== 0) {
    const [idx, st] = dec.readVarInt(numMaxLen);
    if (st !== Status.Success || !u32ok(idx)) {
      return err(st === Status.Success ? Status.InvalidMessage : st);
    }
    row.idx = idx;
  }
  if ((flags & flagClock) !== 0) {
    const [z, st] = dec.readVarInt(numMaxLen);
    if (st !== Status.Success) return err(st);
    const clock = zag(z);
    if (clock === undefined) return err(Status.InvalidMessage);
    row.clockOffset = clock;
  }
  if ((flags & flagSub) !== 0) {
    const [stat, sst] = dec.readStruct(usageQuotaCodec);
    if (sst !== Status.Success) return err(sst);
    const [dyn, dst] = dec.readStruct(usageQuotaCodec);
    if (dst !== Status.Success) return err(dst);
    const [term, tst] = dec.readVarInt(numMaxLen);
    if (tst !== Status.Success || !safe(term)) {
      return err(tst === Status.Success ? Status.InvalidMessage : tst);
    }
    const [elapsed, est] = dec.readVarInt(numMaxLen);
    if (est !== Status.Success || !safe(elapsed)) {
      return err(est === Status.Success ? Status.InvalidMessage : est);
    }
    row.sub = { stat, dyn, term, elapsed };
  }
  if (!dec.done()) return err(Status.InvalidMessage);
  return ok(row);
}
