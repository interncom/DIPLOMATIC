// This file implements a "state manager", which updates application state.
// It does so in response to DIPLOMATIC messages.
// When a message (msg) comes in which is more recent than the last one
// for a particular eid, that new message contains the new state of the
// application object ("ent" in EntDB) associated with that eid.
// StateManager delegates to a pluggable "applier" to do the updates.

import { Decoder } from "./shared/codec";
import { entCodec } from "./shared/codecs/ent";
import { TypedEventEmitter } from "./shared/events";
import { Status } from "./shared/consts";
import {
  EntityID,
  IDeleteOp,
  IMessage,
  IMutateOp,
  IOp,
  IStateManager,
} from "./shared/types";
import { err, ok, ValStat } from "./shared/valstat";
import type { Applier } from "./types";

// Turns a message into an ent op. Empty bod is a delete.
export function msgToOp(msg: IMessage): ValStat<IOp> {
  if (!msg.bod || msg.bod.length === 0) {
    const op: IDeleteOp = {
      off: msg.off,
      ctr: msg.ctr,
      eid: msg.eid,
    };
    return ok(op);
  }
  const dec = new Decoder(msg.bod);
  const [ent, st] = dec.readStruct(entCodec);
  if (st !== Status.Success) return err(st);
  const op: IMutateOp = {
    off: msg.off,
    ctr: msg.ctr,
    eid: msg.eid,
    type: msg.typ ?? "",
    body: ent.body,
  };
  if (ent.pid !== undefined) op.pid = ent.pid;
  if (ent.tags !== undefined) op.tags = ent.tags;
  return ok(op);
}

type PeerIngestFn = (
  eids: Iterable<EntityID>,
  pages?: readonly number[],
  gen?: number,
) => Promise<void>;

// StateManager emits events named by the op type which has just been updated.
export class StateManager implements IStateManager {
  private emitter = new TypedEventEmitter<null>();
  private clearer: () => Promise<Status>;
  /** Worker / peer: eids successfully applied to durable EntDB. */
  private onDirtyEids: ((eids: EntityID[], held: boolean) => void) | undefined;
  /** Posts the dirty notes kept while holdNotify is set. */
  private onDirtyFlush: (() => void) | undefined;
  /** Cache paints. Set when type events come from CachedEntDB. */
  private holdEmit: (() => void) | undefined;
  private releaseEmit: (() => void) | undefined;
  // quiet counts holdNotify calls. heldTypes waits for the matching release.
  private quiet = 0;
  private heldTypes: Set<string> | undefined;
  /**
   * When set (CachedEntDB), type events come from cache.subscribe (optimistic
   * mem patch + later reconcile). apply() must not emit after awaiting the
   * applier — that Promise settles only after durable IDB.
   */
  private cacheDriven: boolean;
  private peerIngest: PeerIngestFn | undefined;
  /** Drops mem after a peer wipe. Unset means clear() is the wipe. */
  private peerDrop: ((pages: readonly number[]) => Promise<Status>) | undefined;

  constructor(
    public applier: Applier,
    clearer: () => Promise<Status>,
    /**
     * Called with eids to refresh (Success and NoChange).
     * held means keep them; releaseNotify calls onDirtyFlush.
     */
    onDirtyEids?: (eids: EntityID[], held: boolean) => void,
    opts?: {
      cacheDriven?: boolean;
      peerIngest?: PeerIngestFn;
      peerDrop?: (pages: readonly number[]) => Promise<Status>;
      holdEmit?: () => void;
      releaseEmit?: () => void;
      onDirtyFlush?: () => void;
    },
  ) {
    this.clearer = clearer;
    this.onDirtyEids = onDirtyEids;
    this.cacheDriven = opts?.cacheDriven ?? false;
    this.peerIngest = opts?.peerIngest;
    this.peerDrop = opts?.peerDrop;
    this.holdEmit = opts?.holdEmit;
    this.releaseEmit = opts?.releaseEmit;
    this.onDirtyFlush = opts?.onDirtyFlush;
  }

  apply = async (msgs: IMessage[]) => {
    const ops: IOp[] = [];
    const parseStats: Status[] = [];
    for (const msg of msgs) {
      const [op, statParse] = msgToOp(msg);
      parseStats.push(statParse);
      if (statParse !== Status.Success) {
        continue;
      }
      ops.push(op);
    }

    // CachedEntDB.apply patches mem and queues persist before this await.
    const { stats: applyStats, types, eids } = await this.applier(ops);

    const results: Status[] = [];
    for (let i = 0; i < msgs.length; i++) {
      const parseStat = parseStats[i];
      const applyStat = applyStats[i];
      if (parseStat !== Status.Success) {
        results.push(parseStat);
        continue;
      }
      if (applyStat !== Status.Success) {
        results.push(applyStat);
        continue;
      }
      results.push(Status.Success);
    }

    // Non-cache: notify here (applier had no subscribe). Cache: notified
    // from CachedEntDB subscribe (after paint); emitting
    // here would wait until durable IDB.
    // A hold keeps those notifies until releaseNotify.
    if (this.quiet > 0) {
      if (!this.cacheDriven) this.keepTypes(types);
      if (eids.length > 0) this.onDirtyEids?.(eids, true);
    } else {
      if (!this.cacheDriven) {
        for (const type of types) this.emitter.emit(type, null);
      }
      if (eids.length > 0) this.onDirtyEids?.(eids, false);
    }
    return results;
  };

  // holdNotify keeps type events and dirty posts until releaseNotify.
  holdNotify = (): void => {
    this.quiet += 1;
    this.holdEmit?.();
  };

  // releaseNotify delivers one type event and one dirty post for the hold.
  releaseNotify = (): void => {
    if (this.quiet < 1) return;
    this.quiet -= 1;
    if (this.quiet > 0) return;
    const types = this.heldTypes;
    this.heldTypes = undefined;
    this.releaseEmit?.();
    if (types !== undefined) {
      for (const type of types) this.emitter.emit(type, null);
    }
    this.onDirtyFlush?.();
  };

  // keepTypes unions type names for the open hold.
  private keepTypes(types: Iterable<string>): void {
    let held = this.heldTypes;
    if (held === undefined) {
      held = new Set();
      this.heldTypes = held;
    }
    for (const type of types) held.add(type);
  }

  /** Clear application state and notify all type subscribers. */
  clear = async (): Promise<Status> => {
    const stat = await this.clearer();
    if (stat !== Status.Success) {
      return stat;
    }
    this.emitter.emitAll(null);
    return stat;
  };

  // peerClear drops local cache after a peer already wiped durable state.
  // pages are the ids that wipe wrote. It does not write.
  peerClear = async (pages: readonly number[] = []): Promise<Status> => {
    if (this.peerDrop === undefined) return this.clear();
    const stat = await this.peerDrop(pages);
    if (stat !== Status.Success) return stat;
    this.emitter.emitAll(null);
    return stat;
  };

  /** Notify type subscribers without applying msgs. */
  notify = (types: Iterable<string>) => {
    for (const type of types) {
      this.emitter.emit(type, null);
    }
  };

  /**
   * Peer (e.g. sync worker) updated durable EntDB for these eids.
   * Cache pulls those rows; apps still hear type-level events via subscribe.
   */
  refresh = async (
    eids: Iterable<EntityID>,
    pages?: readonly number[],
    gen?: number,
  ) => {
    if (this.peerIngest) {
      await this.peerIngest(eids, pages, gen);
      return;
    }
    // No cache: cannot map eid→type cheaply; callers without cache should
    // not rely on granular dirty (tests / singleton notify broadly).
    void eids;
  };

  on = (opType: string, listener: () => void) => {
    this.emitter.addEventListener(opType, listener);
  };

  off = (opType: string, listener: () => void) => {
    this.emitter.removeEventListener(opType, listener);
  };
}

// nullStateManager is a helper for initializing
export const nullStateManager: IStateManager = {
  apply: async function (msgs: IMessage[]) {
    return msgs.map(() => Status.Success);
  },
  clear: async function () {
    return Status.Success;
  },
  notify: function (_types): void {
  },
  refresh: async function (_eids): Promise<void> {
  },
  on: function (_type, _listener): void {
  },
  off: function (_type, _listener): void {
  },
};
