import { decodeVarInt, encodeStruct, ICodecStruct } from "../codec.ts";
import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { EntityID } from "../types.ts";

// An EID (EntityID) is a composite.
// It has an ID component, typically random.
// And also a time component, indicating its point of creation.
export interface IEntityID {
  id: Uint8Array;
  ts: Date;
}

export const eidCodec: ICodecStruct<IEntityID> = {
  encode(enc, eid) {
    const s1 = enc.writeVarBytes(eid.id);
    if (s1 !== Status.Success) return s1;
    const s2 = enc.writeDate(eid.ts);
    if (s2 !== Status.Success) return s2;
    return Status.Success;
  },
  decode(dec) {
    const [id, s1] = dec.readVarBytes();
    if (s1 !== Status.Success) return err(s1);
    const [ts, s2] = dec.readDate();
    if (s2 !== Status.Success) return err(s2);
    return ok({ id: id as EntityID, ts });
  },
};

// eidCreated reads the creation time from an eid, in milliseconds.
export function eidCreated(eid: Uint8Array): ValStat<number> {
  // Skip the id. Its length is the leading varint.
  const [lenAt, lenSt] = decodeVarInt(eid, 0);
  if (lenSt !== Status.Success) return err(lenSt);
  const len = typeof lenAt.value === "bigint"
    ? Number(lenAt.value)
    : lenAt.value;
  if (!Number.isSafeInteger(len) || len < 0) return err(Status.InvalidParam);
  const timeAt = lenAt.bytesRead + len;
  if (timeAt > eid.length) return err(Status.OutOfBounds);

  // The creation time is the next varint.
  const [msAt, msSt] = decodeVarInt(eid, timeAt);
  if (msSt !== Status.Success) return err(msSt);
  const ms = typeof msAt.value === "bigint" ? Number(msAt.value) : msAt.value;
  return ok(ms);
}

export function makeEID(eidObj: IEntityID): ValStat<EntityID> {
  const [bytes, stat] = encodeStruct(eidCodec, eidObj);
  if (stat !== Status.Success) return err(stat);
  return ok(bytes as EntityID);
}

export async function genSingletonEID(
  id: Uint8Array,
): Promise<ValStat<EntityID>> {
  const ts = new Date(0);
  return makeEID({ id, ts });
}
