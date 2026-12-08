// Protocol tables and the account catalog round-trip through a pager.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { Accounts, type AcctRow } from "../../shared/blockpile/dbs/accounts.ts";
import { type PageIO } from "../../shared/blockpile/btree/pager.ts";
import {
  type PageSeal,
  plainSeal,
} from "../../shared/blockpile/btree/pageseal.ts";
import { Dnlds } from "../../shared/blockpile/dbs/dnlds.ts";
import { type DnRow } from "../../shared/blockpile/dbs/dnrow.ts";
import { Hosts } from "../../shared/blockpile/dbs/hosts.ts";
import { type HostRow } from "../../shared/blockpile/dbs/hostrow.ts";
import { Msgs } from "../../shared/blockpile/dbs/msgs.ts";
import {
  apldApplied,
  apldError,
  apldPending,
  type MsgRow,
} from "../../shared/blockpile/dbs/msgrow.ts";
import { Realms } from "../../shared/blockpile/dbs/realms.ts";
import { Seqs } from "../../shared/blockpile/dbs/seqs.ts";
import { Uplds } from "../../shared/blockpile/dbs/uplds.ts";
import { Ents } from "../../shared/blockpile/dbs/ents.ts";
import { hashBytes, Status } from "../../shared/consts.ts";
import { err, ok, ValStat } from "../../shared/valstat.ts";

// plain leaves pages unchanged.
const plain = plainSeal;

// MemIO keeps the pager file in a buffer.
class MemIO implements PageIO {
  buf = new Uint8Array(0);

  // read copies len bytes at off. An empty file is NotFound.
  async read(off: number, len: number): Promise<ValStat<Uint8Array>> {
    if (this.buf.byteLength === 0 && off === 0) return err(Status.NotFound);
    if (off < 0 || len < 0 || off + len > this.buf.byteLength) {
      return err(Status.StorageError);
    }
    return ok(this.buf.slice(off, off + len));
  }

  // write copies bytes at off, growing the buffer.
  write(off: number, bytes: Uint8Array): Status {
    const end = off + bytes.byteLength;
    if (end > this.buf.byteLength) {
      const next = new Uint8Array(end);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf.set(bytes, off);
    return Status.Success;
  }

  // sync keeps the buffer. There is no disk.
  sync(): Status {
    return Status.Success;
  }

  // close drops nothing. The buffer stays for a reopen.
  close(): void {}
}

// hash is a 32-byte head hash whose last byte is n.
function hash(n: number): Uint8Array {
  const out = new Uint8Array(hashBytes);
  out[31] = n;
  return out;
}

// eid is a short stand-in for an entity id.
function eid(n: number): Uint8Array {
  return Uint8Array.of(n);
}

// msg is one archive row.
function msg(n: number, ctr: number, off = 0): MsgRow {
  return {
    eid: eid(n),
    off,
    ctr,
    typ: "note",
    body: Uint8Array.of(n, ctr),
    apld: apldPending,
    rlm: "home",
  };
}

// openMsgs creates a message pager.
async function openMsgs(io: PageIO = new MemIO()) {
  const mem = io instanceof MemIO ? io : new MemIO();
  const [msgs, st] = await Msgs.create(mem, plain);
  if (st !== Status.Success) throw new Error("msgs");
  return { io: mem, msgs };
}

// reopenMsgs opens io as a message pager.
async function reopenMsgs(io: MemIO) {
  const [msgs, st] = await Msgs.open(io, plain);
  if (st !== Status.Success) throw new Error("open");
  return msgs;
}

// openOne creates pager and runs create.
async function openOne<T>(
  create: (io: PageIO, seal: PageSeal) => Promise<ValStat<T>>,
) {
  const [db, st] = await create(new MemIO(), plain);
  if (st !== Status.Success || db === undefined) throw new Error("create");
  return db;
}

Deno.test("messages are stored and loaded by hash", async () => {
  const { msgs } = await openMsgs();
  const key = hash(1);
  assertEquals(await msgs.put(key, msg(1, 2)), Status.Success);
  const [got, st] = await msgs.get(key);
  if (st !== Status.Success || got === undefined) throw new Error("get");
  assertEquals(got.ctr, 2);
  assertEquals(got.typ, "note");
  assertEquals(got.body, Uint8Array.of(1, 2));
  assertEquals(got.rlm, "home");
  assertEquals(got.apld, apldPending);
  const [has, hst] = await msgs.has([key, hash(9), key]);
  assertEquals(hst, Status.Success);
  assertEquals(has, [true, false, true]);
  const [miss, mst] = await msgs.get(hash(9));
  assertEquals(mst, Status.Success);
  assertEquals(miss, undefined);
  assertEquals(
    await msgs.put(Uint8Array.of(1), msg(1, 1)),
    Status.InvalidParam,
  );
  assertEquals(await msgs.put(key, msg(1, 9)), Status.Success);
  const [again, ast] = await msgs.get(key);
  if (ast !== Status.Success || again === undefined) throw new Error("again");
  assertEquals(again.ctr, 2);
  const [n, nst] = await msgs.count();
  assertEquals(nst, Status.Success);
  assertEquals(n, 1);
});

Deno.test("last returns the greatest ctr, then the greatest off", async () => {
  const { msgs } = await openMsgs();
  assertEquals(await msgs.put(hash(1), msg(4, 1, 5)), Status.Success);
  assertEquals(await msgs.put(hash(2), msg(4, 3, 1)), Status.Success);
  assertEquals(await msgs.put(hash(3), msg(4, 3, 9)), Status.Success);
  assertEquals(await msgs.put(hash(4), msg(5, 100)), Status.Success);
  const [hit, st] = await msgs.last(eid(4));
  if (st !== Status.Success || hit === undefined) throw new Error("last");
  assertEquals(hit.hash, hash(3));
  assertEquals(hit.row.off, 9);
  const [none, nst] = await msgs.last(eid(8));
  assertEquals(nst, Status.Success);
  assertEquals(none, undefined);
});

Deno.test("apld filters list and count, and mark moves the row", async () => {
  const { msgs } = await openMsgs();
  assertEquals(await msgs.put(hash(1), msg(1, 1)), Status.Success);
  assertEquals(await msgs.put(hash(2), msg(2, 1)), Status.Success);
  const [n, cst] = await msgs.count(apldPending);
  assertEquals(cst, Status.Success);
  assertEquals(n, 2);
  assertEquals(await msgs.mark([hash(1)], apldApplied), Status.Success);
  assertEquals(
    await msgs.mark([hash(2)], apldError, Status.InvalidMessage),
    Status.Success,
  );
  const [pending, pst] = await msgs.count(apldPending);
  assertEquals(pst, Status.Success);
  assertEquals(pending, 0);
  const [bad, bst] = await msgs.list({ apld: apldError, body: false });
  if (bst !== Status.Success) throw new Error("list");
  assertEquals(bad.length, 1);
  assertEquals(bad[0]?.row.err, Status.InvalidMessage);
  assertEquals(bad[0]?.row.body, undefined);
  const [keys, kst] = await msgs.keys();
  if (kst !== Status.Success) throw new Error("keys");
  assertEquals(keys.length, 2);
  assertEquals(await msgs.del([hash(2)]), Status.Success);
  const [badN, bnst] = await msgs.count(apldError);
  assertEquals(bnst, Status.Success);
  assertEquals(badN, 0);
  const [left, lst] = await msgs.count();
  assertEquals(lst, Status.Success);
  assertEquals(left, 1);
  const [gone, gst] = await msgs.last(eid(2));
  assertEquals(gst, Status.Success);
  assertEquals(gone, undefined);
});

Deno.test("mark moves the apld letter without copying the body", async () => {
  const { io, msgs } = await openMsgs();
  const body = new Uint8Array(5000);
  body[0] = 4;
  body[4999] = 5;
  const row = msg(1, 1);
  row.body = body;
  assertEquals(await msgs.put(hash(1), row), Status.Success);
  assertEquals(await msgs.flush(), Status.Success);
  const before = io.buf.byteLength;
  assertEquals(
    await msgs.mark([hash(1), hash(9)], apldApplied),
    Status.Success,
  );
  assertEquals(await msgs.flush(), Status.Success);
  assertEquals(io.buf.byteLength, before);
  const [got, st] = await msgs.get(hash(1));
  if (st !== Status.Success || got === undefined) throw new Error("get");
  assertEquals(got.apld, apldApplied);
  assertEquals(got.err, undefined);
  assertEquals(got.body, body);
  const [all, lst] = await msgs.list({ body: false });
  if (lst !== Status.Success) throw new Error("list");
  assertEquals(all.length, 1);
  assertEquals(all[0]?.row.apld, apldApplied);
  assertEquals(all[0]?.row.len, 5000);
  assertEquals(all[0]?.row.body, undefined);
  assertEquals(
    await msgs.mark([hash(1)], apldError, Status.InvalidMessage),
    Status.Success,
  );
  assertEquals(await msgs.flush(), Status.Success);
  assertEquals(io.buf.byteLength, before);
  const [bad, bst] = await msgs.get(hash(1));
  if (bst !== Status.Success || bad === undefined) throw new Error("bad");
  assertEquals(bad.apld, apldError);
  assertEquals(bad.err, Status.InvalidMessage);
  assertEquals(bad.body, body);
  assertEquals(
    await msgs.mark([hash(1)], apldError, Status.HashMismatch),
    Status.Success,
  );
  assertEquals(await msgs.flush(), Status.Success);
  assertEquals(io.buf.byteLength, before);
  const [errs, est] = await msgs.list({ apld: apldError });
  if (est !== Status.Success) throw new Error("errs");
  assertEquals(errs.length, 1);
  assertEquals(errs[0]?.row.err, Status.HashMismatch);
  assertEquals(errs[0]?.row.body, body);
  assertEquals(
    await msgs.mark([hash(1)], apldError, Status.HashMismatch),
    Status.Success,
  );
  assertEquals(await msgs.flush(), Status.Success);
  assertEquals(io.buf.byteLength, before);
  msgs.close();
  const again = await reopenMsgs(io);
  const [kept, kst] = await again.get(hash(1));
  if (kst !== Status.Success || kept === undefined) throw new Error("kept");
  assertEquals(kept.apld, apldError);
  assertEquals(kept.err, Status.HashMismatch);
  assertEquals(kept.body, body);
  const born = msg(2, 1);
  born.apld = apldError;
  born.err = Status.InvalidMessage;
  assertEquals(await again.put(hash(2), born), Status.Success);
  const [other, ost] = await again.get(hash(2));
  if (ost !== Status.Success || other === undefined) throw new Error("other");
  assertEquals(other.apld, apldError);
  assertEquals(other.err, Status.InvalidMessage);
  assertEquals(other.body, Uint8Array.of(2, 1));
  again.close();
});

Deno.test("a body larger than a leaf round-trips", async () => {
  const { msgs } = await openMsgs();
  const body = new Uint8Array(5000);
  body[0] = 9;
  body[4999] = 8;
  const row = msg(1, 1);
  row.body = body;
  assertEquals(await msgs.put(hash(1), row), Status.Success);
  const [got, st] = await msgs.get(hash(1));
  if (st !== Status.Success || got === undefined) throw new Error("get");
  assertEquals(got.body?.byteLength, 5000);
  assertEquals(got.body?.[0], 9);
  assertEquals(got.body?.[4999], 8);
});

Deno.test("a flush reopens the message pager", async () => {
  const { io, msgs } = await openMsgs();
  assertEquals(await msgs.put(hash(7), msg(7, 4)), Status.Success);
  assertEquals(await msgs.flush(), Status.Success);
  assertEquals(msgs.gen(), 1);
  msgs.close();
  const again = await reopenMsgs(io);
  const [got, st] = await again.get(hash(7));
  if (st !== Status.Success || got === undefined) throw new Error("reopen");
  assertEquals(got.ctr, 4);
  assertEquals(await again.put(hash(8), msg(8, 1)), Status.Success);
  const [kept, kst] = await again.get(hash(7));
  if (kst !== Status.Success || kept === undefined) throw new Error("kept");
  assertEquals(kept.ctr, 4);
  const [next, nst] = await again.get(hash(8));
  if (nst !== Status.Success || next === undefined) throw new Error("next");
  assertEquals(next.ctr, 1);
  again.close();
});

Deno.test("a missing upload deq does not rewrite the pager", async () => {
  const io = new MemIO();
  const [uplds, st] = await Uplds.create(io, plain);
  if (st !== Status.Success || uplds === undefined) throw new Error("uplds");
  assertEquals(await uplds.enq("h", [hash(1)]), Status.Success);
  assertEquals(await uplds.flush(), Status.Success);
  const gen = uplds.gen();
  const before = io.buf.slice();
  assertEquals(await uplds.deq("h", [hash(2)]), Status.Success);
  assertEquals(await uplds.flush(), Status.Success);
  assertEquals(uplds.gen(), gen);
  assertEquals(io.buf, before);
  assertEquals(await uplds.deq("h", [hash(1)]), Status.Success);
  assertEquals(await uplds.flush(), Status.Success);
  assertEquals(uplds.gen(), gen + 1);
  const [n, cst] = await uplds.count();
  assertEquals(cst, Status.Success);
  assertEquals(n, 0);
  uplds.close();
});

Deno.test("hosts, cursors, and queues are separate pagers", async () => {
  const hosts = await openOne(Hosts.create);
  const seqs = await openOne(Seqs.create);
  const uplds = await openOne(Uplds.create);
  const dnlds = await openOne(Dnlds.create);
  const host: HostRow = {
    label: "h",
    handle: "https://host.example/a",
    idx: 1,
    clockOffset: -40.5,
    sub: {
      term: 5,
      elapsed: 1,
      stat: { quota: 10, usage: 2 },
      dyn: { quota: 0 },
    },
  };
  assertEquals(await hosts.put(host), Status.Success);
  assertEquals(await seqs.put("h", "", 0, 3), Status.Success);
  assertEquals(await seqs.put("h", "home", 1, 8), Status.Success);
  const [has, hst] = await seqs.has("h");
  assertEquals(hst, Status.Success);
  assertEquals(has, true);
  const [seq, sst] = await seqs.get("h", "home", 1);
  assertEquals(sst, Status.Success);
  assertEquals(seq, 8);
  assertEquals(await uplds.enq("h", [hash(1), hash(2)]), Status.Success);
  const dn: DnRow = {
    host: "h",
    seq: 4,
    kdm: Uint8Array.of(1, 2),
    eid: eid(3),
    off: 0,
    ctr: 1,
    typ: "note",
    len: 2,
    hsh: hash(1),
  };
  assertEquals(await dnlds.put(dn), Status.Success);
  assertEquals(
    await dnlds.put({ ...dn, seq: 9, label: "home", index: 1 }),
    Status.Success,
  );
  const [got, gst] = await hosts.get("h");
  if (gst !== Status.Success || got === undefined) throw new Error("host");
  assertEquals(got.clockOffset, -40);
  assertEquals(got.sub?.stat.usage, 2);
  assertEquals(got.sub?.dyn.quota, 0);
  const [queued, ust] = await uplds.list("h");
  if (ust !== Status.Success) throw new Error("up");
  assertEquals(queued.length, 2);
  assertEquals(await uplds.deq("h", [hash(1)]), Status.Success);
  const [n, cst] = await uplds.count();
  assertEquals(cst, Status.Success);
  assertEquals(n, 1);
  const [rows, dst] = await dnlds.list();
  if (dst !== Status.Success) throw new Error("dn");
  assertEquals(rows.length, 2);
  const named = rows.find((row) => row.seq === 9);
  assertEquals(named?.label, "home");
  assertEquals(named?.index, 1);
  const plain = rows.find((row) => row.seq === 4);
  assertEquals(plain?.label, undefined);
  assertEquals(await dnlds.del("h", [4]), Status.Success);
  assertEquals(await hosts.del("h"), Status.Success);
  const [kept, kst] = await seqs.has("h");
  assertEquals(kst, Status.Success);
  assertEquals(kept, true);
  assertEquals(await seqs.drop("h"), Status.Success);
  assertEquals(await uplds.drop("h"), Status.Success);
  assertEquals(await dnlds.drop("h"), Status.Success);
  const [left, lst] = await dnlds.list();
  if (lst !== Status.Success) throw new Error("left");
  assertEquals(left.length, 0);
  const [still, qst] = await seqs.has("h");
  assertEquals(qst, Status.Success);
  assertEquals(still, false);
  const [noUp, nst] = await uplds.count();
  assertEquals(nst, Status.Success);
  assertEquals(noUp, 0);
  hosts.close();
  seqs.close();
  uplds.close();
  dnlds.close();
});

Deno.test("wiping messages leaves realms and the ent file", async () => {
  const ents = new MemIO();
  const [tree, tst] = await Ents.create(ents, plain);
  if (tst !== Status.Success) throw new Error("tree");
  assertEquals(await tree.flush(), Status.Success);
  const before = ents.buf.slice();

  const realms = await openOne(Realms.create);
  const { msgs } = await openMsgs();
  assertEquals(
    await realms.put({ label: "home", index: 2, prior: [0, 1] }),
    Status.Success,
  );
  assertEquals(await msgs.put(hash(1), msg(1, 1)), Status.Success);
  assertEquals(await msgs.wipe(), Status.Success);
  const [realm, rst] = await realms.get("home");
  if (rst !== Status.Success || realm === undefined) throw new Error("realm");
  assertEquals(realm.prior, [0, 1]);
  const [n, nst] = await msgs.count();
  assertEquals(nst, Status.Success);
  assertEquals(n, 0);
  assertEquals(await msgs.flush(), Status.Success);
  assertEquals(ents.buf, before);
  tree.close();
  msgs.close();
  realms.close();
});

Deno.test("an unflushed message pager does not open", async () => {
  const [, st] = await Msgs.open(new MemIO(), plain);
  assertEquals(st, Status.InvalidMessage);
});

Deno.test("a long label is rejected", async () => {
  const hosts = await openOne(Hosts.create);
  const label = "x".repeat(256);
  assertEquals(
    await hosts.put({ label, handle: "https://h" }),
    Status.VarLimitExceeded,
  );
  hosts.close();
});

Deno.test("accounts round-trip through their own pager", async () => {
  const io = new MemIO();
  const [accts, ast] = await Accounts.create(io, plain);
  if (ast !== Status.Success) throw new Error("accts");
  const row: AcctRow = {
    label: "",
    acct: "abcd",
    data: "data-abcd",
    ents: "ents-abcd",
    nonce: new Uint8Array(32).fill(3),
    fingerprint: new Uint8Array(32).fill(4),
    ring: {
      salt: new Uint8Array(32).fill(5),
      entries: [{
        sealed: new Uint8Array(72).fill(6),
        credId: Uint8Array.of(7, 8),
        tag: new Uint8Array(32).fill(9),
        nick: "phone",
        enrolledAt: 10,
        lastUsedAt: 11,
        attachment: "platform",
        transports: ["internal"],
        aaguid: new Uint8Array(16).fill(12),
        enrolledOs: "linux",
      }],
    },
  };
  assertEquals(await accts.put(row), Status.Success);
  assertEquals(await accts.flush(), Status.Success);
  assertEquals(accts.gen(), 1);
  accts.close();
  const [again, gst] = await Accounts.open(io, plain);
  if (gst !== Status.Success) throw new Error("open");
  const [got, st] = await again.get("");
  if (st !== Status.Success || got === undefined) throw new Error("get");
  assertEquals(got.acct, "abcd");
  assertEquals(got.ents, "ents-abcd");
  assertEquals(got.nonce, row.nonce);
  assertEquals(got.fingerprint, row.fingerprint);
  assertEquals(got.ring?.entries.length, 1);
  assertEquals(got.ring?.entries[0]?.nick, "phone");
  assertEquals(got.ring?.entries[0]?.sealed, row.ring?.entries[0]?.sealed);
  assertEquals(got.ring?.entries[0]?.aaguid, row.ring?.entries[0]?.aaguid);
  const [list, lst] = await again.list();
  if (lst !== Status.Success) throw new Error("list");
  assertEquals(list.length, 1);
  assertEquals(await again.del("missing"), Status.Success);
  assertEquals(await again.wipe(), Status.Success);
  const [empty, est] = await again.list();
  if (est !== Status.Success) throw new Error("empty");
  assertEquals(empty.length, 0);
  again.close();
});
