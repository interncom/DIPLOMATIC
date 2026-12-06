// Benchmarks archive put and get for 512-byte and 1KiB messages, and for 5MiB and 10MiB bodies.

import { type PageIO } from "../../shared/blockpile/btree/pager.ts";
import { PageSeal } from "../../shared/blockpile/btree/pageseal.ts";
import { Msgs } from "../../shared/blockpile/dbs/msgs.ts";
import { apldPending, type MsgRow } from "../../shared/blockpile/dbs/msgrow.ts";
import { hashBytes, Status } from "../../shared/consts.ts";
import { err, ok, ValStat } from "../../shared/valstat.ts";

const KiB = 1024;
const MiB = 1024 * 1024;

class MemIO implements PageIO {
  buf = new Uint8Array(0);

  async read(off: number, len: number): Promise<ValStat<Uint8Array>> {
    if (this.buf.byteLength === 0 && off === 0) return err(Status.NotFound);
    if (off < 0 || len < 0 || off + len > this.buf.byteLength) {
      return err(Status.StorageError);
    }
    return ok(this.buf.slice(off, off + len));
  }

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

  sync(): Status {
    return Status.Success;
  }

  close(): void {}
}

// hash is a 32-byte head hash whose first bytes are n.
function hash(n: number): Uint8Array {
  const out = new Uint8Array(hashBytes);
  out[0] = n & 0xff;
  out[1] = (n >>> 8) & 0xff;
  out[2] = (n >>> 16) & 0xff;
  out[3] = (n >>> 24) & 0xff;
  return out;
}

// body fills n bytes. The ends are marked so a short read fails a check.
function body(n: number): Uint8Array {
  const out = new Uint8Array(n);
  out[0] = 1;
  out[n - 1] = 2;
  return out;
}

// msg is one archive row.
function msg(n: number, bytes: Uint8Array): MsgRow {
  return {
    eid: Uint8Array.of(1),
    off: 0,
    ctr: n,
    typ: "blob",
    body: bytes,
    apld: apldPending,
  };
}

// fresh opens an empty protocol pager.
async function fresh(): Promise<Msgs> {
  const [msgs, st] = await Msgs.create(new MemIO(), new PageSeal());
  if (st !== Status.Success) throw new Error("msgs");
  return msgs;
}

// sized builds one body of n bytes.
function sized(n: number): { bytes: Uint8Array; row: MsgRow } {
  const bytes = body(n);
  return { bytes, row: msg(1, bytes) };
}

const half = sized(512);
const small = sized(KiB);
const mid = sized(5 * MiB);
const big = sized(10 * MiB);

const live: Array<[string, Uint8Array]> = [
  ["512B", half.bytes],
  ["1KiB", small.bytes],
];
for (const [label, bytes] of live) {
  const msgs = await fresh();
  let i = 0;
  Deno.bench(`put ${label} into a live archive`, {
    group: "archive",
    n: 32,
    warmup: 4,
  }, async () => {
    i += 1;
    const st = await msgs.put(hash(i), msg(i, bytes));
    if (st !== Status.Success) throw new Error("put");
  });
}

const puts: Array<[string, MsgRow]> = [
  ["5MiB", mid.row],
  ["10MiB", big.row],
];
for (const [label, row] of puts) {
  Deno.bench(
    `put ${label}`,
    { group: "archive", n: 2, warmup: 1 },
    async () => {
      const opened = await fresh();
      const st = await opened.put(hash(1), row);
      if (st !== Status.Success) throw new Error("put");
    },
  );
}

const gets: Array<[string, MsgRow, number]> = [
  ["512B", half.row, 32],
  ["1KiB", small.row, 32],
  ["5MiB", mid.row, 2],
  ["10MiB", big.row, 2],
];
for (const [label, row, times] of gets) {
  const msgs = await fresh();
  if (await msgs.put(hash(1), row) !== Status.Success) throw new Error("seed");
  let n = 0;
  Deno.bench(
    `get ${label}`,
    { group: "archive", n: times, warmup: 1 },
    async () => {
      const [got, st] = await msgs.get(hash(1));
      if (st !== Status.Success || got?.body === undefined) {
        throw new Error("get");
      }
      n += got.body[0] ?? 0;
    },
  );
  if (n < 0) throw new Error("sink");
}
