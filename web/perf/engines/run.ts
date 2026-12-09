// Compares EntIDB and TreeEntDB in the browser on the same ops.

import crypto from "../../src/crypto";
import { openEntIDB } from "../../src/entdb/idb";
import { openTreeEntDB } from "../../src/entdb/tree";
import { bytesEqual } from "../../src/shared/binary";
import {
  type PageSeal,
  plainSeal,
} from "../../src/shared/blockpile/btree/pageseal";
import { makeEID } from "../../src/shared/codecs/eid";
import { openPage, pagePlain, sealPage } from "../../src/shared/crypto/page";
import { hashBytes, Status } from "../../src/shared/consts";
import type { EntityID, IEntDB, IOp } from "../../src/shared/types";
import { deleteDatabase } from "../../src/stores/idb/idbutil";

const idbName = "bench-ent-idb";
const treeName = "bench-ent-tree";
const boxName = "bench-ent-box";
const createdAt = new Date(1_000_000);

// Held is an open engine. close drops its IndexedDB connection.
type Held = IEntDB & { close(): void };

type Digest = {
  notes: number;
  tasks: number;
  hot: number;
  sum: Uint8Array;
};

type Times = {
  apply: number;
  update: number;
  drop: number;
  open: number;
  list: number;
  listWarm: number;
  tag: number;
  count: number;
  sum: number;
  open2: number;
  getCold: number;
};

export type Row = {
  name: string;
  idb: number;
  tree: number;
  box: number;
};

export type Report = {
  n: number;
  batch: number;
  rounds: number;
  ok: boolean;
  note: string;
  rows: Row[];
};

// compare times EntIDB, the plain b-tree, and the secretbox b-tree.
// Read rows are the median of rounds. Engines swap who goes first each round.
export async function compare(
  n: number,
  batch: number,
  rounds: number,
  onStep?: (line: string) => void,
): Promise<Report> {
  // Each engine must store at least the updated row and a different delete.
  if (!Number.isInteger(n) || n < 2) throw new Error("n");
  if (!Number.isInteger(batch) || batch < 1) throw new Error("batch");
  if (!Number.isInteger(rounds) || rounds < 1) throw new Error("rounds");

  // Drop leftover bench databases from a previous run.
  await deleteDatabase(idbName);
  await deleteDatabase(treeName);
  await deleteDatabase(boxName);

  // The file key stays until the run finishes, then it is wiped.
  const made = await fileSeal();
  const openBox = () => openNamed(boxName, made.seal);
  let idb: Held | undefined;
  let tree: Held | undefined;
  let box: Held | undefined;
  const slots: Slot[] = [];
  try {
    // A short update and delete must agree before the timed fill.
    onStep?.("check");
    idb = await openIdb();
    tree = await openTree();
    box = await openBox();
    const left = await check(idb);
    const mid = await check(tree);
    const right = await check(box);
    const bad = checkNote(left, mid, right);
    if (bad !== "") return fail(n, batch, rounds, bad);
    if (await idb.clear() !== Status.Success) throw new Error("idb clear");
    if (await tree.clear() !== Status.Success) throw new Error("tree clear");
    if (await box.clear() !== Status.Success) throw new Error("box clear");

    // One fill each. The read rounds below trade places.
    const ops = opsOf(n);
    const first = ops[0];
    const last = ops[ops.length - 1];
    if (first === undefined || last === undefined) throw new Error("ops");
    const idbDb = idb;
    const treeDb = tree;
    const boxDb = box;
    if (idbDb === undefined || treeDb === undefined || boxDb === undefined) {
      throw new Error("open");
    }
    slots.push({
      name: "idb",
      open: openIdb,
      cur: idbDb,
      wrote: await fill(idbDb, ops, batch, (step) => onStep?.(`idb ${step}`)),
      reads: [],
      sum: undefined,
    });
    idb = undefined;
    slots.push({
      name: "tree",
      open: openTree,
      cur: treeDb,
      wrote: await fill(treeDb, ops, batch, (step) => onStep?.(`tree ${step}`)),
      reads: [],
      sum: undefined,
    });
    tree = undefined;
    slots.push({
      name: "box",
      open: openBox,
      cur: boxDb,
      wrote: await fill(boxDb, ops, batch, (step) => onStep?.(`box ${step}`)),
      reads: [],
      sum: undefined,
    });
    box = undefined;

    // Each round starts on the next engine, then reopens for a cold list.
    for (let r = 0; r < rounds; r++) {
      for (let i = 0; i < slots.length; i++) {
        const slot = slots[(r + i) % slots.length];
        if (slot === undefined) throw new Error("order");
        const read = await readOnce(slot.cur, slot.open, first.eid, (step) => {
          onStep?.(`${slot.name} ${r} ${step}`);
        });
        slot.cur = read.cur;
        slot.sum = read.sum;
        slot.reads.push(read.times);
      }
    }

    const a = slots[0];
    const b = slots[1];
    const c = slots[2];
    if (a === undefined || b === undefined || c === undefined) {
      throw new Error("slots");
    }
    const aSum = a.sum;
    const bSum = b.sum;
    const cSum = c.sum;
    if (aSum === undefined || bSum === undefined || cSum === undefined) {
      throw new Error("checksum");
    }
    const aDigest = await digestOf(a.cur, last.eid, aSum);
    const bDigest = await digestOf(b.cur, last.eid, bSum);
    const cDigest = await digestOf(c.cur, last.eid, cSum);
    const ok = sameDigest(aDigest, bDigest) && sameDigest(aDigest, cDigest);
    const note = ok
      ? `same. ${
        digestNote(aDigest)
      }. read rows are the median of ${rounds} rounds; engines rotate. writes are one pass.`
      : `mismatch. idb ${digestNote(aDigest)}. tree ${
        digestNote(bDigest)
      }. box ${digestNote(cDigest)}.`;
    return {
      n,
      batch,
      rounds,
      ok,
      note,
      rows: rowsOf(
        mix(a.wrote, a.reads),
        mix(b.wrote, b.reads),
        mix(c.wrote, c.reads),
      ),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return fail(n, batch, rounds, msg);
  } finally {
    idb?.close();
    tree?.close();
    box?.close();
    for (const slot of slots) slot.cur.close();
    made.key.fill(0);
  }
}

// Slot is one engine across the fill and the read rounds.
type Slot = {
  name: string;
  open: () => Promise<Held>;
  cur: Held;
  wrote: Wrote;
  reads: Times[];
  sum: Uint8Array | undefined;
};

// Wrote is the one fill pass. Reads are repeated separately.
type Wrote = {
  apply: number;
  update: number;
  drop: number;
};

// fail is a report that stopped before timings.
function fail(n: number, batch: number, rounds: number, note: string): Report {
  return { n, batch, rounds, ok: false, note, rows: [] };
}

// openIdb opens the pure IndexedDB engine.
async function openIdb(): Promise<Held> {
  return await openEntIDB(idbName);
}

// openTree opens the plain b-tree on its own page database.
function openTree(): Promise<Held> {
  return openNamed(treeName, plainSeal);
}

// openNamed opens a b-tree page database under seal.
async function openNamed(name: string, seal: PageSeal): Promise<Held> {
  const [db, st] = await openTreeEntDB(name, seal);
  if (st !== Status.Success || db === undefined) {
    throw new Error(`tree open ${Status[st]}`);
  }
  return db;
}

// fileSeal returns the page secretbox and its file key.
async function fileSeal(): Promise<{ seal: PageSeal; key: Uint8Array }> {
  const key = await crypto.genRandomBytes(hashBytes);
  return {
    key,
    seal: {
      plainBytes: pagePlain,
      seal(id, plain) {
        return sealPage(key, id, plain);
      },
      open(id, stored) {
        return openPage(key, id, stored);
      },
    },
  };
}

// check applies one update and one delete, then reads them back.
async function check(db: Held): Promise<Digest> {
  const a = eidOf(1);
  const b = eidOf(2);
  const c = eidOf(3);
  const body = new Uint8Array([1, 2, 3, 4]);
  const next = new Uint8Array([9]);
  await applyAll(db, [
    { eid: a, off: 0, ctr: 1, type: "note", body },
    { eid: b, off: 0, ctr: 1, type: "task", body, tags: ["hot"] },
    { eid: c, off: 0, ctr: 1, type: "note", body, pid: a },
  ], 3);
  await applyAll(db, [
    { eid: a, off: 5, ctr: 2, type: "note", body: next },
  ], 1);
  await applyAll(db, [{ eid: b, off: 5, ctr: 2 }], 1);

  // The update is visible and the delete is a tombstone.
  const [ent, est] = await db.getEnt<Uint8Array>(a);
  if (est !== Status.Success || ent === undefined) throw new Error("get");
  if (ent.body.byteLength !== 1 || ent.body[0] !== 9) throw new Error("body");
  const [gone, gst] = await db.getEnt<Uint8Array>(b);
  if (gst !== Status.Success || gone !== undefined) throw new Error("live");
  await tombOf(db, b);
  const sum = await sumOf(db);
  return await digestOf(db, b, sum);
}

// fill writes the timed inserts, one update, and one delete.
async function fill(
  db: Held,
  ops: IOp[],
  batch: number,
  onStep: (step: string) => void,
): Promise<Wrote> {
  const first = ops[0];
  const last = ops[ops.length - 1];
  if (first === undefined || last === undefined) throw new Error("ops");
  onStep("apply");
  const apply = await take(() => applyAll(db, ops, batch));
  onStep("update");
  const update = await take(() => applyAll(db, [updateOf(first)], 1));
  onStep("delete");
  const drop = await take(() => applyAll(db, [deleteOf(last)], 1));
  return { apply, update, drop };
}

// readOnce reopens db and times one cold list. cur comes back open.
async function readOnce(
  start: Held,
  open: () => Promise<Held>,
  eid: EntityID,
  onStep: (step: string) => void,
): Promise<{ cur: Held; times: Times; sum: Uint8Array }> {
  let cur = start;
  let done = false;
  try {
    // First query after open is the type list. The pager cache is empty.
    cur.close();
    onStep("open");
    const opened = await take(async () => {
      cur = await open();
    });
    onStep("list-cold");
    const list = await take(() => listNotes(cur));
    onStep("list-warm");
    const listWarm = await take(() => listNotes(cur));
    onStep("tag");
    const tag = await take(() => hotNotes(cur));
    onStep("count");
    const count = await take(() => countNotes(cur));
    onStep("checksum");
    let sum: Uint8Array | undefined;
    const checksum = await take(async () => {
      sum = await sumOf(cur);
    });
    if (sum === undefined) throw new Error("checksum");

    // Point get from a second open, before another list.
    cur.close();
    onStep("open-again");
    const open2 = await take(async () => {
      cur = await open();
    });
    onStep("get-cold");
    const getCold = await take(() => oneEnt(cur, eid));
    done = true;
    return {
      cur,
      sum,
      times: {
        apply: 0,
        update: 0,
        drop: 0,
        open: opened,
        list,
        listWarm,
        tag,
        count,
        sum: checksum,
        open2,
        getCold,
      },
    };
  } finally {
    if (!done) cur.close();
  }
}

// mix keeps the one fill and the median of the read rounds.
function mix(wrote: Wrote, reads: Times[]): Times {
  return {
    apply: wrote.apply,
    update: wrote.update,
    drop: wrote.drop,
    open: median(reads.map((r) => r.open)),
    list: median(reads.map((r) => r.list)),
    listWarm: median(reads.map((r) => r.listWarm)),
    tag: median(reads.map((r) => r.tag)),
    count: median(reads.map((r) => r.count)),
    sum: median(reads.map((r) => r.sum)),
    open2: median(reads.map((r) => r.open2)),
    getCold: median(reads.map((r) => r.getCold)),
  };
}

// median is the middle sample. An even count averages the two middle ones.
function median(xs: number[]): number {
  const s = xs.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const hi = s[mid];
  if (hi === undefined) throw new Error("median");
  if (s.length % 2 === 1) return hi;
  const lo = s[mid - 1];
  if (lo === undefined) throw new Error("median");
  return (lo + hi) / 2;
}

// opsOf builds n inserts. Every 8th is a task. Notes at 16*k+1 are tagged.
function opsOf(n: number): IOp[] {
  const ops: IOp[] = [];
  for (let i = 0; i < n; i++) {
    const op: IOp = {
      eid: eidOf(i),
      off: i,
      ctr: 1,
      type: i % 8 === 0 ? "task" : "note",
      body: bodyOf(i),
    };
    if (i % 16 === 1 && "type" in op) op.tags = ["hot"];
    if (i > 1 && i % 32 === 1 && "type" in op) op.pid = eidOf(0);
    ops.push(op);
  }
  return ops;
}

// eidOf packs n into an entity id at one fixed creation time.
function eidOf(n: number): EntityID {
  const id = new Uint8Array(4);
  new DataView(id.buffer).setUint32(0, n);
  const [eid, st] = makeEID({ id, ts: createdAt });
  if (st !== Status.Success || eid === undefined) throw new Error("eid");
  return eid;
}

// bodyOf is 64 bytes tagged with n.
function bodyOf(n: number): Uint8Array {
  const body = new Uint8Array(64);
  new DataView(body.buffer).setUint32(0, n);
  return body;
}

// updateOf is a newer write of the same ent.
function updateOf(op: IOp): IOp {
  if (!("type" in op)) throw new Error("update");
  return {
    eid: op.eid,
    off: op.off + 1,
    ctr: op.ctr + 1,
    type: op.type,
    body: op.body,
    tags: op.tags,
    pid: op.pid,
  };
}

// deleteOf tombs op. off skips the update when op was just updated.
function deleteOf(op: IOp): IOp {
  return { eid: op.eid, off: op.off + 2, ctr: op.ctr + 1 };
}

// applyAll writes ops in batches and rejects a status other than success.
async function applyAll(db: Held, ops: readonly IOp[], batch: number) {
  for (let i = 0; i < ops.length; i += batch) {
    const part = ops.slice(i, i + batch);
    const res = await db.apply(part);
    for (const st of res.stats) {
      if (st !== Status.Success) throw new Error(`apply ${Status[st]}`);
    }
  }
}

// take returns how many milliseconds fn took.
async function take(fn: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
}

// listNotes reads every live note and touches one body.
async function listNotes(db: Held) {
  const [ents, st] = await db.getEntities<Uint8Array>({ type: "note" });
  if (st !== Status.Success || ents === undefined) throw new Error("list");
  const body = ents[0]?.body;
  if (ents.length > 0 && (body === undefined || body.byteLength < 1)) {
    throw new Error("list body");
  }
}

// hotNotes reads notes tagged hot.
async function hotNotes(db: Held) {
  const [ents, st] = await db.getEntities<Uint8Array>({
    type: "note",
    tag: "hot",
  });
  if (st !== Status.Success || ents === undefined) throw new Error("tag");
  const body = ents[0]?.body;
  if (ents.length > 0 && (body === undefined || body.byteLength < 1)) {
    throw new Error("tag body");
  }
}

// countNotes counts live notes.
async function countNotes(db: Held) {
  const [n, st] = await db.countEntities({ type: "note" });
  if (st !== Status.Success || n === undefined) throw new Error("count");
}

// oneEnt reads one live ent.
async function oneEnt(db: Held, eid: EntityID) {
  const [ent, st] = await db.getEnt<Uint8Array>(eid);
  if (st !== Status.Success || ent === undefined) throw new Error("get");
  if (ent.body.byteLength < 1) throw new Error("body");
}

// tombOf requires a permanent delete, not a missing row.
async function tombOf(db: Held, eid: EntityID) {
  const [row, st] = await db.getRow<Uint8Array>(eid);
  if (st !== Status.Success || row === undefined || "type" in row) {
    throw new Error("tomb");
  }
}

// sumOf is the frontier checksum.
async function sumOf(db: Held): Promise<Uint8Array> {
  const [sum, st] = await db.checksum(crypto);
  if (st !== Status.Success || sum === undefined) throw new Error("checksum");
  return sum;
}

// digestOf counts what both engines must agree on. sum was already computed.
async function digestOf(
  db: Held,
  dropped: EntityID,
  sum: Uint8Array,
): Promise<Digest> {
  const [notes, nst] = await db.countEntities({ type: "note" });
  if (nst !== Status.Success || notes === undefined) throw new Error("count");
  const [tasks, tst] = await db.countEntities({ type: "task" });
  if (tst !== Status.Success || tasks === undefined) throw new Error("count");
  const [hot, hst] = await db.getEntities<Uint8Array>({
    type: "note",
    tag: "hot",
  });
  if (hst !== Status.Success || hot === undefined) throw new Error("tag");
  await tombOf(db, dropped);
  return { notes, tasks, hot: hot.length, sum };
}

// sameDigest is true when the live counts and the frontier checksum match.
function sameDigest(a: Digest, b: Digest): boolean {
  return a.notes === b.notes && a.tasks === b.tasks && a.hot === b.hot &&
    bytesEqual(a.sum, b.sum);
}

// digestNote is the counts, for the report line.
function digestNote(d: Digest): string {
  return `notes ${d.notes}, tasks ${d.tasks}, hot ${d.hot}`;
}

// diffNote lists the check fields that disagreed.
function diffNote(a: Digest, b: Digest): string {
  const bits: string[] = [];
  if (a.notes !== b.notes) bits.push(`notes ${a.notes} vs ${b.notes}`);
  if (a.tasks !== b.tasks) bits.push(`tasks ${a.tasks} vs ${b.tasks}`);
  if (a.hot !== b.hot) bits.push(`hot ${a.hot} vs ${b.hot}`);
  if (!bytesEqual(a.sum, b.sum)) bits.push("checksum");
  return bits.join(", ");
}

// checkNote is empty when the three frontiers match.
function checkNote(idb: Digest, tree: Digest, box: Digest): string {
  const bits: string[] = [];
  const treeDiff = diffNote(idb, tree);
  const boxDiff = diffNote(idb, box);
  if (treeDiff !== "") bits.push(`tree ${treeDiff}`);
  if (boxDiff !== "") bits.push(`box ${boxDiff}`);
  if (bits.length === 0) return "";
  return `check ${bits.join("; ")}`;
}

// rowsOf lines up the three timing sets. Values are milliseconds.
function rowsOf(idb: Times, tree: Times, box: Times): Row[] {
  return [
    row("apply", idb.apply, tree.apply, box.apply),
    row("update", idb.update, tree.update, box.update),
    row("delete", idb.drop, tree.drop, box.drop),
    row("open", idb.open, tree.open, box.open),
    row("list-cold", idb.list, tree.list, box.list),
    row("list-warm", idb.listWarm, tree.listWarm, box.listWarm),
    row("tag", idb.tag, tree.tag, box.tag),
    row("count", idb.count, tree.count, box.count),
    row("checksum", idb.sum, tree.sum, box.sum),
    row("open-again", idb.open2, tree.open2, box.open2),
    row("get-cold", idb.getCold, tree.getCold, box.getCold),
  ];
}

// row rounds one step to 0.01 ms.
function row(name: string, idb: number, tree: number, box: number): Row {
  return {
    name,
    idb: Math.round(idb * 100) / 100,
    tree: Math.round(tree * 100) / 100,
    box: Math.round(box * 100) / 100,
  };
}

// boot draws the page and runs when the URL says auto=1.
function boot() {
  if (typeof document === "undefined") return;
  const app = document.getElementById("app");
  const out = document.getElementById("out");
  const status = document.getElementById("status");
  if (app === null || out === null || status === null) return;

  const params = new URLSearchParams(location.search);
  const nIn = numInput(params.get("n"), 100000);
  const batchIn = numInput(params.get("batch"), 100);
  const roundsIn = numInput(params.get("rounds"), 6);
  const button = document.createElement("button");
  button.textContent = "Run";
  const table = document.createElement("div");
  app.append(
    field("N", nIn),
    field("Batch", batchIn),
    field("Rounds", roundsIn),
    button,
    table,
  );

  // go runs one comparison and publishes the JSON the driver reads.
  async function go() {
    button.disabled = true;
    const n = readNum(nIn, 100000);
    const batch = readNum(batchIn, 100);
    const rounds = readNum(roundsIn, 5);
    const report = await compare(n, batch, rounds, (line) => {
      status.textContent = line;
    });
    status.textContent = report.ok ? "done" : "failed";
    table.replaceChildren(draw(report));
    out.textContent = JSON.stringify(report);
    button.disabled = false;
  }

  button.addEventListener("click", () => {
    void go();
  });
  if (params.get("auto") === "1") void go();
}

// numInput is a number field. raw overrides the fallback when it is an integer.
function numInput(raw: string | null, fallback: number): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "number";
  const n = raw === null ? NaN : Number(raw);
  input.value = String(Number.isInteger(n) && n > 0 ? n : fallback);
  return input;
}

// readNum reads an input, or fallback when the text is not an integer.
function readNum(input: HTMLInputElement, fallback: number): number {
  const n = Number(input.value);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return n;
}

// field is a labeled control.
function field(name: string, input: HTMLInputElement): HTMLLabelElement {
  const label = document.createElement("label");
  label.append(name, input);
  return label;
}

// draw is the result table.
function draw(report: Report): HTMLTableElement {
  const table = document.createElement("table");
  const head = document.createElement("tr");
  for (
    const name of [
      "step",
      "idb ms",
      "tree ms",
      "box ms",
      "tree/idb",
      "box/tree",
    ]
  ) {
    const cell = document.createElement("th");
    cell.textContent = name;
    head.append(cell);
  }
  table.append(head);
  const note = document.createElement("caption");
  note.textContent = report.note;
  table.append(note);
  for (const line of report.rows) {
    const tr = document.createElement("tr");
    const ratio = line.idb === 0 ? "" : (line.tree / line.idb).toFixed(2);
    const over = line.tree === 0 ? "" : (line.box / line.tree).toFixed(2);
    for (
      const text of [
        line.name,
        String(line.idb),
        String(line.tree),
        String(line.box),
        ratio,
        over,
      ]
    ) {
      const cell = document.createElement("td");
      cell.textContent = text;
      tr.append(cell);
    }
    table.append(tr);
  }
  return table;
}

boot();
