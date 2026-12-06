// A message walk waits for a page when it needs it and drops that page when it moves on.

import { assertEquals } from "https://deno.land/std@0.208.0/assert/mod.ts";
import { Msgs } from "../../shared/blockpile/dbs/msgs.ts";
import { type MsgRow } from "../../shared/blockpile/dbs/msgrow.ts";
import { pageBytes, type PageIO } from "../../shared/blockpile/btree/pager.ts";
import { PageSeal } from "../../shared/blockpile/btree/pageseal.ts";
import { hashBytes, Status } from "../../shared/consts.ts";
import { err, ok, type ValStat } from "../../shared/valstat.ts";

// plain leaves pages unchanged.
const plain = new PageSeal();

// MemIO keeps the pager file in one buffer. It is only the seed image.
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

  // close drops nothing. The buffer stays for MissIO.
  close(): void {}
}

// MissIO keeps one buffer per page. A read loads a page that is not resident.
class MissIO implements PageIO {
  have = new Map<number, Uint8Array>();
  back = new Map<number, Uint8Array>();
  peak = 0;
  #known = false;

  // from copies each page of buf and loads page 0.
  static from(buf: Uint8Array): MissIO {
    const io = new MissIO();
    if (buf.byteLength % pageBytes !== 0) throw new Error("len");
    const n = buf.byteLength / pageBytes;
    for (let id = 0; id < n; id++) {
      const copy = new Uint8Array(pageBytes);
      copy.set(buf.subarray(id * pageBytes, (id + 1) * pageBytes));
      io.back.set(id, copy);
    }
    if (io.load(0) === undefined) throw new Error("page0");
    return io;
  }

  // resident is how many pages are loaded.
  resident(): number {
    return this.have.size;
  }

  // load copies id from the backing file into the loaded set.
  load(id: number): Uint8Array | undefined {
    const src = this.back.get(id);
    if (src === undefined || src.byteLength !== pageBytes) return undefined;
    const copy = new Uint8Array(pageBytes);
    copy.set(src);
    this.have.set(id, copy);
    if (id === 0) this.#known = true;
    if (this.have.size > this.peak) this.peak = this.have.size;
    return copy;
  }

  // read returns the page at off, loading it when the walk is waiting.
  async read(off: number, len: number): Promise<ValStat<Uint8Array>> {
    if (off % pageBytes !== 0 || len !== pageBytes) {
      return err(Status.StorageError);
    }
    const id = off / pageBytes;
    const hit = this.have.get(id);
    if (hit !== undefined) return ok(hit);
    if (id === 0 && !this.#known) return err(Status.NotFound);
    const page = this.load(id);
    if (page === undefined) return err(Status.NotFound);
    return ok(page);
  }

  // write keeps bytes as that page and copies them into the backing file.
  write(off: number, bytes: Uint8Array): Status {
    if (off % pageBytes !== 0 || bytes.byteLength !== pageBytes) {
      return Status.StorageError;
    }
    const id = off / pageBytes;
    this.have.set(id, bytes);
    const copy = new Uint8Array(pageBytes);
    copy.set(bytes);
    this.back.set(id, copy);
    if (id === 0) this.#known = true;
    if (this.have.size > this.peak) this.peak = this.have.size;
    return Status.Success;
  }

  // release drops a loaded page that is not page 0.
  release(id: number): void {
    if (!Number.isInteger(id) || id <= 0) return;
    this.have.delete(id);
  }

  // sync keeps the buffers. There is no disk.
  sync(): Status {
    return Status.Success;
  }

  // close drops nothing. The loaded pages stay for the next open.
  close(): void {}
}

// hash is a 32-byte head hash whose last bytes are n.
function hash(n: number): Uint8Array {
  const out = new Uint8Array(hashBytes);
  out[28] = (n >>> 24) & 0xff;
  out[29] = (n >>> 16) & 0xff;
  out[30] = (n >>> 8) & 0xff;
  out[31] = n & 0xff;
  return out;
}

// msg is one archive row. body replaces the short payload when set.
function msg(n: number, body?: Uint8Array): MsgRow {
  return {
    eid: Uint8Array.of(n & 0xff),
    off: 0,
    ctr: n,
    typ: "note",
    body: body ?? Uint8Array.of(1, 2),
    apld: 0x66,
    rlm: "home",
  };
}

// seed writes n messages into a buffer and returns a page map of that file.
async function seed(n: number, body?: Uint8Array): Promise<MissIO> {
  const mem = new MemIO();
  const [msgs, st] = await Msgs.create(mem, plain);
  if (st !== Status.Success || msgs === undefined) throw new Error("create");
  for (let i = 0; i < n; i++) {
    const pst = await msgs.put(hash(i), msg(i, body));
    if (pst !== Status.Success) throw new Error("put");
  }
  if (await msgs.flush() !== Status.Success) throw new Error("flush");
  return MissIO.from(mem.buf);
}

// open reads io as a message file.
async function open(io: MissIO): Promise<Msgs> {
  const [msgs, st] = await Msgs.open(io, plain);
  if (st !== Status.Success || msgs === undefined) throw new Error("open");
  return msgs;
}

Deno.test("a message list drops each leaf as the walk moves on", async () => {
  const io = await seed(800);
  const msgs = await open(io);
  const [rows, st] = await msgs.list({ body: false });
  assertEquals(st, Status.Success);
  assertEquals(rows?.length, 800);
  assertEquals(rows?.[0]?.row.body, undefined);
  assertEquals(rows?.[0]?.row.len, 2);
  assertEquals(io.peak <= 8, true, "peak " + io.peak);
  msgs.keep();
  assertEquals(io.resident(), 1);
});

Deno.test("a head list drops the overflow chain", async () => {
  const body = new Uint8Array(100000);
  body[0] = 7;
  const io = await seed(1, body);
  const msgs = await open(io);
  const [rows, st] = await msgs.list({ body: false });
  assertEquals(st, Status.Success);
  assertEquals(rows?.length, 1);
  assertEquals(rows?.[0]?.row.body, undefined);
  assertEquals(rows?.[0]?.row.len, 100000);
  assertEquals(io.resident() <= 8, true, "resident " + io.resident());
  msgs.keep();
  assertEquals(io.resident(), 1);
});

Deno.test("a put that waits for a page stores one row", async () => {
  const n = 32;
  const io = await seed(n);
  const msgs = await open(io);
  assertEquals(await msgs.put(hash(n), msg(n)), Status.Success);
  assertEquals(await msgs.flush(), Status.Success);
  msgs.keep();
  assertEquals(io.resident(), 1);
  const [count, cst] = await msgs.count();
  assertEquals(cst, Status.Success);
  assertEquals(count, n + 1);
  const [row, rst] = await msgs.get(hash(n));
  assertEquals(rst, Status.Success);
  assertEquals(row?.ctr, n);
  assertEquals(row?.body, Uint8Array.of(1, 2));
});
