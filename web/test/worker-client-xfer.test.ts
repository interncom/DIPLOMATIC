import { afterEach, describe, expect, test, vi } from "vitest";
import libsodiumCrypto from "../src/crypto";
import { Enclave } from "../src/shared/crypto/enclave";
import { Status } from "../src/shared/consts";
import { EncodedMessage } from "../src/shared/message";
import type { IHostConnectionInfo, IStateManager } from "../src/shared/types";
import { spawnDiplomaticSyncWorker } from "../src/shared/worker/spawn";
import { MemoryStore } from "../src/stores/memory/store";
import { APLD_PENDING } from "../src/types";
import { WorkerClient } from "../src/worker/client";

vi.mock("../src/shared/worker/spawn", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/shared/worker/spawn")>();
  return {
    ...orig,
    spawnDiplomaticSyncWorker: vi.fn(),
    postToDiplomaticWorker: (worker: Worker, data: unknown) => {
      worker.postMessage(data);
    },
  };
});

/**
 * Worker that acks RPC and, on drain, queues pending heads then posts xferState.
 * Models offline: no network sync. The drain still publishes the upload count.
 */
function mockWorkerRpcOnly(store: MemoryStore<URL>): Worker {
  const w: {
    postMessage: (data: unknown) => void;
    terminate: ReturnType<typeof vi.fn>;
    onmessage: ((ev: MessageEvent<unknown>) => void) | null;
    onerror: ((ev: ErrorEvent) => void) | null;
    onmessageerror: ((ev: MessageEvent) => void) | null;
    addEventListener: ReturnType<typeof vi.fn>;
    removeEventListener: ReturnType<typeof vi.fn>;
    dispatchEvent: () => boolean;
  } = {
    postMessage(data: unknown) {
      if (
        !data ||
        typeof data !== "object" ||
        !("op" in data) ||
        !("id" in data) ||
        typeof data.id !== "number"
      ) {
        return;
      }
      const id = data.id;
      const op = data.op;
      queueMicrotask(() => {
        const handler = w.onmessage;
        if (!handler) return;
        if (op === "ping") {
          handler({
            data: { kind: "reply", id, ok: true, result: "pong" } } as MessageEvent<unknown>);
          return;
        }
        if (op === "getXferState") {
          // Poll stays stale. The count arrives on the drain xferState event.
          handler({
            data: {
              kind: "reply",
              id,
              ok: true,
              result: {
                numUploads: 0,
                numDownloads: 0,
                progress: { phase: "idle" } } } } as MessageEvent<unknown>);
          return;
        }
        if (op === "drain") {
          void drainPending(id);
          return;
        }
        // link / setSeed / sync / etc. — ack without posting xferState
        handler({
          data: { kind: "reply", id, ok: true, result: Status.Success } } as MessageEvent<unknown>);
      });
    },
    terminate: vi.fn(),
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: () => true };

  // drainPending queues pending heads, then posts xferState, as the worker drain does.
  async function drainPending(id: number) {
    const handler = w.onmessage;
    if (!handler) return;

    // Queue each pending head on every linked host.
    const pending = await store.messages.list({ apld: APLD_PENDING });
    const hashes = pending.map((row) => row.hash);
    for (const host of await store.hosts.list()) {
      await store.uploads.enq(host.label, hashes);
    }
    const numUploads = await store.uploads.count();

    // Publish the count. A disconnected worker posts this without a sync.
    handler({
      data: {
        kind: "xferState",
        state: {
          numUploads,
          numDownloads: 0,
          progress: { phase: "idle" } } } } as MessageEvent<unknown>);
    handler({
      data: { kind: "reply", id, ok: true, result: Status.Success } } as MessageEvent<unknown>);
  }

  return w as unknown as Worker;
}

function waitFor(
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        if (await pred()) {
          resolve();
          return;
        }
      } catch (e) {
        reject(e);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error("waitFor timeout"));
        return;
      }
      queueMicrotask(tick);
    };
    void tick();
  });
}

describe("WorkerClient xferState", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("local offline write updates numUploads from the worker drain", async () => {
    const store = new MemoryStore<URL>(libsodiumCrypto);
    const state: IStateManager = {
      async apply(msgs) {
        return msgs.map(() => Status.Success);
      },
      async clear() {
        return Status.Success;
      },
      notify() {},
      async refresh() {},
      on() {},
      off() {} };

    const mock = mockWorkerRpcOnly(store);
    // Production setSeed uses Enclave.spawnSyncWorker (spawn+seed). Stub the
    // spawn helper so we keep the mock RPC worker without a real blob bundle.
    vi.mocked(spawnDiplomaticSyncWorker).mockReturnValue(mock);
    const client = await WorkerClient.open(state, store, {
      syncDebounceMs: 0 });

    try {
      const [enclave, est] = Enclave.fromBytes(new Uint8Array(32).fill(1));
      if (est !== Status.Success || enclave === undefined) throw new Error(`enclave ${est}`);
      await client.setSeed(enclave);
      const host: IHostConnectionInfo<URL> = {
        handle: new URL("http://localhost"),
        label: "host",
        idx: 0 };
      // connect=false so we only link in shared store (worker still gets RPC).
      await client.link(host, false);

      const before = await client.xferState.get();
      expect(before.numUploads).toBe(0);

      let heard = 0;
      const unlisten = client.xferState.listen(() => {
        heard += 1;
      });

      const body: EncodedMessage = new Uint8Array([1, 2, 3]);
      const [, st] = await client.insertRaw(body);
      expect(st).toBe(Status.Success);

      // Main leaves the msg pending. The worker drain queues it and posts xferState.
      // getXferState stays 0, so the façade count is that event, not a poll.
      await waitFor(async () => {
        const xfer = await client.xferState.get();
        return (await store.uploads.count()) === 1 &&
          xfer.numUploads === 1 &&
          heard > 0;
      });

      const after = await client.xferState.get();
      expect(after.numUploads).toBe(1);
      expect(after.numDownloads).toBe(0);
      // The drain event carries counts only. Progress stays idle.
      expect(after.progress).toEqual({ phase: "idle" });

      unlisten();
    } finally {
      client.terminate();
    }
  });
});
