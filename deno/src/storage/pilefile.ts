// Filesystem pile storage. One column's pages share a single file.

import { readU32 } from "../../../shared/blockpile/bytes.ts";
import {
  colChunkRef,
  ColIndex,
  colPackMagic,
  colPackTail,
  ColPut,
  ColSpot,
  planColPack,
  readColIndex,
  readColPack,
} from "../../../shared/blockpile/storage/colpack.ts";
import { Status } from "../../../shared/consts.ts";
import {
  IPileStorage,
  type PileFile,
} from "../../../shared/blockpile/storage/block.ts";
import { err, ok, type StatusNOK, ValStat } from "../../../shared/valstat.ts";

// pathOk reports whether path is one pile filename.
function pathOk(path: string): boolean {
  if (path.length < 1 || path.length > 64) return false;
  if (path === "." || path === ".." || path === "cols") return false;
  for (let c = 0; c < path.length; c++) {
    const n = path.charCodeAt(c);
    if (n === 0 || n === 47 || n === 92) return false;
  }
  return true;
}

// readExact reads len bytes at off. A short read is StorageError.
async function readExact(
  fh: Deno.FsFile,
  off: number,
  len: number,
): Promise<ValStat<Uint8Array>> {
  try {
    await fh.seek(off, Deno.SeekMode.Start);
    const buf = new Uint8Array(len);
    let got = 0;
    while (got < len) {
      const n = await fh.read(buf.subarray(got));
      if (n === null || n <= 0) return err(Status.StorageError);
      got += n;
    }
    return ok(buf);
  } catch {
    return err(Status.StorageError);
  }
}

// writeExact writes bytes at off. A short write is StorageError.
async function writeExact(
  fh: Deno.FsFile,
  off: number,
  bytes: Uint8Array,
): Promise<Status> {
  try {
    await fh.seek(off, Deno.SeekMode.Start);
    let put = 0;
    while (put < bytes.byteLength) {
      const n = await fh.write(bytes.subarray(put));
      if (n <= 0) return Status.StorageError;
      put += n;
    }
    return Status.Success;
  } catch {
    return Status.StorageError;
  }
}

// syncFile pushes fh to disk.
async function syncFile(fh: Deno.FsFile): Promise<Status> {
  try {
    await fh.sync();
    return Status.Success;
  } catch {
    return Status.StorageError;
  }
}

// syncDir pushes directory entries at path to disk.
async function syncDir(path: string): Promise<Status> {
  try {
    const fh = await Deno.open(path, { read: true });
    try {
      await fh.sync();
    } finally {
      fh.close();
    }
    return Status.Success;
  } catch {
    return Status.StorageError;
  }
}

// readIdx reads the page index. An empty file has no pages.
async function readIdx(fh: Deno.FsFile): Promise<ValStat<ColIndex>> {
  let size = 0;
  try {
    size = (await fh.stat()).size;
  } catch {
    return err(Status.StorageError);
  }
  if (size === 0) return ok({ offs: [], lens: [] });
  if (size < 8) return err(Status.InvalidMessage);
  const [tail, tst] = await readExact(fh, size - 8, 8);
  if (tst !== Status.Success) return err(tst);
  if (tail === undefined) return err(Status.StorageError);
  if (readU32(tail, 4) !== colPackMagic) return err(Status.InvalidMessage);
  const count = readU32(tail, 0);
  const indexLen = count * 8;
  if (size < 8 + indexLen) return err(Status.InvalidMessage);
  const pageEnd = size - 8 - indexLen;
  if (indexLen === 0) return readColIndex(new Uint8Array(0), pageEnd);
  const [index, ist] = await readExact(fh, pageEnd, indexLen);
  if (ist !== Status.Success) return err(ist);
  if (index === undefined) return err(Status.StorageError);
  return readColIndex(index, pageEnd);
}

// pageAt returns a view of page i. Past the index is NotFound.
function pageAt(
  file: Uint8Array,
  idx: ColIndex,
  i: number,
): ValStat<Uint8Array> {
  if (i < 0 || i >= idx.lens.length) return err(Status.NotFound);
  const off = idx.offs[i];
  const len = idx.lens[i];
  if (off === undefined || len === undefined) return err(Status.InvalidMessage);
  return ok(file.subarray(off, off + len));
}

// FilePileStorage stores each pile path as a file in one directory.
// Column chunks share cols/<name>. The page index is at the end of that file.
export class FilePileStorage implements IPileStorage {
  #chain: Promise<void> = Promise.resolve();
  #cols = false;

  constructor(private dir: string) {}

  // write stores bytes at path. A filesystem failure is StorageError.
  write(path: string, bytes: Uint8Array): Promise<ValStat<void>> {
    return this.writeMany([[path, bytes]]);
  }

  // read returns bytes the caller may keep. A missing file is NotFound.
  read(path: string): Promise<ValStat<Uint8Array>> {
    return this.#run(async () => {
      const got = await this.#readMany([path]);
      const slot = got[0];
      if (slot === undefined) return err(Status.DatabaseError);
      return slot;
    });
  }

  // writeMany stores every file, then syncs the directory. An empty list is Success.
  writeMany(files: readonly PileFile[]): Promise<ValStat<void>> {
    if (files.length === 0) return Promise.resolve(ok(undefined));
    const copies: PileFile[] = [];
    for (const [path, bytes] of files) copies.push([path, bytes.slice()]);
    return this.#run(() => this.#writeMany(copies));
  }

  // readMany reads every path. Each slot is that path.
  readMany(paths: readonly string[]): Promise<ValStat<Uint8Array>[]> {
    if (paths.length === 0) return Promise.resolve([]);
    return this.#run(() => this.#readMany(paths));
  }

  // run runs job after earlier jobs. A failure does not stall the queue.
  #run<T>(job: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(job, job);
    this.#chain = run.then(() => undefined, () => undefined);
    return run;
  }

  // colsReady creates the column directory once.
  async #colsReady(): Promise<ValStat<void>> {
    if (this.#cols) return ok(undefined);
    try {
      await Deno.mkdir(`${this.dir}/cols`, { recursive: true });
    } catch {
      return err(Status.StorageError);
    }
    this.#cols = true;
    return ok(undefined);
  }

  // writeMany copies files into the directory. Column pages share one file.
  async #writeMany(files: readonly PileFile[]): Promise<ValStat<void>> {
    const cols = new Map<string, ColPut[]>();
    const plain: PileFile[] = [];
    for (const [path, bytes] of files) {
      if (!pathOk(path)) return err(Status.InvalidParam);
      const ref = colChunkRef(path);
      if (ref === undefined) {
        plain.push([path, bytes]);
        continue;
      }
      let list = cols.get(ref.name);
      if (list === undefined) {
        list = [];
        cols.set(ref.name, list);
      }
      list.push({ i: ref.i, bytes });
    }

    // Column pages first, then one file per other path.
    for (const [name, puts] of cols) {
      const [, st] = await this.#writeCol(name, puts);
      if (st !== Status.Success) return err(st);
    }
    for (const [path, bytes] of plain) {
      const st = await this.#writePlain(path, bytes);
      if (st !== Status.Success) return err(st);
    }
    const dst = await syncDir(this.dir);
    if (dst !== Status.Success) return err(dst);
    if (cols.size === 0) return ok(undefined);
    const cst = await syncDir(`${this.dir}/cols`);
    if (cst !== Status.Success) return err(cst);
    return ok(undefined);
  }

  // writePlain replaces one non-column file.
  async #writePlain(path: string, bytes: Uint8Array): Promise<Status> {
    let fh: Deno.FsFile;
    try {
      fh = await Deno.open(`${this.dir}/${path}`, {
        write: true,
        create: true,
        truncate: true,
      });
    } catch {
      return Status.StorageError;
    }
    try {
      const st = await writeExact(fh, 0, bytes);
      if (st !== Status.Success) return st;
      return await syncFile(fh);
    } finally {
      fh.close();
    }
  }

  // writeCol stores puts in the packed file for name.
  async #writeCol(name: string, puts: ColPut[]): Promise<ValStat<void>> {
    const [, ready] = await this.#colsReady();
    if (ready !== Status.Success) return err(ready);
    const path = `${this.dir}/cols/${name}`;
    let fh: Deno.FsFile;
    try {
      fh = await Deno.open(path, { read: true, write: true, create: true });
    } catch {
      return err(Status.StorageError);
    }
    try {
      const [idx, ist] = await readIdx(fh);
      if (ist !== Status.Success) return err(ist);
      if (idx === undefined) return err(Status.InvalidMessage);
      const [plan, pst] = planColPack(idx, puts);
      if (pst !== Status.Success) return err(pst);
      if (plan === undefined) return err(Status.DatabaseError);
      if (plan.kind === "inplace") return await this.#putSpots(fh, plan.puts);
      if (plan.kind === "tail") return await this.#putTail(fh, plan);
      const [, rst] = await this.#rebuild(path, fh, idx, puts);
      return rst === Status.Success ? ok(undefined) : err(rst);
    } finally {
      fh.close();
    }
  }

  // putSpots overwrites pages whose length did not change.
  async #putSpots(
    fh: Deno.FsFile,
    puts: readonly ColSpot[],
  ): Promise<ValStat<void>> {
    for (const put of puts) {
      const st = await writeExact(fh, put.off, put.bytes);
      if (st !== Status.Success) return err(st);
    }
    const sst = await syncFile(fh);
    if (sst !== Status.Success) return err(sst);
    return ok(undefined);
  }

  // putTail writes the changed tail and the new index after it.
  async #putTail(
    fh: Deno.FsFile,
    plan: {
      puts: ColSpot[];
      indexAt: number;
      tail: Uint8Array;
      end: number;
    },
  ): Promise<ValStat<void>> {
    let size = 0;
    try {
      size = (await fh.stat()).size;
    } catch {
      return err(Status.StorageError);
    }

    // A new file is one write. The index follows the packed pages.
    if (size === 0) {
      const buf = new Uint8Array(plan.end);
      for (const put of plan.puts) buf.set(put.bytes, put.off);
      buf.set(plan.tail, plan.indexAt);
      const st = await writeExact(fh, 0, buf);
      if (st !== Status.Success) return err(st);
    } else {
      for (const put of plan.puts) {
        const st = await writeExact(fh, put.off, put.bytes);
        if (st !== Status.Success) return err(st);
      }
      const tst = await writeExact(fh, plan.indexAt, plan.tail);
      if (tst !== Status.Success) return err(tst);
      try {
        await fh.truncate(plan.end);
      } catch {
        return err(Status.StorageError);
      }
    }
    const sst = await syncFile(fh);
    if (sst !== Status.Success) return err(sst);
    return ok(undefined);
  }

  // rebuild writes a temp file and renames it over path.
  // An earlier page changed length, so later offsets move.
  async #rebuild(
    path: string,
    fh: Deno.FsFile,
    idx: ColIndex,
    puts: readonly ColPut[],
  ): Promise<ValStat<void>> {
    const byI = new Map<number, Uint8Array>();
    let maxI = idx.lens.length - 1;
    for (const put of puts) {
      byI.set(put.i, put.bytes);
      if (put.i > maxI) maxI = put.i;
    }
    const pages: Uint8Array[] = [];
    for (let i = 0; i <= maxI; i++) {
      const next = byI.get(i);
      if (next !== undefined) {
        pages.push(next);
        continue;
      }
      if (i >= idx.lens.length) {
        pages.push(new Uint8Array(0));
        continue;
      }
      const off = idx.offs[i];
      const len = idx.lens[i];
      if (off === undefined || len === undefined) {
        return err(Status.InvalidMessage);
      }
      if (len === 0) {
        pages.push(new Uint8Array(0));
        continue;
      }
      const [got, st] = await readExact(fh, off, len);
      if (st !== Status.Success) return err(st);
      if (got === undefined) return err(Status.StorageError);
      pages.push(got);
    }

    // Pack pages from offset 0 and put the index after them.
    const offs: number[] = [];
    const lens: number[] = [];
    let at = 0;
    for (const page of pages) {
      if (at > 0xffffffff - page.byteLength) {
        return err(Status.VarLimitExceeded);
      }
      offs.push(at);
      lens.push(page.byteLength);
      at += page.byteLength;
    }
    const tail = colPackTail(offs, lens);
    if (at > 0xffffffff - tail.byteLength) return err(Status.VarLimitExceeded);
    const buf = new Uint8Array(at + tail.byteLength);
    at = 0;
    for (const page of pages) {
      buf.set(page, at);
      at += page.byteLength;
    }
    buf.set(tail, at);

    const tmp = `${path}.tmp`;
    let out: Deno.FsFile;
    try {
      out = await Deno.open(tmp, {
        write: true,
        create: true,
        truncate: true,
      });
    } catch {
      return err(Status.StorageError);
    }
    let st = Status.Success;
    try {
      st = await writeExact(out, 0, buf);
      if (st === Status.Success) st = await syncFile(out);
    } finally {
      out.close();
    }
    if (st !== Status.Success) {
      try {
        await Deno.remove(tmp);
      } catch {
        // The temp file is already gone.
      }
      return err(st);
    }
    try {
      await Deno.rename(tmp, path);
    } catch {
      try {
        await Deno.remove(tmp);
      } catch {
        // The temp file is already gone.
      }
      return err(Status.StorageError);
    }
    return ok(undefined);
  }

  // readMany reads plain files and packed column pages.
  async #readMany(paths: readonly string[]): Promise<ValStat<Uint8Array>[]> {
    const out: ValStat<Uint8Array>[] = [];
    const cols = new Map<string, { i: number; at: number }[]>();
    const plain: { path: string; at: number }[] = [];
    for (let at = 0; at < paths.length; at++) {
      const path = paths[at];
      if (path === undefined || !pathOk(path)) {
        out[at] = err(Status.InvalidParam);
        continue;
      }
      const ref = colChunkRef(path);
      if (ref === undefined) {
        plain.push({ path, at });
        continue;
      }
      let list = cols.get(ref.name);
      if (list === undefined) {
        list = [];
        cols.set(ref.name, list);
      }
      list.push({ i: ref.i, at });
    }

    // One read of a column file serves every page asked from it.
    for (const [name, want] of cols) {
      const [, st] = await this.#readCol(name, want, out);
      if (st !== Status.Success) {
        for (const item of want) {
          if (out[item.at] === undefined) out[item.at] = err(st);
        }
      }
    }
    for (const item of plain) {
      out[item.at] = await this.#readPlain(item.path);
    }
    for (let at = 0; at < paths.length; at++) {
      if (out[at] === undefined) out[at] = err(Status.DatabaseError);
    }
    return out;
  }

  // readPlain returns one non-column file. A missing path is NotFound.
  async #readPlain(path: string): Promise<ValStat<Uint8Array>> {
    try {
      return ok(await Deno.readFile(`${this.dir}/${path}`));
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) return err(Status.NotFound);
      return err(Status.StorageError);
    }
  }

  // readCol fills want from the packed file. One page seeks. Several read the file.
  async #readCol(
    name: string,
    want: readonly { i: number; at: number }[],
    out: ValStat<Uint8Array>[],
  ): Promise<ValStat<void>> {
    const path = `${this.dir}/cols/${name}`;
    const only = want.length === 1 ? want[0] : undefined;
    if (only !== undefined) {
      out[only.at] = await this.#readColOne(path, only.i);
      return ok(undefined);
    }
    let file: Uint8Array;
    try {
      file = await Deno.readFile(path);
    } catch (e) {
      const st: StatusNOK = e instanceof Deno.errors.NotFound
        ? Status.NotFound
        : Status.StorageError;
      for (const item of want) out[item.at] = err(st);
      return ok(undefined);
    }
    const [idx, st] = readColPack(file);
    if (st !== Status.Success) {
      for (const item of want) out[item.at] = err(st);
      return ok(undefined);
    }
    if (idx === undefined) return err(Status.InvalidMessage);
    for (const item of want) out[item.at] = pageAt(file, idx, item.i);
    return ok(undefined);
  }

  // readColOne reads page i. Past the index is NotFound.
  async #readColOne(path: string, i: number): Promise<ValStat<Uint8Array>> {
    let fh: Deno.FsFile;
    try {
      fh = await Deno.open(path, { read: true });
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) return err(Status.NotFound);
      return err(Status.StorageError);
    }
    try {
      const [idx, st] = await readIdx(fh);
      if (st !== Status.Success) return err(st);
      if (idx === undefined) return err(Status.InvalidMessage);
      if (i >= idx.lens.length) return err(Status.NotFound);
      const off = idx.offs[i];
      const len = idx.lens[i];
      if (off === undefined || len === undefined) {
        return err(Status.InvalidMessage);
      }
      if (len === 0) return ok(new Uint8Array(0));
      return await readExact(fh, off, len);
    } finally {
      fh.close();
    }
  }
}

// openFilePile creates dir and returns a filesystem pile store.
export async function openFilePile(
  dir: string,
): Promise<ValStat<FilePileStorage>> {
  if (dir.length === 0) return err(Status.InvalidParam);
  try {
    await Deno.mkdir(dir, { recursive: true });
  } catch {
    return err(Status.StorageError);
  }
  return ok(new FilePileStorage(dir));
}
