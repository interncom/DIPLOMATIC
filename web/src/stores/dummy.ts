// Empty protocol stores, served until a backend has opened its database.

import { Status } from "../shared/consts";
import type {
  IDownloadQueue,
  IHostStore,
  IMessageStore,
  IUploadQueue,
} from "../types";
import type { IRealmStore } from "./realm";

export type Tables = {
  realms: IRealmStore;
  hosts: IHostStore<URL>;
  uploads: IUploadQueue;
  downloads: IDownloadQueue;
  messages: IMessageStore;
};

// dummyTables is the protocol stores before a database opens. Reads are empty.
export function dummyTables(): Tables {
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
      async get(keys) {
        return keys.map(() => undefined);
      },
      async has(keys) {
        return keys.map(() => false);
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

// installTables sets the protocol tables on dst.
export function installTables(dst: Tables, src: Tables) {
  dst.realms = src.realms;
  dst.hosts = src.hosts;
  dst.uploads = src.uploads;
  dst.downloads = src.downloads;
  dst.messages = src.messages;
}
