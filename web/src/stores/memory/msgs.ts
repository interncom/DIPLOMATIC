import { b64tob, btob64, bytesEqual } from "../../shared/binary";
import { ICrypto } from "../../shared/types";
import { EntityID, Hash } from "../../shared/types";
import {
  APLD_APPLIED,
  APLD_ERROR,
  apldFromStored,
  ApldState,
  IMessageStore,
  IStorableMessage,
  IStoredMessage,
  IStoredMessageData,
  ListMsgsOpts,
  setApld,
  toStoredMessage,
} from "../../types";
import { Status } from "../../shared/consts";
import { omitDefaultRealm } from "../realm";

export class MemoryMessageStore implements IMessageStore {
  messages = new Map<string, IStoredMessageData>();

  constructor(private crypto: ICrypto) {}

  async add(messages: IStorableMessage[]): Promise<Status[]> {
    const results: Status[] = [];
    for (const { key, data } of messages) {
      this.messages.set(btob64(key), omitDefaultRealm(data));
      results.push(Status.Success);
    }
    return results;
  }

  async del(keys: Iterable<Hash>) {
    for (const key of keys) {
      this.messages.delete(btob64(key));
    }
  }

  // get returns rows for these keys, in order. A missing key is undefined.
  async get(keys: readonly Hash[]): Promise<(IStoredMessage | undefined)[]> {
    const out: (IStoredMessage | undefined)[] = [];
    for (const key of keys) {
      const data = this.messages.get(btob64(key));
      if (data === undefined) {
        out.push(undefined);
        continue;
      }
      out.push(await toStoredMessage(key, data, this.crypto));
    }
    return out;
  }

  async has(keys: readonly Hash[]) {
    const hits: boolean[] = [];
    for (const key of keys) hits.push(this.messages.has(btob64(key)));
    return hits;
  }

  async list(opts?: ListMsgsOpts): Promise<IStoredMessage[]> {
    const apld = opts?.apld;
    const body = opts?.body !== false;
    const out: IStoredMessage[] = [];
    for (const [keyStr, data] of this.messages) {
      if (apld !== undefined && apldFromStored(data.apld) !== apld) continue;
      const hash = b64tob(keyStr) as Hash;
      out.push(await toStoredMessage(hash, data, this.crypto, { body }));
    }
    return out;
  }

  async count(apld?: ApldState): Promise<number> {
    if (apld === undefined) return this.messages.size;
    let n = 0;
    for (const data of this.messages.values()) {
      if (apldFromStored(data.apld) === apld) n++;
    }
    return n;
  }

  async listKeys(): Promise<Hash[]> {
    const out: Hash[] = [];
    for (const keyStr of this.messages.keys()) {
      out.push(b64tob(keyStr) as Hash);
    }
    return out;
  }

  // last returns the stored message with given eid and highest ctr/off.
  async last(eid: EntityID): Promise<IStoredMessage | undefined> {
    let latest: { hash: Hash; data: IStoredMessageData } | undefined;
    for (const [keyStr, data] of this.messages) {
      if (bytesEqual(eid, data.eid) === false) {
        continue;
      }
      const hash = b64tob(keyStr) as Hash;
      if (latest === undefined) {
        latest = { hash, data };
      } else if (
        (data.ctr ?? 0) > (latest.data.ctr ?? 0) ||
        ((data.ctr ?? 0) === (latest.data.ctr ?? 0) &&
          (data.off ?? 0) > (latest.data.off ?? 0))
      ) {
        latest = { hash, data };
      }
    }
    if (latest) {
      return await toStoredMessage(latest.hash, latest.data, this.crypto);
    }
    return undefined;
  }

  async markApplied(keys: Iterable<Hash>): Promise<void> {
    for (const key of keys) {
      const data = this.messages.get(btob64(key));
      if (!data) continue;
      setApld(data, APLD_APPLIED);
    }
  }

  async markFailed(
    entries: Iterable<{ key: Hash; err: Status }>,
  ): Promise<void> {
    for (const { key, err } of entries) {
      const data = this.messages.get(btob64(key));
      if (!data) continue;
      setApld(data, APLD_ERROR, err);
    }
  }

  async wipe() {
    this.messages.clear();
  }
}
