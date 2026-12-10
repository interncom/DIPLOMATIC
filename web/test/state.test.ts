import { beforeEach, describe, expect, test, vi } from "vitest";
import { encodeEnt } from "../src/shared/codecs/ent";
import { msgToOp, StateManager } from "../src/state";
import { Status } from "../src/shared/consts";
import {
  IDeleteOp,
  IMessage,
  IMutateOp,
  isMutateOp,
} from "../src/shared/types";

function entBod(
  ent: { tags?: string[]; body?: Uint8Array },
): Uint8Array {
  const [bod, st] = encodeEnt(ent);
  if (st !== Status.Success) throw new Error("encodeEnt");
  return bod;
}

describe("msgToOp", () => {
  test("returns IDeleteOp when bod is undefined", () => {
    const msg: IMessage = {
      eid: new Uint8Array(16).fill(1),
      off: 100,
      ctr: 5,
      len: 0,
      // bod: undefined (implicit)
    };

    const [op, status] = msgToOp(msg);

    expect(status).toBe(Status.Success);
    expect(isMutateOp(op)).toBe(false);
    expect((op as IDeleteOp).off).toBe(100);
    expect((op as IDeleteOp).ctr).toBe(5);
    expect((op as IDeleteOp).eid).toEqual(msg.eid);
  });

  test("returns IDeleteOp when bod is empty buffer", () => {
    const msg: IMessage = {
      eid: new Uint8Array(16).fill(1),
      off: 100,
      ctr: 5,
      len: 0,
      bod: new Uint8Array(0),
    };

    const [op, status] = msgToOp(msg);

    expect(status).toBe(Status.Success);
    expect(isMutateOp(op)).toBe(false);
    expect((op as IDeleteOp).off).toBe(100);
    expect((op as IDeleteOp).ctr).toBe(5);
    expect((op as IDeleteOp).eid).toEqual(msg.eid);
  });

  test("returns IMutateOp when bod is a valid ent frame", () => {
    const body = new TextEncoder().encode("value");
    const bod = entBod({
      body,
      tags: ["impl:x", "label:y"],
    });

    const msg: IMessage = {
      eid: new Uint8Array(16).fill(2),
      off: 200,
      ctr: 10,
      typ: "testEntity",
      len: bod.length,
      bod,
    };

    const [op, status] = msgToOp(msg);

    expect(status).toBe(Status.Success);
    expect(isMutateOp(op)).toBe(true);
    const mutateOp = op as IMutateOp;
    expect(mutateOp.off).toBe(200);
    expect(mutateOp.ctr).toBe(10);
    expect(mutateOp.eid).toEqual(msg.eid);
    expect(mutateOp.type).toBe("testEntity");
    expect(mutateOp.body).toEqual(body);
    expect(mutateOp.tags).toEqual(["impl:x", "label:y"]);
  });

  test("returns IMutateOp type from msg head typ", () => {
    const body = new TextEncoder().encode("value");
    const bod = entBod({ body });

    const msg: IMessage = {
      eid: new Uint8Array(16).fill(2),
      off: 200,
      ctr: 10,
      typ: "headType",
      len: bod.length,
      bod,
    };

    const [op, status] = msgToOp(msg);

    expect(status).toBe(Status.Success);
    expect(isMutateOp(op)).toBe(true);
    if (!isMutateOp(op)) return;
    expect(op.type).toBe("headType");
    expect(op.body).toEqual(body);
  });

  test("returns InvalidMessage when bod is a truncated ent frame", () => {
    const msg: IMessage = {
      eid: new Uint8Array(16).fill(3),
      off: 300,
      ctr: 15,
      len: 1,
      bod: new Uint8Array([0xff]),
    };

    const [op, status] = msgToOp(msg);

    expect(status).toBe(Status.InvalidMessage);
  });
});

describe("StateManager.apply", () => {
  let stateManager: StateManager;

  beforeEach(() => {
    const applier = vi.fn().mockImplementation((ops) => ({
      stats: ops.map(() => Status.Success),
      types: new Set(
        ops.filter((op: { type?: string }) => op.type).map((
          op: { type: string },
        ) => op.type),
      ),
      eids: ops.map((op: { eid: Uint8Array }) => op.eid),
    }));
    const clear = vi.fn().mockResolvedValue(Status.Success);
    stateManager = new StateManager(applier, clear);
  });

  test("emits events for successful mutate ops", async () => {
    const heard: string[] = [];
    stateManager.on("testEntity", () => {
      heard.push("testEntity");
    });

    const bod = entBod({ body: new TextEncoder().encode("value") });

    const msg: IMessage = {
      eid: new Uint8Array(16).fill(4),
      off: 400,
      ctr: 20,
      typ: "testEntity",
      len: bod.length,
      bod,
    };

    const results = await stateManager.apply([msg]);

    expect(results).toEqual([Status.Success]);
    expect(heard).toContain("testEntity");
  });

  test("does not emit events for successful delete ops", async () => {
    const heard: string[] = [];
    // Subscribe to a type; deletes with no type should not fire it.
    stateManager.on("testEntity", () => {
      heard.push("testEntity");
    });

    const msg: IMessage = {
      eid: new Uint8Array(16).fill(5),
      off: 500,
      ctr: 25,
      len: 0,
      // bod: undefined
    };

    const results = await stateManager.apply([msg]);

    expect(results).toEqual([Status.Success]);
    expect(heard).toEqual([]);
  });

  test("handles mixed delete and mutate ops", async () => {
    const heard: string[] = [];
    stateManager.on("anotherEntity", () => {
      heard.push("anotherEntity");
    });
    stateManager.on("testEntity", () => {
      heard.push("testEntity");
    });

    const deleteMsg: IMessage = {
      eid: new Uint8Array(16).fill(6),
      off: 600,
      ctr: 30,
      len: 0,
    };

    const bod = entBod({ body: new TextEncoder().encode("test") });
    const mutateMsg: IMessage = {
      eid: new Uint8Array(16).fill(7),
      off: 700,
      ctr: 35,
      typ: "anotherEntity",
      len: bod.length,
      bod,
    };

    const results = await stateManager.apply([deleteMsg, mutateMsg]);

    expect(results).toEqual([Status.Success, Status.Success]);
    expect(heard).toContain("anotherEntity");
    expect(heard).not.toContain("testEntity");
  });

  test("holdNotify emits each type once and flushes dirty once", async () => {
    const notes: { n: number; held: boolean }[] = [];
    let flushed = 0;
    const applier = vi.fn().mockImplementation((ops) => ({
      stats: ops.map(() => Status.Success),
      types: new Set(
        ops.filter((op: { type?: string }) => op.type).map((
          op: { type: string },
        ) => op.type),
      ),
      eids: ops.map((op: { eid: Uint8Array }) => op.eid),
    }));
    const clear = vi.fn().mockResolvedValue(Status.Success);
    const mgr = new StateManager(
      applier,
      clear,
      (eids, held) => {
        notes.push({ n: eids.length, held });
      },
      {
        onDirtyFlush: () => {
          flushed += 1;
        },
      },
    );
    const heard: string[] = [];
    mgr.on("note", () => {
      heard.push("note");
    });
    mgr.on("task", () => {
      heard.push("task");
    });
    const bod = entBod({ body: new TextEncoder().encode("a") });
    const msg = (fill: number, typ: string): IMessage => ({
      eid: new Uint8Array(16).fill(fill),
      off: 1,
      ctr: 1,
      typ,
      len: bod.length,
      bod,
    });

    mgr.holdNotify();
    await mgr.apply([msg(1, "note")]);
    await mgr.apply([msg(2, "task")]);
    expect(heard).toEqual([]);
    expect(notes).toEqual([
      { n: 1, held: true },
      { n: 1, held: true },
    ]);
    expect(flushed).toBe(0);

    mgr.releaseNotify();
    expect(heard.sort()).toEqual(["note", "task"]);
    expect(flushed).toBe(1);

    await mgr.apply([msg(3, "note")]);
    expect(notes[2]).toEqual({ n: 1, held: false });
    expect(flushed).toBe(1);
    expect(heard.filter((t) => t === "note")).toHaveLength(2);
  });

  test("a cache hold does not emit from apply", async () => {
    let holds = 0;
    let releases = 0;
    const applier = vi.fn().mockImplementation((ops) => ({
      stats: ops.map(() => Status.Success),
      types: new Set(["note"]),
      eids: ops.map((op: { eid: Uint8Array }) => op.eid),
    }));
    const clear = vi.fn().mockResolvedValue(Status.Success);
    const mgr = new StateManager(applier, clear, undefined, {
      cacheDriven: true,
      holdEmit: () => {
        holds += 1;
      },
      releaseEmit: () => {
        releases += 1;
      },
    });
    const heard: string[] = [];
    mgr.on("note", () => {
      heard.push("note");
    });
    const bod = entBod({ body: new TextEncoder().encode("a") });
    const msg: IMessage = {
      eid: new Uint8Array(16).fill(8),
      off: 1,
      ctr: 1,
      typ: "note",
      len: bod.length,
      bod,
    };

    mgr.holdNotify();
    await mgr.apply([msg]);
    expect(heard).toEqual([]);
    expect(holds).toBe(1);
    mgr.releaseNotify();
    expect(heard).toEqual([]);
    expect(releases).toBe(1);
  });
});

describe("StateManager.clear", () => {
  test("invokes clearer and notifies subscribed types", async () => {
    const clearer = vi.fn().mockResolvedValue(Status.Success);
    const applier = vi.fn().mockResolvedValue({
      stats: [],
      types: new Set<string>(),
      eids: [],
    });
    const mgr = new StateManager(applier, clearer);
    const heard: string[] = [];
    mgr.on("todo", () => {
      heard.push("todo");
    });
    mgr.on("note", () => {
      heard.push("note");
    });

    const stat = await mgr.clear();

    expect(stat).toBe(Status.Success);
    expect(clearer).toHaveBeenCalledOnce();
    expect(heard.sort()).toEqual(["note", "todo"]);
  });

  test("does not notify when clearer fails", async () => {
    const clearer = vi.fn().mockResolvedValue(Status.DatabaseError);
    const applier = vi.fn().mockResolvedValue({
      stats: [],
      types: new Set<string>(),
      eids: [],
    });
    const mgr = new StateManager(applier, clearer);
    let heard = 0;
    mgr.on("todo", () => {
      heard += 1;
    });

    const stat = await mgr.clear();

    expect(stat).toBe(Status.DatabaseError);
    expect(heard).toBe(0);
  });
});
