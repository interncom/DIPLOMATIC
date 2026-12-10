// Worker-side host: protocol store, crypto, transport, SyncClient, and EntDB writes.
// Main archives msgs and patches mem. This thread is the only page writer.

import { SyncClient } from "../client";
import crypto from "../crypto";
import { openEntDB } from "../entdb/cached";
import { TreeEntDB } from "../entdb/tree";
import type { IEntDB } from "../shared/types";
import { Clock } from "../shared/clock";
import { Status } from "../shared/consts";
import { Enclave } from "../shared/crypto/enclave";
import { hostHTTPTransport } from "../shared/http";
import { StateManager } from "../state";
import { type BrowserStore, openBoundStore } from "../stores/open";
import type { StorageEngine } from "../types";
import type { SerializedHost, WorkerCmd, WorkerEvent } from "./protocol";

export type PostFn = (msg: WorkerEvent, transfer?: Transferable[]) => void;

function canClose(value: object): value is { close(): void } {
  return "close" in value && typeof value.close === "function";
}

// committedPages takes the page ids of the last TreeEntDB commit.
function committedPages(db: IEntDB): number[] {
  if (!(db instanceof TreeEntDB)) return [];
  return db.taken();
}

// commitGen is the commit count of the last TreeEntDB flush.
function commitGen(db: IEntDB): number {
  if (!(db instanceof TreeEntDB)) return 0;
  return db.gen();
}

type DirtyNote = { eids: Uint8Array[]; pages: number[]; gen: number };

// keepDirty unions one commit into the note a drain posts once.
function keepDirty(
  cur: DirtyNote | undefined,
  eids: readonly Uint8Array[],
  pages: readonly number[],
  gen: number,
): DirtyNote {
  if (cur === undefined) {
    return { eids: eids.slice(), pages: pages.slice(), gen };
  }
  for (const id of eids) cur.eids.push(id);
  const have = new Set(cur.pages);
  for (const id of pages) {
    if (have.has(id)) continue;
    have.add(id);
    cur.pages.push(id);
  }
  if (gen > cur.gen) cur.gen = gen;
  return cur;
}

export class WorkerRuntime {
  private client: SyncClient<URL> | undefined;
  private store: BrowserStore | undefined;
  private entDB: IEntDB | undefined;
  private boundLabel = "";
  private post: PostFn;
  /** Resolves when bind finishes (success or failure). Cmds wait on this. */
  private whenReady: Promise<void>;
  private resolveReady: (() => void) | undefined;
  private rejectReady: ((e: Error) => void) | undefined;
  // seedWait holds cmds until setSeed adopts the enclave.
  private seedWait: Promise<void>;
  private resolveSeed: (() => void) | undefined;
  private rejectSeed: ((e: Error) => void) | undefined;
  // armed is resolved once setSeed has built the enclave.
  private armed: Promise<void>;
  private resolveArmed: (() => void) | undefined;
  private rejectArmed: ((e: Error) => void) | undefined;
  private arming = false;
  private seeded: Enclave | undefined;

  constructor(post: PostFn) {
    this.post = post;
    this.whenReady = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.seedWait = new Promise<void>((resolve, reject) => {
      this.resolveSeed = resolve;
      this.rejectSeed = reject;
    });
    this.armed = new Promise<void>((resolve, reject) => {
      this.resolveArmed = resolve;
      this.rejectArmed = reject;
    });
    // A failed setSeed rejects seedWait. Nothing may be awaiting it yet.
    void this.seedWait.catch(() => {});
    void this.armed.catch(() => {});
  }

  // arm builds the enclave before bind opens the databases.
  private async arm(cmd: { seed: Uint8Array }): Promise<void> {
    if (this.arming) {
      cmd.seed.fill(0);
      return;
    }
    this.arming = true;
    try {
      const [enclave, st] = Enclave.fromBytes(cmd.seed);
      cmd.seed.fill(0);
      if (st !== Status.Success) throw new WorkerStatusError(st);
      if (enclave === undefined) {
        throw new WorkerStatusError(Status.MissingSeed);
      }
      this.seeded = enclave;
      const done = this.resolveArmed;
      this.resolveArmed = undefined;
      this.rejectArmed = undefined;
      if (done) done();
    } catch (e) {
      cmd.seed.fill(0);
      const rej = this.rejectArmed;
      this.resolveArmed = undefined;
      this.rejectArmed = undefined;
      if (rej) rej(e instanceof Error ? e : new Error(String(e)));
      this.failSeeded(e);
      throw e;
    }
  }

  // Opens the account databases named by the main thread. Does not open meta.
  private async bindStores(cmd: {
    label: string;
    data: string;
    ents: string;
    storage?: StorageEngine;
  }): Promise<void> {
    if (this.client !== undefined) return;
    try {
      // "idb" takes no seal. The default seals its own pages.
      const storage = cmd.storage ?? "btree";
      let store: BrowserStore;
      let entDB: IEntDB;
      if (storage === "idb") {
        const [bound, bst] = await openBoundStore(
          crypto,
          cmd.data,
          undefined,
          "idb",
        );
        if (bst !== Status.Success) throw new WorkerStatusError(bst);
        store = bound;
        const [opened, est] = await openEntDB({
          storage: "idb",
          cache: false,
          name: cmd.ents,
        });
        if (est !== Status.Success) throw new WorkerStatusError(est);
        entDB = opened;
      } else {
        const enclave = this.seeded;
        if (enclave === undefined) {
          throw new WorkerStatusError(Status.MissingSeed);
        }
        const [seal, sst] = await enclave.pageSeal("ents");
        if (sst !== Status.Success) throw new WorkerStatusError(sst);
        const [bound, bst] = await openBoundStore(
          crypto,
          cmd.data,
          enclave,
          "btree",
        );
        if (bst !== Status.Success) throw new WorkerStatusError(bst);
        store = bound;
        const [opened, est] = await openEntDB({
          storage: "btree",
          cache: false,
          name: cmd.ents,
          seal,
        });
        if (est !== Status.Success) throw new WorkerStatusError(est);
        entDB = opened;
      }
      // One dirty post per drain. Each commit still snapshots its pages.
      let dirty: DirtyNote | undefined;
      const postDirty = (eids: Uint8Array[], pages: number[], gen: number) => {
        if (eids.length < 1) return;
        this.post({ kind: "dirty", eids, pages, gen });
      };
      const state = new StateManager(
        entDB.apply,
        () => entDB.clear(),
        (eids, held) => {
          if (eids.length < 1) return;
          const pages = committedPages(entDB);
          const gen = commitGen(entDB);
          const copy = eids.map((e) => e.slice());
          if (held) {
            dirty = keepDirty(dirty, copy, pages, gen);
            return;
          }
          postDirty(copy, pages, gen);
        },
        {
          onDirtyFlush: () => {
            const buf = dirty;
            dirty = undefined;
            if (buf === undefined) return;
            postDirty(buf.eids, buf.pages, buf.gen);
          },
        },
      );
      const origClear = state.clear;
      state.clear = async () => {
        const st = await origClear();
        if (st === Status.Success) {
          this.post({ kind: "wiped", pages: committedPages(entDB) });
        }
        return st;
      };
      const client = new SyncClient(
        new Clock(),
        state,
        store,
        hostHTTPTransport,
        crypto,
      );
      this.client = client;
      this.store = store;
      this.entDB = entDB;
      this.boundLabel = cmd.label;
      client.clientState.listen(() => {
        void this.emitClientState();
      });
      // Post the snapshot this emit already counted. A second get scans again.
      client.xferState.listen((state) => {
        this.post({ kind: "xferState", state });
      });
      await this.emitXferState();
      this.post({ kind: "ready" });
      this.markReady();
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      this.post({ kind: "initError", message: err.message });
      this.failReady(err);
      throw err;
    }
  }

  private markReady() {
    const done = this.resolveReady;
    this.resolveReady = undefined;
    this.rejectReady = undefined;
    if (done) done();
  }

  private failReady(err: Error) {
    const rej = this.rejectReady;
    this.resolveReady = undefined;
    this.rejectReady = undefined;
    if (rej) rej(err);
  }

  // markSeeded lets queued cmds run. Called after setSeed's adopt.
  private markSeeded() {
    const done = this.resolveSeed;
    this.resolveSeed = undefined;
    this.rejectSeed = undefined;
    if (done) done();
  }

  // failSeeded rejects queued cmds when setSeed fails.
  private failSeeded(e: unknown) {
    const rej = this.rejectSeed;
    this.resolveSeed = undefined;
    this.rejectSeed = undefined;
    if (!rej) return;
    rej(e instanceof Error ? e : new Error(String(e)));
  }

  private requireClient(): SyncClient<URL> {
    if (!this.client) {
      throw new Error("WorkerRuntime not initialized");
    }
    return this.client;
  }

  private async emitClientState() {
    const client = this.client;
    if (!client) return;
    const state = await client.clientState.get();
    this.post({
      kind: "clientState",
      connected: state.connected,
      connectedHosts: state.connectedHosts,
    });
  }

  private async emitXferState() {
    const client = this.client;
    if (!client) return;
    const state = await client.xferState.get();
    this.post({ kind: "xferState", state });
  }

  private hostFromSerialized(h: SerializedHost) {
    return {
      handle: new URL(h.handle),
      label: h.label,
      idx: h.idx,
    };
  }

  async handle(cmd: WorkerCmd): Promise<unknown> {
    // setSeed builds the enclave before bind opens those files.
    if (cmd.op === "setSeed") await this.arm(cmd);
    // bind opens the databases. It waits until the seals are armed.
    if (cmd.op === "bind") {
      await this.armed;
      await this.bindStores(cmd);
      return undefined;
    }
    await this.whenReady;
    // setSeed opens seedWait. Other cmds wait so connect cannot pass adopt.
    if (cmd.op !== "setSeed") {
      await this.seedWait;
    }
    const client = this.requireClient();

    // adoptSeed opens the account on the enclave arm already built.
    const adoptSeed = async () => {
      const enclave = this.seeded;
      if (enclave === undefined) {
        throw new WorkerStatusError(Status.MissingSeed);
      }
      try {
        const opened = await client.adopt(enclave, this.boundLabel);
        if (opened !== Status.Success) throw new WorkerStatusError(opened);
        this.markSeeded();
        return undefined;
      } catch (e) {
        this.failSeeded(e);
        throw e;
      }
    };

    switch (cmd.op) {
      case "ping":
        return "pong";

      case "setSeed":
        return adoptSeed();

      case "link": {
        await client.link(
          this.hostFromSerialized(cmd.host),
          cmd.connect ?? true,
        );
        return undefined;
      }

      case "unlink": {
        await client.unlink(cmd.label);
        return undefined;
      }

      case "connect": {
        await client.connect(cmd.listen ?? true, cmd.sync ?? true);
        return undefined;
      }

      case "disconnect": {
        await client.disconnect();
        return undefined;
      }

      case "sync": {
        return await client.sync();
      }

      case "drain": {
        return await client.drainApplyQueue();
      }

      case "rebuild": {
        return await client.rebuild({
          checkHost: cmd.checkHost ?? true,
        });
      }

      case "reconcile": {
        const [report, st] = await client.reconcile(cmd.hostLabel, {
          pull: cmd.pull,
          push: cmd.push,
          sync: cmd.sync,
        });
        if (st !== Status.Success) {
          throw new WorkerStatusError(st);
        }
        if (!report) {
          throw new WorkerStatusError(Status.InternalError);
        }
        return report;
      }

      case "msgcheck": {
        // Heavy key walk + sort + blake3 off the main thread.
        return await client.msgcheck();
      }

      case "entcheck": {
        const entDB = this.entDB;
        if (!entDB) {
          throw new WorkerStatusError(Status.InternalError);
        }
        const [digest, st] = await entDB.checksum(crypto);
        if (st !== Status.Success) {
          throw new WorkerStatusError(st);
        }
        if (!digest) {
          throw new WorkerStatusError(Status.InternalError);
        }
        return digest;
      }

      case "wipe": {
        await client.wipe({
          msgs: cmd.msgs,
          ents: cmd.ents,
          meta: cmd.meta,
          seed: cmd.seed,
        });
        if (cmd.seed === true) {
          this.store?.close();
          const ent = this.entDB;
          if (ent !== undefined && canClose(ent)) ent.close();
        }
        return undefined;
      }

      case "export": {
        const [bytes, stat] = await client.exportBytes();
        if (stat !== Status.Success) {
          throw new WorkerStatusError(stat);
        }
        if (!bytes) {
          throw new WorkerStatusError(Status.InternalError);
        }
        return bytes;
      }

      case "getXferState": {
        return await client.xferState.get();
      }

      default: {
        const _exhaustive: never = cmd;
        void _exhaustive;
        throw new Error("unknown worker command");
      }
    }
  }
}

/** Error carrying a protocol Status for request replies. */
export class WorkerStatusError extends Error {
  constructor(public status: Status) {
    super(`WorkerStatusError: ${Status[status]}`);
    this.name = "WorkerStatusError";
  }
}

export function replyOk(id: number, result?: unknown): WorkerEvent {
  return { kind: "reply", id, ok: true, result };
}

export function replyErr(id: number, status: Status): WorkerEvent {
  return { kind: "reply", id, ok: false, status };
}
