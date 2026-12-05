// Protocol tables and the account catalog round-trip through a pager.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { Accounts, type AcctRow } from "../../shared/blockpile/accounts.ts";
import { type PageIO, Pager } from "../../shared/blockpile/pager.ts";
import { Dns } from "../../shared/blockpile/dns.ts";
import { type DnRow } from "../../shared/blockpile/dnrow.ts";
import { Hosts } from "../../shared/blockpile/hosts.ts";
import { type HostRow } from "../../shared/blockpile/hostrow.ts";
import { Msgs } from "../../shared/blockpile/msgs.ts";
import {
  apldApplied,
  apldError,
  apldPending,
  type MsgRow,
} from "../../shared/blockpile/msgrow.ts";
import { Realms } from "../../shared/blockpile/realms.ts";
import { Seqs } from "../../shared/blockpile/seqs.ts";
import { Ups } from "../../shared/blockpile/ups.ts";
import { TreeDB } from "../../shared/blockpile/treedb.ts";
import { hashBytes, Status } from "../../shared/consts.ts";
import { err, ok, ValStat } from "../../shared/valstat.ts";

// MemIO keeps the pager file in a buffer.
class MemIO implements PageIO {
  buf = new Uint8Array(0);

  // read copies len bytes at off. An empty file is NotFound.
  read(off: number, len: number): ValStat<Uint8Array> {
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
function openMsgs(io: PageIO = new MemIO()): { io: MemIO; msgs: Msgs } {
  const mem = io instanceof MemIO ? io : new MemIO();
  const [pager, pst] = Pager.open(mem);
  if (pst !== Status.Success || pager === undefined) throw new Error("pager");
  const [msgs, st] = Msgs.create(pager);
  if (st !== Status.Success || msgs === undefined) throw new Error("msgs");
  return { io: mem, msgs };
}

// reopenMsgs opens io as a message pager.
function reopenMsgs(io: MemIO): Msgs {
  const [pager, pst] = Pager.open(io);
  if (pst !== Status.Success || pager === undefined) throw new Error("pager");
  const [msgs, st] = Msgs.open(pager);
  if (st !== Status.Success || msgs === undefined) throw new Error("open");
  return msgs;
}

// openOne creates pager and runs create.
function openOne<T>(
  create: (pager: Pager) => ValStat<T>,
): T {
  const [pager, pst] = Pager.open(new MemIO());
  if (pst !== Status.Success || pager === undefined) throw new Error("pager");
  const [db, st] = create(pager);
  if (st !== Status.Success || db === undefined) throw new Error("create");
  return db;
}

Deno.test("messages are stored and loaded by hash", () => {
  const { msgs } = openMsgs();
  const key = hash(1);
  assertEquals(msgs.put(key, msg(1, 2)), Status.Success);
  const [got, st] = msgs.get(key);
  if (st !== Status.Success || got === undefined) throw new Error("get");
  assertEquals(got.ctr, 2);
  assertEquals(got.typ, "note");
  assertEquals(got.body, Uint8Array.of(1, 2));
  assertEquals(got.rlm, "home");
  assertEquals(got.apld, apldPending);
  const [has, hst] = msgs.has(key);
  assertEquals(hst, Status.Success);
  assertEquals(has, true);
  const [miss, mst] = msgs.get(hash(9));
  assertEquals(mst, Status.Success);
  assertEquals(miss, undefined);
  assertEquals(
    msgs.put(Uint8Array.of(1), msg(1, 1)),
    Status.InvalidParam,
  );
  assertEquals(msgs.put(key, msg(1, 9)), Status.Success);
  const [again, ast] = msgs.get(key);
  if (ast !== Status.Success || again === undefined) throw new Error("again");
  assertEquals(again.ctr, 2);
  const [n, nst] = msgs.count();
  assertEquals(nst, Status.Success);
  assertEquals(n, 1);
});

Deno.test("last returns the greatest ctr, then the greatest off", () => {
  const { msgs } = openMsgs();
  assertEquals(msgs.put(hash(1), msg(4, 1, 5)), Status.Success);
  assertEquals(msgs.put(hash(2), msg(4, 3, 1)), Status.Success);
  assertEquals(msgs.put(hash(3), msg(4, 3, 9)), Status.Success);
  assertEquals(msgs.put(hash(4), msg(5, 100)), Status.Success);
  const [hit, st] = msgs.last(eid(4));
  if (st !== Status.Success || hit === undefined) throw new Error("last");
  assertEquals(hit.hash, hash(3));
  assertEquals(hit.row.off, 9);
  const [none, nst] = msgs.last(eid(8));
  assertEquals(nst, Status.Success);
  assertEquals(none, undefined);
});

Deno.test("apld filters list and count, and mark moves the row", () => {
  const { msgs } = openMsgs();
  assertEquals(msgs.put(hash(1), msg(1, 1)), Status.Success);
  assertEquals(msgs.put(hash(2), msg(2, 1)), Status.Success);
  const [n, cst] = msgs.count(apldPending);
  assertEquals(cst, Status.Success);
  assertEquals(n, 2);
  assertEquals(msgs.mark([hash(1)], apldApplied), Status.Success);
  assertEquals(
    msgs.mark([hash(2)], apldError, Status.InvalidMessage),
    Status.Success,
  );
  const [pending, pst] = msgs.count(apldPending);
  assertEquals(pst, Status.Success);
  assertEquals(pending, 0);
  const [bad, bst] = msgs.list({ apld: apldError, body: false });
  if (bst !== Status.Success || bad === undefined) throw new Error("list");
  assertEquals(bad.length, 1);
  assertEquals(bad[0]?.row.err, Status.InvalidMessage);
  assertEquals(bad[0]?.row.body, undefined);
  const [keys, kst] = msgs.keys();
  if (kst !== Status.Success || keys === undefined) throw new Error("keys");
  assertEquals(keys.length, 2);
  assertEquals(msgs.del([hash(2)]), Status.Success);
  const [left, lst] = msgs.count();
  assertEquals(lst, Status.Success);
  assertEquals(left, 1);
  const [gone, gst] = msgs.last(eid(2));
  assertEquals(gst, Status.Success);
  assertEquals(gone, undefined);
});

Deno.test("a body larger than a leaf round-trips", () => {
  const { msgs } = openMsgs();
  const body = new Uint8Array(5000);
  body[0] = 9;
  body[4999] = 8;
  const row = msg(1, 1);
  row.body = body;
  assertEquals(msgs.put(hash(1), row), Status.Success);
  const [got, st] = msgs.get(hash(1));
  if (st !== Status.Success || got === undefined) throw new Error("get");
  assertEquals(got.body?.byteLength, 5000);
  assertEquals(got.body?.[0], 9);
  assertEquals(got.body?.[4999], 8);
});

Deno.test("a flush reopens the message pager", () => {
  const { io, msgs } = openMsgs();
  assertEquals(msgs.put(hash(7), msg(7, 4)), Status.Success);
  assertEquals(msgs.flush(), Status.Success);
  assertEquals(msgs.gen(), 1);
  msgs.close();
  const again = reopenMsgs(io);
  const [got, st] = again.get(hash(7));
  if (st !== Status.Success || got === undefined) throw new Error("reopen");
  assertEquals(got.ctr, 4);
  assertEquals(again.put(hash(8), msg(8, 1)), Status.Success);
  const [kept, kst] = again.get(hash(7));
  if (kst !== Status.Success || kept === undefined) throw new Error("kept");
  assertEquals(kept.ctr, 4);
  const [next, nst] = again.get(hash(8));
  if (nst !== Status.Success || next === undefined) throw new Error("next");
  assertEquals(next.ctr, 1);
  again.close();
});

Deno.test("hosts, cursors, and queues are separate pagers", () => {
  const hosts = openOne(Hosts.create);
  const seqs = openOne(Seqs.create);
  const ups = openOne(Ups.create);
  const dns = openOne(Dns.create);
  const host: HostRow = {
    label: "h",
    handle: "https://host.example/a",
    idx: 1,
    clockOffset: -40,
    sub: {
      term: 5,
      elapsed: 1,
      stat: { quota: 10, usage: 2 },
      dyn: { quota: 0 },
    },
  };
  assertEquals(hosts.put(host), Status.Success);
  assertEquals(seqs.put("h", "", 0, 3), Status.Success);
  assertEquals(seqs.put("h", "home", 1, 8), Status.Success);
  const [has, hst] = seqs.has("h");
  assertEquals(hst, Status.Success);
  assertEquals(has, true);
  const [seq, sst] = seqs.get("h", "home", 1);
  assertEquals(sst, Status.Success);
  assertEquals(seq, 8);
  assertEquals(ups.enq("h", [hash(1), hash(2)]), Status.Success);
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
  assertEquals(dns.put(dn), Status.Success);
  assertEquals(
    dns.put({ ...dn, seq: 9, label: "home", index: 1 }),
    Status.Success,
  );
  const [got, gst] = hosts.get("h");
  if (gst !== Status.Success || got === undefined) throw new Error("host");
  assertEquals(got.clockOffset, -40);
  assertEquals(got.sub?.stat.usage, 2);
  assertEquals(got.sub?.dyn.quota, 0);
  const [queued, ust] = ups.list("h");
  if (ust !== Status.Success || queued === undefined) throw new Error("up");
  assertEquals(queued.length, 2);
  assertEquals(ups.deq("h", [hash(1)]), Status.Success);
  const [n, cst] = ups.count();
  assertEquals(cst, Status.Success);
  assertEquals(n, 1);
  const [rows, dst] = dns.list();
  if (dst !== Status.Success || rows === undefined) throw new Error("dn");
  assertEquals(rows.length, 2);
  const named = rows.find((row) => row.seq === 9);
  assertEquals(named?.label, "home");
  assertEquals(named?.index, 1);
  const plain = rows.find((row) => row.seq === 4);
  assertEquals(plain?.label, undefined);
  assertEquals(dns.del("h", [4]), Status.Success);
  assertEquals(hosts.del("h"), Status.Success);
  const [kept, kst] = seqs.has("h");
  assertEquals(kst, Status.Success);
  assertEquals(kept, true);
  assertEquals(seqs.drop("h"), Status.Success);
  assertEquals(ups.drop("h"), Status.Success);
  assertEquals(dns.drop("h"), Status.Success);
  const [left, lst] = dns.list();
  if (lst !== Status.Success || left === undefined) throw new Error("left");
  assertEquals(left.length, 0);
  const [still, qst] = seqs.has("h");
  assertEquals(qst, Status.Success);
  assertEquals(still, false);
  const [noUp, nst] = ups.count();
  assertEquals(nst, Status.Success);
  assertEquals(noUp, 0);
  hosts.close();
  seqs.close();
  ups.close();
  dns.close();
});

Deno.test("wiping messages leaves realms and the ent file", () => {
  const ents = new MemIO();
  const [pager, pst] = Pager.open(ents);
  if (pst !== Status.Success || pager === undefined) throw new Error("pager");
  const [tree, tst] = TreeDB.create(pager);
  if (tst !== Status.Success || tree === undefined) throw new Error("tree");
  assertEquals(tree.flush(), Status.Success);
  const before = ents.buf.slice();

  const realms = openOne(Realms.create);
  const { msgs } = openMsgs();
  assertEquals(
    realms.put({ label: "home", index: 2, prior: [0, 1] }),
    Status.Success,
  );
  assertEquals(msgs.put(hash(1), msg(1, 1)), Status.Success);
  assertEquals(msgs.wipe(), Status.Success);
  const [realm, rst] = realms.get("home");
  if (rst !== Status.Success || realm === undefined) throw new Error("realm");
  assertEquals(realm.prior, [0, 1]);
  const [n, nst] = msgs.count();
  assertEquals(nst, Status.Success);
  assertEquals(n, 0);
  assertEquals(msgs.flush(), Status.Success);
  assertEquals(ents.buf, before);
  tree.close();
  msgs.close();
  realms.close();
});

Deno.test("an unflushed message pager does not open", () => {
  const [pager, pst] = Pager.open(new MemIO());
  if (pst !== Status.Success || pager === undefined) throw new Error("pager");
  const [, st] = Msgs.open(pager);
  assertEquals(st, Status.InvalidMessage);
  pager.close();
});

Deno.test("a long label is rejected", () => {
  const hosts = openOne(Hosts.create);
  const label = "x".repeat(256);
  assertEquals(
    hosts.put({ label, handle: "https://h" }),
    Status.VarLimitExceeded,
  );
  hosts.close();
});

Deno.test("accounts round-trip through their own pager", () => {
  const io = new MemIO();
  const [pager, pst] = Pager.open(io);
  if (pst !== Status.Success || pager === undefined) throw new Error("pager");
  const [accts, ast] = Accounts.create(pager);
  if (ast !== Status.Success || accts === undefined) throw new Error("accts");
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
  assertEquals(accts.put(row), Status.Success);
  assertEquals(accts.flush(), Status.Success);
  assertEquals(accts.gen(), 1);
  accts.close();
  const [pager2, p2] = Pager.open(io);
  if (p2 !== Status.Success || pager2 === undefined) throw new Error("pager");
  const [again, gst] = Accounts.open(pager2);
  if (gst !== Status.Success || again === undefined) throw new Error("open");
  const [got, st] = again.get("");
  if (st !== Status.Success || got === undefined) throw new Error("get");
  assertEquals(got.acct, "abcd");
  assertEquals(got.ents, "ents-abcd");
  assertEquals(got.nonce, row.nonce);
  assertEquals(got.fingerprint, row.fingerprint);
  assertEquals(got.ring?.entries.length, 1);
  assertEquals(got.ring?.entries[0]?.nick, "phone");
  assertEquals(got.ring?.entries[0]?.sealed, row.ring?.entries[0]?.sealed);
  assertEquals(got.ring?.entries[0]?.aaguid, row.ring?.entries[0]?.aaguid);
  const [list, lst] = again.list();
  if (lst !== Status.Success || list === undefined) throw new Error("list");
  assertEquals(list.length, 1);
  assertEquals(again.del("missing"), Status.Success);
  assertEquals(again.wipe(), Status.Success);
  const [empty, est] = again.list();
  if (est !== Status.Success || empty === undefined) throw new Error("empty");
  assertEquals(empty.length, 0);
  again.close();
});
