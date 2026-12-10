// This is the web client for DIPLOMATIC.

import { StateEmitter } from "./events";
import DiplomaticClientAPI from "./shared/client";
import { IClock } from "./shared/clock";
import { Decoder, encodeStruct } from "./shared/codec";
import { eidCodec, makeEID } from "./shared/codecs/eid";
import { encodeEnt } from "./shared/codecs/ent";
import { messageHeadCodec } from "./shared/codecs/messageHead";
import { type IKDM, kdmEq } from "./shared/codecs/kdm";
import { Status } from "./shared/consts";
import { realmKDM, realmKDMs, realmKey } from "./stores/cursor";
import { accountLabel } from "./stores/label";
import type { IRealm } from "./stores/realm";
import { Exim, type IExportMsg, type IExportRealm } from "./shared/crypto/exim";
import { EncodedMessage, genInsertHead, genUpsertHead } from "./shared/message";
import type { Enclave } from "./shared/crypto/enclave";
import {
  EntityID,
  Hash,
  HostHandle,
  ICrypto,
  IDeleteParams,
  IEntRev,
  IHostConnectionInfo,
  IInsertParams,
  IMessage,
  IMessageHead,
  IStateManager,
  ITransport,
  IUpdateParams,
} from "./shared/types";
import { btob64 } from "./shared/binary";
import { checksumSet } from "./shared/checksum";
import { revFromHead } from "./entdb/entdb";
import { err, ok, ValStat } from "./shared/valstat";
import { CoalesceTail, Debounced, defaultSyncDebounceMs } from "./coalesce";
import { dipLog } from "./verbose";
import { sortByHlcDesc } from "./hlc";
import {
  defaultImportProgressEvery,
  defaultPeekProgressEvery,
  idleProgress,
  shouldEmitImportProgress,
  SyncProgressEvent,
} from "./progress";
import {
  blobBytes,
  type IBlobUpdate,
  type IBlobWrite,
  insertBlobMsg,
  updateBlobMsg,
} from "./shared/blobs";
import { saveBlob } from "./saveBlob";
import {
  defaultMaxPullBytes,
  defaultMaxPushBytes,
  deqDownloadsForHeadHashes,
  handleNotif,
  ISyncParams,
  msg2StoredMsgData,
  reconcileHost,
  syncPeek,
  syncPull,
  syncPush,
} from "./sync";
import {
  APLD_PENDING,
  ApldState,
  IClient,
  IDiplomaticClientState,
  IDiplomaticClientXferState,
  IHostRow,
  IMsgParts,
  IStateEmitter,
  isTerminalApplyFailure,
  IStore,
  IStoredMessage,
  IStoredMessageWrite,
  ListMsgsOpts,
  OpenAccount,
  ReconcileOpts,
  ReconcileReport,
  SetSeedOpts,
  WipeOpts,
} from "./types";

// batchMaxNum is the most messages one apply commits.
const batchMaxNum = 100;

// batchMaxBytes is the most body bytes one apply commits.
const batchMaxBytes = 100 * 1024;

// batchEnd is the index after this archive batch.
function batchEnd(ordered: readonly IStoredMessage[], from: number): number {
  let totalBytes = 0;
  let count = 0;
  let end = from;
  for (
    let i = from;
    i < ordered.length && count < batchMaxNum && totalBytes < batchMaxBytes;
    i++
  ) {
    const row = ordered[i];
    if (row === undefined) break;
    totalBytes += row.head.len;
    count++;
    end = i + 1;
  }
  return end;
}

/** IMessage views of local write parts. */
function msgsFromParts(parts: IMsgParts[]): IMessage[] {
  return parts.map(({ head, body }) => ({
    ...head,
    bod: body,
  }));
}

// Groups an archive into export realms, in first-seen order.
function exportRealms(
  stored: readonly IStoredMessage[],
  rows: readonly IRealm[],
): IExportRealm[] {
  const realms: IExportRealm[] = [];
  for (const m of stored) {
    const realm = realmKDM(m.rlm, rows);
    let part = realms.find((row) => kdmEq(row.realm, realm));
    if (part === undefined) {
      part = { realm, msgs: [] };
      realms.push(part);
    }
    part.msgs.push({ head: m.head, body: m.body });
  }
  return realms;
}

export class SyncClient<Handle extends HostHandle> implements IClient<Handle> {
  connections = new Map<string, DiplomaticClientAPI<Handle>>();
  /** Account this client is operating as. The account store is only the list. */
  #account?: OpenAccount<Handle>;

  /**
   * Serializes archive + markApplied so concurrent drainApplyQueue / apply
   * do not interleave those IDB writes. Mem notify is kicked before this
   * chain so a prior persist cannot delay the list.
   */
  private applyChain: Promise<unknown> = Promise.resolve();

  // have maps a host label to head hashes that host already stores.
  private hostMsgHashes = new Map<string, Set<string>>();

  // queuedHosts is the hosts enqUploads last wrote.
  private queuedHosts: string[] = [];

  /**
   * Coalesces overlapping sync() (one in flight + trailing pass).
   */
  private syncRuns = new CoalesceTail<Status>();

  public clientState: IStateEmitter<IDiplomaticClientState>;
  public xferState: IStateEmitter<IDiplomaticClientXferState>;

  /**
   * Soft byte budgets for push/pull request batching (see syncPush / syncPull).
   * Raise for large-payload apps (e.g. media libraries).
   */
  public maxPushBytes: number;
  public maxPullBytes: number;

  /**
   * Peek progress stride in heads (see `defaultPeekProgressEvery`).
   * Emits on head 1, every N heads, and the last head.
   */
  public peekProgressEvery = defaultPeekProgressEvery;

  /** Latest progress; part of xferState for snapshot + subscribe. */
  private lastProgress: SyncProgressEvent = idleProgress;

  /**
   * Debounced full sync after local writes (when not handing off via onScheduleSync).
   */
  private scheduledSync: Debounced;

  constructor(
    private clock: IClock,
    private state: IStateManager,
    private store: IStore<Handle>,
    private transport: (host: IHostConnectionInfo<Handle>) => ITransport,
    private crypto: ICrypto,
    // Client can be set to always force skew handling, to hide the pain.
    private forceSkewHandlingByDefault = true,
    maxPushBytes = defaultMaxPushBytes,
    maxPullBytes = defaultMaxPullBytes,
    /**
     * When set (e.g. main-thread local writer next to a sync worker), called
     * instead of running sync on this client. Use to hand off push to the worker.
     */
    private onScheduleSync?: () => void,
    // peerApply leaves msgs pending. The worker marks them and enqueues uploads.
    private peerApply = false,
  ) {
    this.maxPushBytes = maxPushBytes;
    this.maxPullBytes = maxPullBytes;
    this.clientState = new StateEmitter(() => this.getClientState());
    this.xferState = new StateEmitter(() => this.getXferState());
    this.scheduledSync = new Debounced(defaultSyncDebounceMs, async () => {
      try {
        console.info("Running scheduled sync");
        await this.sync();
      } catch (err) {
        console.error("Debounced sync failed:", err);
      }
    });
  }

  /** Record phase progress. A phase change paints. Item ticks stay local. */
  private emitProgress = (ev: SyncProgressEvent) => {
    const prev = this.lastProgress;
    this.lastProgress = ev;
    const same = prev.phase === ev.phase && prev.host === ev.host;
    // Exec paints each batch. Import paints on a message stride.
    const importTick = ev.phase === "import" && shouldEmitImportProgress(
      prev.phase === "import" ? prev.done ?? 0 : 0,
      prev.phase === "import" ? prev.total ?? 0 : 0,
      ev.done ?? 0,
      ev.total ?? 0,
      defaultImportProgressEvery,
    );
    if (!same || ev.phase === "exec" || importTick) {
      this.xferState.emit();
    }

    // Log a phase or host change. Item ticks stay quiet.
    if (same) return;
    const who = ev.host === undefined ? "" : `${ev.host}: `;
    const n = ev.total === undefined ? "" : ` ${ev.done ?? 0}/${ev.total}`;
    console.info(`sync ${who}${ev.phase}${n}`);
  };

  /** Account this client is operating as, if one is open. */
  selected(): OpenAccount<Handle> | undefined {
    return this.#account;
  }

  // Records the key tag, then opens that account.
  public async setSeed(enclave: Enclave, opts?: SetSeedOpts): Promise<Status> {
    const [label, lst] = accountLabel(opts?.label);
    if (lst !== Status.Success || label === undefined) {
      return Status.InvalidParam;
    }
    const [, st] = await this.store.account.save(enclave, opts);
    if (st !== Status.Success) return st;
    const opened = await this.#open(label, enclave);
    if (opened !== Status.Success) return opened;
    this.clientState.emit();
    return Status.Success;
  }

  // Opens an account whose key tag was already recorded. Used by the sync worker.
  async adopt(enclave: Enclave, label = ""): Promise<Status> {
    const opened = await this.#open(label, enclave);
    if (opened !== Status.Success) return opened;
    this.clientState.emit();
    return Status.Success;
  }

  #enclave(): Enclave | undefined {
    return this.#account?.enclave;
  }

  async #hostRows(): Promise<IHostRow<Handle>[]> {
    return Array.from(await this.store.hosts.list());
  }

  // Copies the host list onto the open account.
  async #pullHosts(): Promise<void> {
    if (this.#account === undefined) return;
    this.#account.hosts = await this.#hostRows();
  }

  // Copies realm counters onto the open account.
  async #pullRealms(): Promise<void> {
    if (this.#account === undefined) return;
    this.#account.realms = await this.store.realms.list();
  }

  // attachState points apply and refresh at state.
  attachState(state: IStateManager): void {
    this.state = state;
  }

  // Binds the protocol database, then records the open account.
  async #open(label: string, enclave: Enclave): Promise<Status> {
    const bst = await this.store.bind(label, enclave);
    if (bst !== Status.Success) return bst;
    this.#account = {
      label,
      enclave,
      hosts: await this.#hostRows(),
      realms: await this.store.realms.list(),
    };
    return Status.Success;
  }

  private async getClientState(): Promise<IDiplomaticClientState> {
    const { store, connections } = this;
    const enclave = this.#enclave();
    const hosts = await store.hosts.list();

    // isConnected tracks the listener (onConnect / onDisconnect).
    const connectedHosts: string[] = [];
    for (const [label, conn] of connections) {
      if (conn.isConnected()) connectedHosts.push(label);
    }

    return {
      hasSeed: enclave !== undefined,
      hasHost: Array.from(hosts).length > 0,
      connected: connectedHosts.length > 0,
      connectedHosts,
    };
  }

  private async getXferState(): Promise<IDiplomaticClientXferState> {
    const { uploads, downloads } = this.store;
    const numUploads = await uploads.count();
    const numDownloads = await downloads.count();
    return {
      numDownloads,
      numUploads,
      progress: this.lastProgress,
    };
  }

  /**
   * Persist msgs (APLD_PENDING), exec into app state, then optionally enq upload.
   *
   * Order (do not invert — UI notify depends on it):
   * 1) Kick state.apply *before* applyChain. CachedEntDB patches mem and
   *    notifies after the next paint. A prior job's
   *    archive / persist / markApplied must not delay the list.
   * 2) Serialize archive (messages.add) + await apply + markApplied on
   *    applyChain (crash between archive and mark → drainApplyQueue).
   *    peerApply skips the mark and the upload queue. The worker drain does both.
   * 3) Upload queue.
   * Awaiting apply before archive, or waiting on applyChain before kicking
   * apply, makes the UI wait on IndexedDB.
   */
  private apply = (
    parts: IMsgParts[],
    options?: {
      enqueueUpload: boolean;
      triggerUpload: boolean;
      realm?: IKDM;
    },
  ): Promise<Status[]> => {
    dipLog("apply kick", { n: parts.length });
    const applyP = this.state.apply(msgsFromParts(parts));
    return this.enqueueApplyJob(() => this.doApply(parts, options, applyP));
  };

  /**
   * Archive + await a pre-kicked state.apply + markApplied.
   * Caller must already hold applyChain. `applyP` is kicked first so mem
   * notify is not serialized behind a prior job's IDB.
   */
  private async doApply(
    parts: IMsgParts[],
    options: {
      enqueueUpload: boolean;
      triggerUpload: boolean;
      realm?: IKDM;
    } = {
      enqueueUpload: true,
      triggerUpload: true,
    },
    applyP: Promise<Status[]>,
  ): Promise<Status[]> {
    const hashes: Hash[] = [];
    const storables: { key: Hash; data: IStoredMessageWrite }[] = [];

    for (const part of parts) {
      const [headEnc, st] = encodeStruct(messageHeadCodec, part.head);
      if (st !== Status.Success) {
        await applyP;
        return parts.map(() => st);
      }
      const hash = await this.crypto.blake3(headEnc);
      const data = msg2StoredMsgData(part, options.realm);
      hashes.push(hash);
      storables.push({ key: hash, data });
    }

    dipLog("doApply archive start");
    await this.store.messages.add(storables);
    dipLog("doApply archive done");

    // Import / local write: drop any pending downloads for these heads so a
    // later sync does not re-PULL bags we already have in the archive.
    await deqDownloadsForHeadHashes(this.store, hashes, this.crypto);

    dipLog("doApply await persist");
    const stats = await applyP;
    dipLog("doApply persist done");
    if (this.peerApply) {
      if (options.triggerUpload) this.scheduleSync();
      return stats;
    }
    await this.markApplyStats(hashes, stats);

    // Upload only after successful (or no-op) exec for each hash.
    if (options.enqueueUpload) {
      const toUpload: Hash[] = [];
      for (let i = 0; i < hashes.length; i++) {
        const st = stats[i];
        if (st === Status.Success || st === Status.NoChange) {
          toUpload.push(hashes[i]);
        }
      }
      if (toUpload.length > 0) {
        await this.enqUploads(toUpload);
      }
    }
    // Peer (worker) or local debounced sync drains the upload queue.
    if (options.triggerUpload) {
      this.scheduleSync();
    }

    return stats;
  }

  private enqueueApplyJob<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.applyChain.then(fn, fn);
    this.applyChain = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Apply archived msgs that are still unapplied (crash recovery).
   * Call after open / connect so a crash between store and apply is healed.
   */
  public drainApplyQueue(): Promise<Status[]> {
    return this.enqueueApplyJob(() => this.doDrainApplyQueue());
  }

  // bodies loads these heads in one read. A missing row is undefined.
  private async bodies(
    heads: readonly IStoredMessage[],
  ): Promise<IStoredMessage[] | undefined> {
    const keys: Hash[] = [];
    for (const head of heads) keys.push(head.hash);
    const rows = await this.store.messages.get(keys);
    if (rows.length !== heads.length) return undefined;
    const out: IStoredMessage[] = [];
    for (const row of rows) {
      if (row === undefined) return undefined;
      out.push(row);
    }
    return out;
  }

  private async doDrainApplyQueue(): Promise<Status[]> {
    // One notify for the whole drain. Each batch still commits.
    this.state.holdNotify?.();
    try {
      const tList = performance.now();
      const pending = await this.store.messages.list({
        apld: APLD_PENDING,
        body: true,
      });
      if (pending.length < 1) {
        return [];
      }
      const listMillis = Math.round(performance.now() - tList);
      console.info(`sync: list ${pending.length} ${listMillis}ms`);

      // Index order. The notify waits until this drain ends.
      const stats: Status[] = [];
      const toUpload: Hash[] = [];
      let from = 0;
      while (from < pending.length) {
        const end = batchEnd(pending, from);
        const part = pending.slice(from, end);
        const partStats = await this.applyStored(part);
        for (let i = 0; i < part.length; i++) {
          const st = partStats[i] ?? Status.InternalError;
          stats.push(st);
          if (st === Status.Success || st === Status.NoChange) {
            const row = part[i];
            if (row !== undefined) toUpload.push(row.hash);
          }
        }
        from = end;
      }

      // Fan out applied inbound msgs. noteHave already names hosts that have them.
      if (toUpload.length > 0) {
        const tUp = performance.now();
        await this.enqUploads(toUpload);
        const upMillis = Math.round(performance.now() - tUp);
        console.info(`sync: uploads ${toUpload.length} ${upMillis}ms`);
      }
      return stats;
    } finally {
      this.state.releaseNotify?.();
    }
  }

  // markHostInventory records hashes the host already has so fan-out skips it.
  private markHostInventory(label: string, hashes: Hash[]) {
    if (hashes.length < 1) return;

    // Create this host's set on first use, then record each hash.
    let set = this.hostMsgHashes.get(label);
    if (set === undefined) {
      set = new Set();
      this.hostMsgHashes.set(label, set);
    }
    for (const hash of hashes) set.add(btob64(hash));
  }

  // enqUploads queues hashes on every linked host.
  // A hash noted for that host is left off its queue.
  private async enqUploads(hashes: Hash[]) {
    if (hashes.length < 1) return;
    const hosts = await this.store.hosts.list();
    let queued = false;
    const sent: string[] = [];
    for (const host of hosts) {
      const known = this.hostMsgHashes.get(host.label);
      const send: Hash[] = [];

      // Skip a hash already recorded for this host, and forget it.
      for (const hash of hashes) {
        const key = btob64(hash);
        if (known !== undefined && known.has(key)) {
          known.delete(key);
          continue;
        }
        send.push(hash);
      }
      if (known !== undefined && known.size === 0) {
        this.hostMsgHashes.delete(host.label);
      }

      // Queue the hashes that remain.
      if (send.length < 1) continue;
      await this.store.uploads.enq(host.label, send);
      sent.push(host.label);
      queued = true;
    }
    this.queuedHosts = sent;

    // Emit only when a queue changed.
    if (queued) this.xferState.emit();
  }

  // dropHostQueues removes this host's upload and download rows.
  private async dropHostQueues(label: string) {
    // Clear this host's uploads in one deq.
    const uplds = await this.store.uploads.list(label);
    await this.store.uploads.deq(label, uplds);

    // Downloads are keyed by realm, so deq each realm's seqs.
    const groups = new Map<string, { realm?: IKDM; seqs: number[] }>();
    for (const dl of await this.store.downloads.list()) {
      if (dl.host !== label) continue;
      const realm = dl.realm;
      const key = realm === undefined ? "" : realmKey(realm);
      let group = groups.get(key);
      if (group === undefined) {
        group = { realm, seqs: [] };
        groups.set(key, group);
      }
      group.seqs.push(dl.seq);
    }
    for (const group of groups.values()) {
      await this.store.downloads.deq(label, group.seqs, group.realm);
    }
  }

  /** Apply specific archive keys via IStateManager and mark applied. */
  private applyHashes = (hashes: Hash[]): Promise<Status[]> => {
    return this.enqueueApplyJob(() => this.doApplyHashes(hashes));
  };

  private async doApplyHashes(hashes: Hash[]): Promise<Status[]> {
    const loaded: IStoredMessage[] = [];
    for (const m of await this.store.messages.get(hashes)) {
      if (m !== undefined) loaded.push(m);
    }
    const applied = await this.applyStored(loaded);
    const byHash = new Map<string, Status>();
    for (let i = 0; i < loaded.length; i++) {
      byHash.set(
        btob64(loaded[i].hash),
        applied[i] ?? Status.InternalError,
      );
    }
    return hashes.map((h) => byHash.get(btob64(h)) ?? Status.NotFound);
  }

  /**
   * Apply a batch of archived msgs via IStateManager and mark outcomes.
   * Success/NoChange → APLD_APPLIED; terminal failures → APLD_ERROR;
   * transient stay APLD_PENDING.
   *
   * Drain and replay pass one batch of at most 100 messages or 100KB.
   */
  private async applyStored(stored: IStoredMessage[]): Promise<Status[]> {
    if (stored.length < 1) {
      return [];
    }
    const msgs: IMessage[] = stored.map((m) => ({
      ...m.head,
      bod: m.body,
    }));
    // ents is the ent apply, including its page reads, seal, and commit.
    const tEnts = performance.now();
    const stats = await this.state.apply(msgs);
    const entMillis = Math.round(performance.now() - tEnts);
    console.info(`sync: ents ${stored.length} ${entMillis}ms`);
    // mark is the apld letter update after that apply.
    const tMark = performance.now();
    await this.markApplyStats(stored.map((m) => m.hash), stats);
    const markMillis = Math.round(performance.now() - tMark);
    console.info(`sync: mark ${stored.length} ${markMillis}ms`);
    return stats;
  }

  /** Mark archive rows APPLIED / ERROR from apply stats (aligned with keys). */
  private async markApplyStats(keys: Hash[], stats: Status[]) {
    const done: Hash[] = [];
    const failed: { key: Hash; err: Status }[] = [];
    for (let i = 0; i < keys.length; i++) {
      const st = stats[i];
      if (st === Status.Success || st === Status.NoChange) {
        done.push(keys[i]);
      } else if (st !== undefined && isTerminalApplyFailure(st)) {
        failed.push({ key: keys[i], err: st });
      }
    }
    if (done.length > 0) {
      await this.store.messages.markApplied(done);
    }
    if (failed.length > 0) {
      await this.store.messages.markFailed(failed);
    }
  }

  public async insertRaw(bod: EncodedMessage, typ = "") {
    dipLog("insertRaw");
    const { clock, crypto } = this;
    const now = clock.now();
    const [head, stat] = await genInsertHead({ now, bod, typ, crypto });
    if (stat !== Status.Success) {
      return err<IMessageHead>(stat);
    }
    const stats = await this.apply([{ head, body: bod }]);
    const st = stats[0];
    if (st !== Status.Success && st !== Status.NoChange) {
      return err<IMessageHead>(st ?? Status.InternalError);
    }
    return ok(head);
  }

  /**
   * Build the next update/delete msg from prior. Pure: no archive I/O.
   * Returns ClockOutOfSync if prior is in the future (caller handles force).
   */
  private async makeUpdate(
    prior: IEntRev,
    bod: EncodedMessage | undefined,
    typ = "",
  ): Promise<ValStat<IMsgParts>> {
    const { clock, crypto } = this;
    const now = clock.now();
    if (prior.updatedAt.getTime() > now.getTime()) {
      return err(Status.ClockOutOfSync);
    }
    const ctr = prior.ctr + 1;
    const [head, statMsg] = await genUpsertHead({
      now,
      eid: prior.eid,
      ctr,
      typ,
      bod,
      crypto,
    });
    if (statMsg !== Status.Success) {
      return err(statMsg);
    }
    return ok({ head, body: bod });
  }

  /**
   * Recover when prior's last-write time is in the future relative to this
   * clock. That means either:
   * a) another client's clock is skewed into the future, or
   * b) this client's clock is skewed into the past.
   *
   * We recover by deleting the skewed ent and (for a non-delete write)
   * replacing it. The delete must increment off so it overwrites the skewed
   * state, even if that places the delete into the future as well.
   * Replacement keeps the same id bytes with a new created-at of now.
   */
  private async updateWithSkew(
    prior: IEntRev,
    bod: EncodedMessage | undefined,
    force: boolean,
    typ = "",
  ): Promise<ValStat<IMessageHead>> {
    if (force === false) {
      return err(Status.ClockOutOfSync);
    }
    const { clock, crypto } = this;
    const now = clock.now();
    const decEid = new Decoder(prior.eid);
    const [eidDec, statEid] = decEid.readStruct(eidCodec);
    if (statEid !== Status.Success) {
      return err(statEid);
    }
    // off must beat prior; may still be in the future relative to now.
    const priorOff = prior.updatedAt.getTime() - eidDec.ts.getTime();
    const delHead: IMessageHead = {
      eid: prior.eid,
      off: priorOff + 1,
      ctr: prior.ctr + 1,
      typ: "",
      len: 0,
    };
    const statsDel = await this.apply([
      { head: delHead, body: undefined },
    ]);
    const statDel = statsDel[0];
    if (statDel !== Status.Success && statDel !== Status.NoChange) {
      return err(statDel ?? Status.InternalError);
    }
    if (bod === undefined) {
      // Caller was deleting; skew delete is the whole write.
      return ok(delHead);
    }
    // Replace: same id bytes, created-at = now, ctr 0.
    const [replEID, statReplEID] = makeEID({ id: eidDec.id, ts: now });
    if (statReplEID !== Status.Success) {
      return err(statReplEID);
    }
    const [repl, statRepl] = await genUpsertHead({
      now,
      eid: replEID,
      ctr: 0,
      typ,
      bod,
      crypto,
    });
    if (statRepl !== Status.Success) {
      return err(statRepl);
    }
    const stats = await this.apply([{ head: repl, body: bod }]);
    const st = stats[0];
    if (st !== Status.Success && st !== Status.NoChange) {
      return err(st ?? Status.InternalError);
    }
    return ok(repl);
  }

  public async updateRaw(
    prior: IEntRev,
    bod: EncodedMessage | undefined,
    force = this.forceSkewHandlingByDefault,
    typ = "",
  ): Promise<ValStat<IMessageHead>> {
    dipLog("updateRaw");
    // prior was written "in the future" relative to this clock → skew path.
    if (prior.updatedAt.getTime() > this.clock.now().getTime()) {
      return this.updateWithSkew(prior, bod, force, typ);
    }

    // makeUpdate is pure (clock + blake3). Do not hold applyChain for it —
    // that would delay mem notify behind a prior archive/persist.
    // prior is the app's latest observed rev (from cache / revFromEntity).
    // Next ctr = prior.ctr + 1. Stale priors still produce a msg; LWW applies.
    const [parts, stMake] = await this.makeUpdate(prior, bod, typ);
    if (stMake !== Status.Success) {
      return err<IMessageHead>(stMake);
    }
    const stats = await this.apply([parts]);
    const st = stats[0];
    if (st !== Status.Success && st !== Status.NoChange) {
      return err<IMessageHead>(st ?? Status.InternalError);
    }
    return ok(parts.head);
  }

  public async insert(op: IInsertParams<Uint8Array>) {
    const [bod, st] = encodeEnt(op);
    if (st !== Status.Success) return err<IMessageHead>(st);
    return this.insertRaw(bod, op.type);
  }

  public async update(op: IUpdateParams<Uint8Array>) {
    const [bod, st] = encodeEnt(op);
    if (st !== Status.Success) return err<IMessageHead>(st);
    return this.updateRaw(
      op.prior,
      bod,
      op.force ?? this.forceSkewHandlingByDefault,
      op.type,
    );
  }

  /**
   * Delete by `{ prior }` (preferred) or `{ eid }` (archive lookup).
   * `force` defaults to true (skew recovery on delete).
   */
  public async delete(op: IDeleteParams) {
    const force = op.force ?? true;
    if ("prior" in op) {
      return this.updateRaw(op.prior, undefined, force);
    }
    const [prior, st] = await this.revFromArchive(op.eid);
    if (st !== Status.Success) {
      return err<IMessageHead>(st);
    }
    return this.updateRaw(prior, undefined, force);
  }

  // Inserts a blob. mime is the part after "blob:", such as "image/jpeg".
  public async insertBlob(
    mime: string,
    bytes: Uint8Array,
    opts?: IBlobWrite,
  ): Promise<ValStat<IMessageHead>> {
    const [msg, st] = insertBlobMsg(mime, bytes, opts);
    if (st !== Status.Success) return err<IMessageHead>(st);
    return this.insertRaw(msg.bod, msg.typ);
  }

  // Replaces the bytes of an existing blob. Omit a key to keep the archived value.
  public async updateBlob(
    eid: EntityID,
    bytes: Uint8Array,
    opts?: IBlobUpdate,
  ): Promise<ValStat<IMessageHead>> {
    const [msg, st] = updateBlobMsg(await this.lastMsg(eid), bytes, opts);
    if (st !== Status.Success) return err<IMessageHead>(st);
    return this.updateRaw(msg.prior, msg.bod, undefined, msg.typ);
  }

  // Deletes the blob ent. Archived bytes stay until msg pruning exists.
  public deleteBlob(eid: EntityID): Promise<ValStat<IMessageHead>> {
    return this.delete({ eid });
  }

  // Reads a copy of the latest bytes for eid.
  public async readBlob(eid: EntityID): Promise<ValStat<Uint8Array>> {
    return blobBytes(await this.lastMsg(eid));
  }

  // Latest archived msg for eid, including bod when the row has one.
  private async lastMsg(eid: EntityID): Promise<IMessage | undefined> {
    const stored = await this.store.messages.last(eid);
    if (stored === undefined) return undefined;
    const msg: IMessage = { ...stored.head };
    if (stored.body !== undefined) msg.bod = stored.body;
    return msg;
  }

  /**
   * Latest rev for eid from the message archive.
   * If none, returns ctr -1 so the next write uses ctr 0.
   */
  private async revFromArchive(eid: EntityID): Promise<ValStat<IEntRev>> {
    const last = await this.store.messages.last(eid);
    if (last) {
      return revFromHead(last.head);
    }
    const dec = new Decoder(eid);
    const [parsed, st] = dec.readStruct(eidCodec);
    if (st !== Status.Success) {
      return err(st);
    }
    return ok({
      eid,
      ctr: -1,
      updatedAt: parsed.ts,
    });
  }

  public async genEID(id?: Uint8Array): Promise<ValStat<EntityID>> {
    const { clock, crypto } = this;
    const ts = clock.now();
    if (id !== undefined) {
      return makeEID({ id, ts });
    }
    const randId = await crypto.genRandomBytes(8);
    return makeEID({ id: randId, ts });
  }

  /**
   * Catch up: exec pending → per host peek → push → pull‖open → exec.
   * Overlapping sync() coalesce (+ trailing if demand mid-flight).
   */
  public sync(): Promise<Status> {
    console.info("sync: run");
    return this.syncRuns.run(() => this.doSync());
  }

  private async doSync(): Promise<Status> {
    const { connections, crypto, store } = this;
    const enclave = this.#enclave();
    if (!enclave) {
      console.info("sync: missing seed");
      return Status.MissingSeed;
    }

    // Unapplied archive (crash / prior open) before talking to hosts.
    console.info("sync: drain");
    await this.drainApplyQueue();
    console.info("sync: realms");
    await this.#pullRealms();
    const realms = realmKDMs(this.#account?.realms ?? []);
    console.info(
      `sync: ${connections.size} hosts, ${realms.length} realms`,
    );

    // One dead host must not keep the others from syncing.
    // A later pull can queue uploads for a host this pass already pushed.
    let failed: Status | undefined;
    let anyOk = false;
    const maxPass = connections.size;
    for (let pass = 0; pass < maxPass; pass++) {
      if (pass > 0) console.info("sync: again");
      const pushed = new Set<string>();
      let again = false;
      for (const [label, conn] of connections) {
        try {
          console.info(`sync ${label}: host`);
          const host = await store.hosts.get(label);
          if (!host) {
            console.info(`sync ${label}: no row`);
            continue;
          }

          console.info(`sync ${label}: bags`);
          const bagMgrsSt = await this.#ensureBagMgrs(conn, host);
          console.info(`sync ${label}: bags ${Status[bagMgrsSt]}`);
          if (bagMgrsSt !== Status.Success) {
            console.error(`Failed to prepare ${label}: ${bagMgrsSt}`);
            if (failed === undefined) failed = bagMgrsSt;
            continue;
          }

          const syncParams: ISyncParams<Handle> = {
            conn,
            store,
            host,
            crypto,
            maxPushBytes: this.maxPushBytes,
            maxPullBytes: this.maxPullBytes,
            onProgress: this.emitProgress,
            peekProgressEvery: this.peekProgressEvery,
          };

          let hostOk = true;
          for (const realm of realms) {
            console.info(
              `sync ${label}: peek ${realm.label}#${realm.index}`,
            );
            const peekStat = await syncPeek({ ...syncParams, realm });
            console.info(`sync ${label}: peek ${Status[peekStat]}`);
            if (peekStat !== Status.Success) {
              console.error(`Failed to peek ${label}: ${peekStat}`);
              if (failed === undefined) failed = peekStat;
              hostOk = false;
              break;
            }
            this.xferState.emit();
          }
          if (!hostOk) continue;

          // Push before pull: a host that already has the msg drops the upload.
          console.info(`sync ${label}: push`);
          const pushStat = await syncPush(syncParams);
          console.info(`sync ${label}: push ${Status[pushStat]}`);
          if (pushStat !== Status.Success) {
            console.error(`Failed to push ${label}: ${pushStat}`);
            if (failed === undefined) failed = pushStat;
            continue;
          }
          this.xferState.emit();
          pushed.add(label);

          // Depth-1: next pull ‖ open/exec of current pull batch.
          console.info(`sync ${label}: pull`);
          this.queuedHosts = [];
          const pullStat = await syncPull(syncParams, async (hashes) => {
            console.info(`sync ${label}: apply`);
            this.markHostInventory(host.label, hashes);
            await this.drainApplyQueue();
          });
          console.info(`sync ${label}: pull ${Status[pullStat]}`);
          // A queue for a host already pushed needs another pass.
          for (const queued of this.queuedHosts) {
            if (pushed.has(queued)) again = true;
          }
          if (pullStat !== Status.Success && pullStat !== Status.NoChange) {
            console.error(`Failed to pull ${label}: ${pullStat}`);
            if (failed === undefined) failed = pullStat;
            continue;
          }
          this.xferState.emit();
          anyOk = true;
        } catch (e) {
          console.error(`Failed to sync ${label}`, e);
          console.info(`sync ${label}: error`);
          if (failed === undefined) failed = Status.InternalError;
        }
      }
      if (!again) break;
    }

    this.emitProgress({ phase: "idle" });
    const st = !anyOk && failed !== undefined ? failed : Status.Success;
    console.info(`sync: done ${Status[st]}`);
    return st;
  }

  /**
   * Rebuild application state from the local message archive.
   *
   * By default, inventories each linked host from seq 0 (full header list),
   * enqueues and pulls any bags missing from the archive, then clears EntDB
   * (or other app state) and re-executes every archived msg. Use after a
   * schema/applier change when derived ents diverge from the durable archive.
   *
   * Pass `{ checkHost: false }` to skip the host inventory (offline / local-only).
   * Does not wipe the message archive, seed, or hosts.
   */
  public async rebuild(
    options?: { checkHost?: boolean },
  ): Promise<Status> {
    // Wait out in-flight sync; cancel debounced work so it cannot interleave.
    this.scheduledSync.cancel();
    await this.syncRuns.flush();

    const checkHost = options?.checkHost ?? true;
    if (checkHost) {
      const st = await this.repull();
      if (st !== Status.Success) {
        return st;
      }
    }
    // Serialize clear + replay with local mutates / drain.
    return this.enqueueApplyJob(() => this.replay());
  }

  /**
   * Checksum of the local msg archive (set of head hashes).
   * listKeys → raw bytes → sort → blake3(concat); empty → blake3(∅).
   * Store key encoding is irrelevant; we always sort decoded (binary) hashes.
   */
  public async msgcheck(): Promise<Hash> {
    const keys = await this.store.messages.listKeys();
    return checksumSet(keys, this.crypto);
  }

  /**
   * List local archive rows (failed apply, pending drain, full dump).
   * Bodies included by default; pass `body: false` for lighter listings.
   */
  public listMsgs(opts?: ListMsgsOpts): Promise<IStoredMessage[]> {
    return this.store.messages.list(opts);
  }

  /** Count archive rows; optional apld filter. Prefer over list+length. */
  public countMsgs(apld?: ApldState): Promise<number> {
    return this.store.messages.count(apld);
  }

  /**
   * Full inventory of one host (peek seq 0 per realm). Sets each cursor and
   * optionally enqueues pull/push. Waits out in-flight {@link sync} first
   * (same as {@link rebuild}). By default drains via {@link sync}, then
   * re-inventories.
   * Returns ephemeral {@link ReconcileReport} (msgcheck, numBags, numDupes) —
   * bag tallies are not persisted.
   */
  public async reconcile(
    hostLabel: string,
    opts?: ReconcileOpts,
  ): Promise<ValStat<ReconcileReport>> {
    // Same as rebuild: no overlapping sync() while we inventory.
    this.scheduledSync.cancel();
    await this.syncRuns.flush();

    const { connections, crypto, store } = this;
    const enclave = this.#enclave();
    if (!enclave) return err(Status.MissingSeed);

    let host = await store.hosts.get(hostLabel);
    if (!host) return err(Status.NotFound);

    let conn = connections.get(hostLabel);
    if (!conn || !conn.isConnected()) {
      await this.connectToHost(host, false, false);
      host = await store.hosts.get(hostLabel);
      if (!host) return err(Status.NotFound);
      conn = connections.get(hostLabel);
    }
    if (!conn) return err(Status.InternalError);

    const bagMgrsSt = await this.#ensureBagMgrs(conn, host);
    if (bagMgrsSt !== Status.Success) return err(bagMgrsSt);

    const peekParams = {
      conn,
      store,
      crypto,
      maxPushBytes: this.maxPushBytes,
      maxPullBytes: this.maxPullBytes,
      onProgress: this.emitProgress,
      peekProgressEvery: this.peekProgressEvery,
    };

    const [report, st] = await reconcileHost({
      ...peekParams,
      host,
    }, opts);
    this.xferState.emit();
    if (st !== Status.Success) {
      this.emitProgress({ phase: "idle" });
      return err(st);
    }
    if (!report) {
      this.emitProgress({ phase: "idle" });
      return err(Status.InternalError);
    }

    // Opened heads stay off the upload queue when a later drain fans out.
    const { known, ...pub } = report;
    this.markHostInventory(hostLabel, known);

    // Default: drain queues so sets actually reconcile.
    if (opts?.sync === false) {
      this.emitProgress({ phase: "idle" });
      return ok(pub);
    }

    const syncSt = await this.sync();
    if (syncSt !== Status.Success) {
      return err(syncSt);
    }

    // First inventory is pre-push/pull. Re-inventory after drain.
    const hostAfter = await store.hosts.get(hostLabel);
    if (!hostAfter) return err(Status.NotFound);
    const [after, st2] = await reconcileHost({
      ...peekParams,
      host: hostAfter,
    }, { pull: false, push: false });
    this.xferState.emit();
    this.emitProgress({ phase: "idle" });
    if (st2 !== Status.Success) {
      return err(st2);
    }
    if (!after) return err(Status.InternalError);

    // Note heads from the second inventory and omit them from the report.
    const { known: knownAfter, ...pubAfter } = after;
    this.markHostInventory(hostLabel, knownAfter);
    return ok(pubAfter);
  }

  /**
   * Peek each host from seq 0 and pull any bags not already in the archive.
   * Leaves open msgs as APLD_PENDING; does not exec (rebuild replays everything).
   */
  private async repull(): Promise<Status> {
    const { connections, crypto, store } = this;
    const enclave = this.#enclave();
    if (!enclave) {
      return Status.MissingSeed;
    }

    const hosts = Array.from(await store.hosts.list());
    if (hosts.length < 1) {
      return Status.Success;
    }
    await this.#pullRealms();
    const realms = realmKDMs(this.#account?.realms ?? []);

    // Connect to any hosts that are known but not connected.
    for (const host of hosts) {
      const existing = connections.get(host.label);
      if (!existing || !existing.isConnected()) {
        // No listen/sync: inventory only; rebuild will replay after pull.
        await this.connectToHost(host, false, false);
      }
    }

    // Peek and pull from each host.
    for (const [label, conn] of connections) {
      const host = await store.hosts.get(label);
      // TODO: handle missing hosts better. If all were missing, would be NOP but still report success.
      if (!host) continue;

      // Full inventory: every realm starts at seq 0.
      const bagMgrsSt = await this.#ensureBagMgrs(conn, host);
      if (bagMgrsSt !== Status.Success) {
        this.emitProgress({ phase: "idle" });
        return bagMgrsSt;
      }

      const syncParams: ISyncParams<Handle> = {
        conn,
        store,
        host: { ...host, lastSeq: 0, seqs: undefined },
        crypto,
        maxPushBytes: this.maxPushBytes,
        maxPullBytes: this.maxPullBytes,
        onProgress: this.emitProgress,
        peekProgressEvery: this.peekProgressEvery,
      };

      for (const realm of realms) {
        const peekStat = await syncPeek({ ...syncParams, realm });
        if (peekStat !== Status.Success) {
          console.error(`rebuild: failed to peek: ${peekStat}`);
          this.emitProgress({ phase: "idle" });
          return peekStat;
        }
        this.xferState.emit();
      }

      // Open only — no exec; replay applies the full archive after clear.
      const pullStat = await syncPull(syncParams);
      if (pullStat !== Status.Success && pullStat !== Status.NoChange) {
        console.error(`rebuild: failed to pull: ${pullStat}`);
        this.emitProgress({ phase: "idle" });
        return pullStat;
      }
      this.xferState.emit();
    }

    this.emitProgress({ phase: "idle" });
    return Status.Success;
  }

  /**
   * Clear app state and re-exec every archived msg (HLC newest-first batches).
   * Caller must hold applyChain.
   */
  private async replay(): Promise<Status> {
    const clearStat = await this.state.clear();
    if (clearStat !== Status.Success) {
      return clearStat;
    }

    const all = await this.store.messages.list({ body: false });
    const ordered = sortByHlcDesc(all, (m) => m.head);
    const total = ordered.length;
    if (total < 1) {
      this.emitProgress({ phase: "idle" });
      return Status.Success;
    }

    let processed = 0;
    while (processed < ordered.length) {
      const end = batchEnd(ordered, processed);
      const batch = ordered.slice(processed, end);
      const loaded = await this.bodies(batch);
      if (loaded === undefined) {
        this.emitProgress({ phase: "idle" });
        return Status.DatabaseError;
      }
      await this.applyStored(loaded);
      this.emitProgress({
        phase: "exec",
        done: end,
        total,
      });
      processed = end;
    }

    this.emitProgress({ phase: "idle" });
    return Status.Success;
  }

  /**
   * Clear local app/protocol state. Default: msgs + ents + meta; **not** seed
   * (no passkey/largeBlob interaction unless `{ seed: true }`).
   */
  public async wipe(opts?: WipeOpts) {
    const msgs = opts?.msgs !== false;
    const ents = opts?.ents !== false;
    const meta = opts?.meta !== false;
    const seed = opts?.seed === true;

    this.scheduledSync.cancel();
    await this.disconnect();
    await this.syncRuns.flush();

    const { store } = this;
    if (meta) {
      await store.hosts.wipe();
      await store.uploads.wipe();
      await store.downloads.wipe();
    }
    if (msgs) {
      await store.messages.wipe();
    }
    if (ents) {
      await this.state.clear();
    }
    if (seed) {
      await store.account.wipe();
      await store.realms.wipe();
      this.#account = undefined;
    } else if (meta) {
      await this.#pullHosts();
      await this.#pullRealms();
    }

    this.lastProgress = idleProgress;
    this.clientState.emit();
    this.xferState.emit();
  }

  public import = async (
    file: File,
    options?: {
      onProgress?: (index: number, total: number, status: Status) => void;
    },
  ): Promise<Status> => {
    const { crypto } = this;
    const onProgress = options?.onProgress;
    const enclave = this.#enclave();
    if (!enclave) return Status.MissingSeed;

    const bytesTotal = file.size;
    // Bar moves from the first read. Message total arrives with the directory.
    this.emitProgress({
      phase: "import",
      done: 0,
      total: 0,
      bytesDone: 0,
      bytesTotal,
    });

    // One read on this thread. The file is not copied to the sync worker.
    // TODO: read windows of at most 50MB, or a whole bag when it is larger.
    console.time("import");
    let bytes = await file.bytes();
    const [nonce, nst] = Exim.exportNonce(bytes);
    if (nst !== Status.Success) {
      console.timeEnd("import");
      this.emitProgress({ phase: "idle" });
      return nst;
    }
    const [key, kst] = await enclave.exportKey(nonce);
    if (kst !== Status.Success) {
      console.timeEnd("import");
      this.emitProgress({ phase: "idle" });
      return kst;
    }

    let total = 0;
    let done = 0;
    let bytesDone = 0;
    let batch: IExportMsg[] = [];
    let batchRealm: IKDM | undefined;
    let batchBytes = 0;

    const publish = () => {
      if (onProgress) {
        queueMicrotask(() => onProgress(done, total, Status.Success));
      }
      this.emitProgress({
        phase: "import",
        done,
        total,
        bytesDone,
        bytesTotal,
      });
    };

    // writeP is the archive commit in flight. The next chunk decrypts over it.
    let writeP: Promise<Status> = Promise.resolve(Status.Success);

    // start commits this batch as one pull-sized chunk.
    const start = () => {
      const realm = batchRealm;
      const msgs = batch;
      if (realm === undefined || msgs.length < 1) return;
      batch = [];
      batchBytes = 0;
      const from = done;
      writeP = writeP.then(async (prev) => {
        if (prev !== Status.Success) return prev;
        console.time(`import: applying [${from}, ${from + msgs.length}]`);
        const statsBatch = await this.apply(msgs, {
          enqueueUpload: true,
          triggerUpload: false,
          realm,
        });
        console.timeEnd(`import: applying [${from}, ${from + msgs.length}]`);
        for (let i = 0; i < msgs.length; i++) {
          const stat = statsBatch[i];
          if (stat !== Status.Success && stat !== Status.NoChange) {
            console.warn(
              `failed to import msg ${from + i}: ${Status[stat]}`,
            );
          }
        }
        done += msgs.length;
        publish();
        return Status.Success;
      });
    };

    // wait lets the in-flight commit finish, then starts the batch now full.
    const wait = async (): Promise<Status> => {
      const prev = await writeP;
      if (prev !== Status.Success) return prev;
      start();
      return Status.Success;
    };

    let st = Status.Success;
    // One entity paint for the file. Mem still updates on each batch.
    this.state.holdNotify?.();
    try {
      st = await Exim.eachMsg(bytes, crypto, key, async (realm, msg, at) => {
        bytesDone = at;
        if (batchRealm !== undefined && !kdmEq(batchRealm, realm)) {
          const flushed = await wait();
          if (flushed !== Status.Success) return flushed;
        }
        batchRealm = realm;
        batch.push(msg);
        batchBytes += msg.head.len;
        if (batchBytes >= defaultMaxPullBytes) {
          const flushed = await wait();
          if (flushed !== Status.Success) return flushed;
        }
        return Status.Success;
      }, async (rows) => {
        const maxIndex = new Map<string, number>();
        for (const row of rows) {
          total += row.num;
          if (row.realm.label === "") continue;
          const prev = maxIndex.get(row.realm.label);
          if (prev === undefined || row.realm.index > prev) {
            maxIndex.set(row.realm.label, row.realm.index);
          }
        }
        for (const [label, index] of maxIndex) {
          const stRealm = await this.store.realms.put(label, index);
          if (stRealm === Status.InvalidParam) continue;
          if (stRealm !== Status.Success) return stRealm;
        }
        if (maxIndex.size > 0) await this.#pullRealms();
        publish();
        return Status.Success;
      });
      const queued = await wait();
      if (st === Status.Success) st = queued;
      const committed = await writeP;
      if (st === Status.Success) st = committed;
    } finally {
      key.fill(0);
      bytes = new Uint8Array(0);
      console.timeEnd("import");
      this.state.releaseNotify?.();
    }

    this.emitProgress({ phase: "idle" });
    if (st !== Status.Success) return st;
    this.scheduleSync();
    // TODO: return the array of statuses for each import msg.
    return Status.Success;
  };

  /**
   * After local exec + upload enqueue: hand off to worker peer or debounce sync.
   */
  private scheduleSync = () => {
    if (this.onScheduleSync) {
      // Caller owns debounce (e.g. WorkerClient scheduledSync).
      this.onScheduleSync();
      return;
    }
    this.scheduledSync.schedule();
  };

  /** Encode the local message archive; used by worker path (main saves file). */
  public async exportBytes(): Promise<ValStat<Uint8Array>> {
    const { crypto, store } = this;
    const enclave = this.#enclave();
    if (!enclave) return err(Status.MissingSeed);

    const rows = await store.realms.list();
    const stored = await store.messages.list();
    return Exim.exportFile(enclave, crypto, exportRealms(stored, rows));
  }

  public async export(filename: string) {
    const [bytes, stat] = await this.exportBytes();
    if (stat !== Status.Success) return stat;
    if (!bytes) return Status.InternalError;

    const blob = new Blob([bytes.slice()]);
    saveBlob(blob, filename);
    return Status.Success;
  }

  // Manage stored host connections.
  public async link(host: IHostConnectionInfo<Handle>, connect = true) {
    await this.store.hosts.add(host);
    await this.#pullHosts();
    await this.#pullRealms();
    this.clientState.emit();

    // connect false only stores the host. No enclave means no peek.
    if (!connect || this.#enclave() === undefined) return;

    // Peek before queueing uploads when this host has no cursor yet.
    if (!await this.store.hosts.hasSeqs(host.label)) {
      const [, st] = await this.reconcile(host.label, {
        push: true,
        sync: false,
      });
      if (st !== Status.Success) {
        console.error(`Failed to reconcile ${host.label}: ${st}`);
      }
    }

    const row = await this.store.hosts.get(host.label);
    if (row) {
      await this.connectToHost(row);
    }
  }

  public async unlink(label: string) {
    const conn = this.connections.get(label);
    if (conn !== undefined) {
      try {
        conn.closeListener();
      } catch {
        // ignore teardown errors
      }
      this.connections.delete(label);
    }
    this.hostMsgHashes.delete(label);
    await this.dropHostQueues(label);
    await this.store.hosts.del(label);
    await this.#pullHosts();
    await this.#pullRealms();
    this.clientState.emit();
  }

  public async hosts(): Promise<IHostRow<Handle>[]> {
    return Array.from(await this.store.hosts.list());
  }

  private connectToHost = async (
    host: IHostRow<Handle>,
    listen = true,
    sync = true,
  ) => {
    const { clock, connections, crypto, store, transport } = this;

    const existing = connections.get(host.label);
    if (existing) {
      if (existing.isConnected()) {
        console.info(`sync ${host.label}: up`);
        return;
      }
      console.info(`sync ${host.label}: reconnect`);
      // Connection exists but is dead (common after iOS backgrounding).
      // Clean it up so we can establish a fresh listener.
      try {
        existing.closeListener();
      } catch {
        // ignore
      }
      connections.delete(host.label);
    }

    const enclave = this.#enclave();
    if (!enclave) return;

    console.info(`Connecting to ${host.handle} (${host.label})`);
    const conn = new DiplomaticClientAPI(
      [],
      crypto,
      clock,
      transport(host),
      async (meta) => {
        const st = await store.hosts.set(host.label, meta);
        await this.#pullHosts();
        await this.#pullRealms();
        return st;
      },
    );
    const bagMgrsSt = await this.#ensureBagMgrs(conn, host);
    if (bagMgrsSt !== Status.Success) {
      console.error(`Failed to connect ${host.label}: ${bagMgrsSt}`);
      return;
    }
    await conn.register();
    console.info(`sync ${host.label}: registered`);

    if (listen) {
      await conn.listen(
        async (bytes: Uint8Array) => {
          const st = await this.#ensureBagMgrs(conn, host);
          if (st !== Status.Success) return;
          const syncParams: ISyncParams<Handle> = {
            conn,
            store,
            host,
            crypto,
            maxPushBytes: this.maxPushBytes,
            maxPullBytes: this.maxPullBytes,
            onProgress: this.emitProgress,
            peekProgressEvery: this.peekProgressEvery,
          };
          return handleNotif(bytes, syncParams, (hashes, sync) => {
            this.markHostInventory(host.label, hashes);
            if (sync) this.scheduleSync();
          });
        },
        () => {
          console.info(`sync ${host.label}: disconnected`);
          this.clientState.emit();
        },
        () => {
          console.info(`sync ${host.label}: connected`);
          this.clientState.emit();
        },
      );
      console.info(`sync ${host.label}: listening`);
    }

    connections.set(host.label, conn);
    this.clientState.emit();

    if (sync) {
      this.scheduleSync();
    }
  };

  // Derives any realm manager this connection does not have yet.
  async #ensureBagMgrs(
    conn: DiplomaticClientAPI<Handle>,
    host: { label: string; idx?: number },
  ): Promise<Status> {
    const enclave = this.#enclave();
    if (!enclave) return Status.MissingSeed;
    const idKDM: IKDM = { label: host.label, index: host.idx ?? 0 };
    const realms = realmKDMs(await this.store.realms.list());
    for (const realm of realms) {
      if (conn.bagMgrFor(realm) !== undefined) continue;
      const [bagMgr, st] = await enclave.bagman(idKDM, realm);
      if (st !== Status.Success) return st;
      conn.add(bagMgr);
    }
    return Status.Success;
  }

  // connect opens a listener per linked host.
  // sync schedules one catch-up. Pass false when the caller syncs.
  public async connect(listen = true, sync = true) {
    const { connectToHost, scheduleSync, store } = this;
    const enclave = this.#enclave();
    if (!enclave) {
      return;
    }
    // Heal archive → application state before listeners / network.
    await this.drainApplyQueue();
    const hosts = await store.hosts.list();
    for (const host of hosts) {
      try {
        await connectToHost(host, listen, false);
      } catch (e) {
        console.error(`Failed to connect ${host.label}`, e);
      }
    }
    if (sync) {
      scheduleSync();
    }
  }

  public disconnect = async () => {
    for (const conn of this.connections.values()) {
      try {
        conn.closeListener();
      } catch {
        // ignore teardown errors
      }
    }
    this.connections.clear();
    this.clientState.emit();
  };
}
