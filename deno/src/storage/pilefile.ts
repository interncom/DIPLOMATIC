// Filesystem pile storage. Every column page shares one file.
//
// A chunk path such as crds00000000.col is one page in columns. The page
// bytes and the index that finds them are described in colpack.ts. Count
// files, blocks, eid files, tag files, and gen stay one file per path.
// The name columns is reserved so a pile path cannot overwrite that file.

import { readU32 } from "../../../shared/blockpile/bytes.ts";
import {
  colChunkRef,
  ColPack,
  colPackMagic,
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

// colFile is every column page. Its page index sits at the end.
const colFile = "columns";

// pathOk reports whether path is one pile filename.
function pathOk(path: string): boolean {
  if (path.length < 1 || path.length > 64) return false;
  if (path === "." || path === ".." || path === colFile) return false;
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

// readPack reads the column index. An empty file has no pages.
async function readPack(fh: Deno.FsFile): Promise<ValStat<ColPack>> {
  let size = 0;
  try {
    size = (await fh.stat()).size;
  } catch {
    return err(Status.StorageError);
  }
  if (size === 0) return ok({ cols: [], end: 0 });
  if (size < 8) return err(Status.InvalidMessage);
  const [tail, tst] = await readExact(fh, size - 8, 8);
  if (tst !== Status.Success) return err(tst);
  if (readU32(tail, 4) !== colPackMagic) return err(Status.InvalidMessage);
  const indexLen = readU32(tail, 0);
  if (indexLen < 4 || indexLen > size - 8) return err(Status.InvalidMessage);
  const end = size - 8 - indexLen;
  const [index, ist] = await readExact(fh, end, indexLen);
  if (ist !== Status.Success) return err(ist);
  return readColIndex(index, end);
}

// pageAt returns a view of one column page. Past the index is NotFound.
function pageAt(
  file: Uint8Array,
  pack: ColPack,
  name: string,
  i: number,
): ValStat<Uint8Array> {
  for (const col of pack.cols) {
    if (col.name !== name) continue;
    if (i < 0 || i >= col.lens.length) return err(Status.NotFound);
    const off = col.offs[i];
    const len = col.lens[i];
    if (off === undefined || len === undefined) {
      return err(Status.InvalidMessage);
    }
    return ok(file.subarray(off, off + len));
  }
  return err(Status.NotFound);
}

// FilePileStorage stores each pile path as a file in one directory.
// Column chunks share one file. The page index is at the end of that file.
export class FilePileStorage implements IPileStorage {
  #chain: Promise<void> = Promise.resolve();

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

  // writeMany copies files into the directory. Column pages share one file.
  async #writeMany(files: readonly PileFile[]): Promise<ValStat<void>> {
    const puts: ColPut[] = [];
    const plain: PileFile[] = [];
    for (const [path, bytes] of files) {
      if (!pathOk(path)) return err(Status.InvalidParam);
      const ref = colChunkRef(path);
      if (ref === undefined) {
        plain.push([path, bytes]);
        continue;
      }
      puts.push({ name: ref.name, i: ref.i, bytes });
    }

    // Column pages first, then one file per other path.
    if (puts.length > 0) {
      const [, st] = await this.#writeCols(puts);
      if (st !== Status.Success) return err(st);
    }
    for (const [path, bytes] of plain) {
      const st = await this.#writePlain(path, bytes);
      if (st !== Status.Success) return err(st);
    }
    const dst = await syncDir(this.dir);
    if (dst !== Status.Success) return err(dst);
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

  // writeCols stores every column page in one file.
  async #writeCols(puts: ColPut[]): Promise<ValStat<void>> {
    const path = `${this.dir}/${colFile}`;
    let fh: Deno.FsFile;
    try {
      fh = await Deno.open(path, { read: true, write: true, create: true });
    } catch {
      return err(Status.StorageError);
    }
    try {
      const [pack, ist] = await readPack(fh);
      if (ist !== Status.Success) return err(ist);
      const [plan, pst] = planColPack(pack, puts);
      if (pst !== Status.Success) return err(pst);
      if (plan.kind === "inplace") return await this.#putSpots(fh, plan.puts);
      return await this.#putTail(fh, plan);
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

  // putTail writes the changed pages and the new index after them.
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
      // A grown page is written at the old index. The new index follows it.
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

  // readMany reads plain files and packed column pages.
  async #readMany(paths: readonly string[]): Promise<ValStat<Uint8Array>[]> {
    const out: ValStat<Uint8Array>[] = [];
    const want: { name: string; i: number; at: number }[] = [];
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
      want.push({ name: ref.name, i: ref.i, at });
    }

    // One read of the column file serves every page asked from it.
    if (want.length > 0) {
      const [, st] = await this.#readCols(want, out);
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

  // readCols fills want from the column file. One page seeks. Several read it.
  async #readCols(
    want: readonly { name: string; i: number; at: number }[],
    out: ValStat<Uint8Array>[],
  ): Promise<ValStat<void>> {
    const path = `${this.dir}/${colFile}`;
    const only = want.length === 1 ? want[0] : undefined;
    if (only !== undefined) {
      out[only.at] = await this.#readColOne(path, only.name, only.i);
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
    const [pack, st] = readColPack(file);
    if (st !== Status.Success) {
      for (const item of want) out[item.at] = err(st);
      return ok(undefined);
    }
    for (const item of want) {
      out[item.at] = pageAt(file, pack, item.name, item.i);
    }
    return ok(undefined);
  }

  // readColOne reads one page. Past the index is NotFound.
  async #readColOne(
    path: string,
    name: string,
    i: number,
  ): Promise<ValStat<Uint8Array>> {
    let fh: Deno.FsFile;
    try {
      fh = await Deno.open(path, { read: true });
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) return err(Status.NotFound);
      return err(Status.StorageError);
    }
    try {
      const [pack, st] = await readPack(fh);
      if (st !== Status.Success) return err(st);
      let offs: number[] | undefined;
      let lens: number[] | undefined;
      for (const col of pack.cols) {
        if (col.name !== name) continue;
        offs = col.offs;
        lens = col.lens;
        break;
      }
      if (offs === undefined || lens === undefined || i >= lens.length) {
        return err(Status.NotFound);
      }
      const off = offs[i];
      const len = lens[i];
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
