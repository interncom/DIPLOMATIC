// Filesystem pile storage. Column pages, body blocks, and tag chunks share files.
//
// A chunk path such as crds00000000.col is one page in columns. A count
// path such as upds.cnt is the slot count in that column's index record.
// The save counter gen is the u32 in that file's trailer. The block map
// blockmap-bodies.map and the eid order file eidorder.ord are spans in
// that same file. The page bytes and the index are described in colpack.ts.
// A path such as block00000000.blk is one span in blocks, and a path such
// as tags00000000.tag is one span in tags. That directory is described in
// blkpack.ts. Eid chunks and leaf groups stay one file per path. The names
// columns, blocks, and tags are reserved. The directory is synced when
// this batch creates a file.

import { putU32, readU32 } from "../../../shared/blockpile/bytes.ts";
import {
  blkBytes,
  BlkPack,
  blkPackMagic,
  blkPackTailBytes,
  BlkPut,
  planBlkPack,
  readBlkIndex,
} from "../../../shared/blockpile/storage/blkpack.ts";
import {
  colChunkRef,
  ColCount,
  colCountRef,
  ColMap,
  ColPack,
  colPackMagic,
  colPackMapMax,
  colPackOrderMax,
  colPackTailBytes,
  ColPut,
  ColSpot,
  planColPack,
  readColIndex,
} from "../../../shared/blockpile/storage/colpack.ts";
import { Status } from "../../../shared/consts.ts";
import {
  blockIndex,
  IPileStorage,
  type PileFile,
} from "../../../shared/blockpile/storage/block.ts";
import { tagChunkIndex } from "../../../shared/blockpile/storage/tagmap.ts";
import { err, ok, type StatusNOK, ValStat } from "../../../shared/valstat.ts";

// colFile is every column page. Its page index sits at the end.
const colFile = "columns";

// genFile is the save counter. Its four bytes live in the column trailer.
const genFile = "gen";

// mapFile is the bodies block map. Its bytes live in the column payload.
const mapFile = "blockmap-bodies.map";

// orderFile is the stitch plan and leaf directory. Its bytes live in columns.
const orderFile = "eidorder.ord";

// blockFile is every body block. Its directory sits at the end.
const blockFile = "blocks";

// tagFile is every tag chunk. Its directory sits at the end.
const tagFile = "tags";

// pathOk reports whether path is one pile filename.
function pathOk(path: string): boolean {
  if (path.length < 1 || path.length > 64) return false;
  if (
    path === "." || path === ".." || path === colFile || path === blockFile ||
    path === tagFile
  ) return false;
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

// fileExists reports whether path is already a directory entry.
async function fileExists(path: string): Promise<ValStat<boolean>> {
  try {
    await Deno.stat(path);
    return ok(true);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return ok(false);
    return err(Status.StorageError);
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

// mostBlocks reports that the read wants enough blocks to read the file once.
function mostBlocks(want: number, stored: number): boolean {
  return stored > 0 && want * 2 > stored;
}

// mostCols reports that the wanted bytes are most of the column file.
function mostCols(want: number, size: number): boolean {
  return size > 0 && want * 2 > size;
}

// PageSpot is one wanted column page in the payload.
type PageSpot = { at: number; off: number; len: number };

// ColSpan is pages that sit on one contiguous payload range.
type ColSpan = { off: number; len: number; spots: PageSpot[] };

// joinPages groups spots that share a contiguous range, in file order.
function joinPages(spots: readonly PageSpot[]): ColSpan[] {
  const sorted = spots.slice().sort((a, b) => a.off - b.off);
  const spans: ColSpan[] = [];
  for (const spot of sorted) {
    const prev = spans[spans.length - 1];
    if (prev !== undefined && spot.off <= prev.off + prev.len) {
      const end = Math.max(prev.off + prev.len, spot.off + spot.len);
      prev.len = end - prev.off;
      prev.spots.push(spot);
      continue;
    }
    spans.push({ off: spot.off, len: spot.len, spots: [spot] });
  }
  return spans;
}

// readJoined reads each contiguous page range and fills those slots.
async function readJoined(
  fh: Deno.FsFile,
  spots: readonly PageSpot[],
  out: ValStat<Uint8Array>[],
): Promise<void> {
  for (const span of joinPages(spots)) {
    const [buf, st] = await readExact(fh, span.off, span.len);
    if (st !== Status.Success) {
      for (const spot of span.spots) out[spot.at] = err(st);
      continue;
    }
    for (const spot of span.spots) {
      const local = spot.off - span.off;
      out[spot.at] = ok(buf.subarray(local, local + spot.len));
    }
  }
}

// readBlkFh reads the block directory. An empty file has no blocks.
async function readBlkFh(fh: Deno.FsFile): Promise<ValStat<BlkPack>> {
  let size = 0;
  try {
    size = (await fh.stat()).size;
  } catch {
    return err(Status.StorageError);
  }
  if (size === 0) return ok({ slots: [], end: 0 });
  if (size < blkPackTailBytes) return err(Status.InvalidMessage);
  const [tail, tst] = await readExact(
    fh,
    size - blkPackTailBytes,
    blkPackTailBytes,
  );
  if (tst !== Status.Success) return err(tst);
  if (readU32(tail, 4) !== blkPackMagic) return err(Status.InvalidMessage);
  const indexLen = readU32(tail, 0);
  if (indexLen > size - blkPackTailBytes) return err(Status.InvalidMessage);
  const end = size - blkPackTailBytes - indexLen;
  const [index, ist] = await readExact(fh, end, indexLen);
  if (ist !== Status.Success) return err(ist);
  return readBlkIndex(index, end);
}

// readBlkSpan reads one stored block. Past the directory is NotFound.
async function readBlkSpan(
  fh: Deno.FsFile,
  pack: BlkPack,
  i: number,
): Promise<ValStat<Uint8Array>> {
  if (!Number.isInteger(i) || i < 0) return err(Status.InvalidParam);
  if (i >= pack.slots.length) return err(Status.NotFound);
  const slot = pack.slots[i];
  if (slot === undefined) return err(Status.InvalidMessage);
  if (slot.len === 0) return ok(new Uint8Array(0));
  return await readExact(fh, slot.off, slot.len);
}

// readPack reads the column index. An empty file has no pages.
async function readPack(fh: Deno.FsFile): Promise<ValStat<ColPack>> {
  let size = 0;
  try {
    size = (await fh.stat()).size;
  } catch {
    return err(Status.StorageError);
  }
  if (size === 0) return ok({ cols: [], end: 0, gen: 0 });
  if (size < colPackTailBytes) return err(Status.InvalidMessage);
  const [tail, tst] = await readExact(
    fh,
    size - colPackTailBytes,
    colPackTailBytes,
  );
  if (tst !== Status.Success) return err(tst);
  if (readU32(tail, 8) !== colPackMagic) return err(Status.InvalidMessage);
  const indexLen = readU32(tail, 0);
  const gen = readU32(tail, 4);
  if (indexLen < 4 || indexLen > size - colPackTailBytes) {
    return err(Status.InvalidMessage);
  }
  const end = size - colPackTailBytes - indexLen;
  const [index, ist] = await readExact(fh, end, indexLen);
  if (ist !== Status.Success) return err(ist);
  return readColIndex(index, end, gen);
}

// pageSpot finds one column page. Past the index is NotFound.
function pageSpot(
  pack: ColPack,
  name: string,
  i: number,
): ValStat<{ off: number; len: number }> {
  for (const col of pack.cols) {
    if (col.name !== name) continue;
    if (i < 0 || i >= col.lens.length) return err(Status.NotFound);
    const off = col.offs[i];
    const len = col.lens[i];
    if (off === undefined || len === undefined) {
      return err(Status.InvalidMessage);
    }
    return ok({ off, len });
  }
  return err(Status.NotFound);
}

// genBytes encodes the save counter as four little-endian bytes.
function genBytes(gen: number): Uint8Array {
  const buf = new Uint8Array(4);
  putU32(buf, 0, gen);
  return buf;
}

// spanView returns one stored span. A missing span is NotFound.
function spanView(
  file: Uint8Array,
  span: ColMap | undefined,
): ValStat<Uint8Array> {
  if (span === undefined) return err(Status.NotFound);
  if (span.len === 0) return ok(new Uint8Array(0));
  if (span.off > file.byteLength - span.len) return err(Status.InvalidMessage);
  return ok(file.subarray(span.off, span.off + span.len));
}

// readSpanBytes reads one span from an open file. A missing span is NotFound.
async function readSpanBytes(
  fh: Deno.FsFile,
  span: ColMap | undefined,
): Promise<ValStat<Uint8Array>> {
  if (span === undefined) return err(Status.NotFound);
  if (span.len === 0) return ok(new Uint8Array(0));
  return await readExact(fh, span.off, span.len);
}

// countOf returns the stored slot count. A missing count is NotFound.
function countOf(pack: ColPack, name: string): ValStat<Uint8Array> {
  for (const col of pack.cols) {
    if (col.name !== name) continue;
    if (col.num === undefined) return err(Status.NotFound);
    const buf = new Uint8Array(4);
    putU32(buf, 0, col.num);
    return ok(buf);
  }
  return err(Status.NotFound);
}

// FilePileStorage stores each pile path as a file in one directory.
// Column pages, the map, the eid order, and gen share one file.
// Body blocks share a second file. Tag chunks share a third.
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

  // writeMany stores the batch. Columns, blocks, and tag chunks each share a file.
  async #writeMany(files: readonly PileFile[]): Promise<ValStat<void>> {
    const puts: ColPut[] = [];
    const counts: ColCount[] = [];
    const blocks: BlkPut[] = [];
    const tags: BlkPut[] = [];
    const plain: PileFile[] = [];
    let gen: number | undefined;
    let map: Uint8Array | undefined;
    let order: Uint8Array | undefined;
    for (const [path, bytes] of files) {
      if (!pathOk(path)) return err(Status.InvalidParam);

      // gen is four bytes in the column trailer, not its own file.
      if (path === genFile) {
        if (bytes.byteLength !== 4) return err(Status.InvalidMessage);
        gen = readU32(bytes, 0);
        continue;
      }

      // The block map is one span in the column file, not its own file.
      if (path === mapFile) {
        if (bytes.byteLength % 4 !== 0) return err(Status.InvalidMessage);
        if (bytes.byteLength > colPackMapMax) {
          return err(Status.VarLimitExceeded);
        }
        map = bytes;
        continue;
      }

      // The eid order file is one span in the column file, not its own file.
      if (path === orderFile) {
        if (bytes.byteLength % 4 !== 0) return err(Status.InvalidMessage);
        if (bytes.byteLength > colPackOrderMax) {
          return err(Status.VarLimitExceeded);
        }
        order = bytes;
        continue;
      }
      const ref = colChunkRef(path);
      if (ref !== undefined) {
        puts.push({ name: ref.name, i: ref.i, bytes });
        continue;
      }
      const countName = colCountRef(path);
      if (countName !== undefined) {
        if (bytes.byteLength !== 4) return err(Status.InvalidMessage);
        counts.push({ name: countName, num: readU32(bytes, 0) });
        continue;
      }
      const blockAt = blockIndex(path);
      if (blockAt !== undefined) {
        blocks.push({ i: blockAt, bytes });
        continue;
      }
      const tagAt = tagChunkIndex(path);
      if (tagAt !== undefined) {
        tags.push({ i: tagAt, bytes });
        continue;
      }
      plain.push([path, bytes]);
    }

    // Pages, counts, the map, the order, and gen share one file.
    let made = false;
    if (
      puts.length > 0 || counts.length > 0 || gen !== undefined ||
      map !== undefined || order !== undefined
    ) {
      const [exists, est] = await fileExists(`${this.dir}/${colFile}`);
      if (est !== Status.Success) return err(est);
      if (!exists) made = true;
      const [, st] = await this.#writeCols(puts, counts, gen, map, order);
      if (st !== Status.Success) return err(st);
    }
    if (blocks.length > 0) {
      const [exists, est] = await fileExists(`${this.dir}/${blockFile}`);
      if (est !== Status.Success) return err(est);
      if (!exists) made = true;
      const [, st] = await this.#writePacked(blockFile, blocks);
      if (st !== Status.Success) return err(st);
    }
    if (tags.length > 0) {
      const [exists, est] = await fileExists(`${this.dir}/${tagFile}`);
      if (est !== Status.Success) return err(est);
      if (!exists) made = true;
      const [, st] = await this.#writePacked(tagFile, tags);
      if (st !== Status.Success) return err(st);
    }
    for (const [path, bytes] of plain) {
      const [exists, est] = await fileExists(`${this.dir}/${path}`);
      if (est !== Status.Success) return err(est);
      if (!exists) made = true;
      const st = await this.#writePlain(path, bytes);
      if (st !== Status.Success) return err(st);
    }

    // A new name needs a directory sync. An existing file does not.
    if (!made) return ok(undefined);
    const dst = await syncDir(this.dir);
    if (dst !== Status.Success) return err(dst);
    return ok(undefined);
  }

  // writePacked stores the batch in the packed file and syncs it once.
  async #writePacked(
    name: string,
    puts: readonly BlkPut[],
  ): Promise<ValStat<void>> {
    const path = `${this.dir}/${name}`;
    let fh: Deno.FsFile;
    try {
      fh = await Deno.open(path, { read: true, write: true, create: true });
    } catch {
      return err(Status.StorageError);
    }
    try {
      const [pack, ist] = await readBlkFh(fh);
      if (ist !== Status.Success) return err(ist);
      const [plan, pst] = planBlkPack(pack, puts);
      if (pst !== Status.Success) return err(pst);
      for (const put of plan.puts) {
        const st = await writeExact(fh, put.off, put.bytes);
        if (st !== Status.Success) return err(st);
      }
      if (plan.kind === "tail") {
        const tst = await writeExact(fh, plan.end, plan.index);
        if (tst !== Status.Success) return err(tst);
        try {
          await fh.truncate(plan.end + plan.index.byteLength);
        } catch {
          return err(Status.StorageError);
        }
      }
      const sst = await syncFile(fh);
      if (sst !== Status.Success) return err(sst);
      return ok(undefined);
    } finally {
      fh.close();
    }
  }

  // readPacked fills wanted spans. A few seeks. Most of the file is one read.
  async #readPacked(
    name: string,
    want: readonly { i: number; at: number }[],
    out: ValStat<Uint8Array>[],
  ): Promise<ValStat<void>> {
    const path = `${this.dir}/${name}`;
    let fh: Deno.FsFile;
    try {
      fh = await Deno.open(path, { read: true });
    } catch (e) {
      const st: StatusNOK = e instanceof Deno.errors.NotFound
        ? Status.NotFound
        : Status.StorageError;
      for (const item of want) out[item.at] = err(st);
      return ok(undefined);
    }
    try {
      const [pack, st] = await readBlkFh(fh);
      if (st !== Status.Success) {
        for (const item of want) out[item.at] = err(st);
        return ok(undefined);
      }

      // A load of most spans reads the file once. A query reads its spans.
      if (mostBlocks(want.length, pack.slots.length)) {
        let size = 0;
        try {
          size = (await fh.stat()).size;
        } catch {
          for (const item of want) out[item.at] = err(Status.StorageError);
          return ok(undefined);
        }
        const [file, fst] = await readExact(fh, 0, size);
        if (fst !== Status.Success) {
          for (const item of want) out[item.at] = err(fst);
          return ok(undefined);
        }
        for (const item of want) out[item.at] = blkBytes(file, pack, item.i);
        return ok(undefined);
      }
      for (const item of want) {
        out[item.at] = await readBlkSpan(fh, pack, item.i);
      }
      return ok(undefined);
    } finally {
      fh.close();
    }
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

  // writeCols stores pages, the map, the order, counts, and gen in one file.
  async #writeCols(
    puts: ColPut[],
    counts: readonly ColCount[],
    gen: number | undefined,
    map: Uint8Array | undefined,
    order: Uint8Array | undefined,
  ): Promise<ValStat<void>> {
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
      const [plan, pst] = planColPack(pack, puts, counts, gen, map, order);
      if (pst !== Status.Success) return err(pst);
      if (plan.kind === "inplace") {
        return await this.#putSpots(fh, plan.puts, plan.gen);
      }
      return await this.#putTail(fh, plan);
    } finally {
      fh.close();
    }
  }

  // putSpots overwrites pages whose length did not change, and gen when it did.
  async #putSpots(
    fh: Deno.FsFile,
    puts: readonly ColSpot[],
    gen: number | undefined,
  ): Promise<ValStat<void>> {
    // Nothing moved and neither a page nor gen changed. Skip the sync.
    if (puts.length === 0 && gen === undefined) return ok(undefined);
    for (const put of puts) {
      const st = await writeExact(fh, put.off, put.bytes);
      if (st !== Status.Success) return err(st);
    }

    // gen sits between the index length and the magic, 8 bytes before the end.
    if (gen !== undefined) {
      let size = 0;
      try {
        size = (await fh.stat()).size;
      } catch {
        return err(Status.StorageError);
      }
      if (size < colPackTailBytes) return err(Status.InvalidMessage);
      const buf = new Uint8Array(4);
      putU32(buf, 0, gen);
      const gst = await writeExact(fh, size - colPackTailBytes + 4, buf);
      if (gst !== Status.Success) return err(gst);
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

  // readMany reads plain files, packed pages, packed blocks, and packed tags.
  async #readMany(paths: readonly string[]): Promise<ValStat<Uint8Array>[]> {
    const out: ValStat<Uint8Array>[] = [];
    const want: { name: string; i: number; at: number }[] = [];
    const counts: { name: string; at: number }[] = [];
    const gens: number[] = [];
    const maps: number[] = [];
    const orders: number[] = [];
    const blocks: { i: number; at: number }[] = [];
    const tags: { i: number; at: number }[] = [];
    const plain: { path: string; at: number }[] = [];
    for (let at = 0; at < paths.length; at++) {
      const path = paths[at];
      if (path === undefined || !pathOk(path)) {
        out[at] = err(Status.InvalidParam);
        continue;
      }
      if (path === genFile) {
        gens.push(at);
        continue;
      }
      if (path === mapFile) {
        maps.push(at);
        continue;
      }
      if (path === orderFile) {
        orders.push(at);
        continue;
      }
      const ref = colChunkRef(path);
      if (ref !== undefined) {
        want.push({ name: ref.name, i: ref.i, at });
        continue;
      }
      const countName = colCountRef(path);
      if (countName !== undefined) {
        counts.push({ name: countName, at });
        continue;
      }
      const blockAt = blockIndex(path);
      if (blockAt !== undefined) {
        blocks.push({ i: blockAt, at });
        continue;
      }
      const tagAt = tagChunkIndex(path);
      if (tagAt !== undefined) {
        tags.push({ i: tagAt, at });
        continue;
      }
      plain.push({ path, at });
    }

    // One column-file read serves pages, counts, the map, the order, and gen.
    if (
      want.length > 0 || counts.length > 0 || gens.length > 0 ||
      maps.length > 0 || orders.length > 0
    ) {
      const [, st] = await this.#readCols(
        want,
        counts,
        gens,
        maps,
        orders,
        out,
      );
      if (st !== Status.Success) {
        for (const item of want) {
          if (out[item.at] === undefined) out[item.at] = err(st);
        }
        for (const item of counts) {
          if (out[item.at] === undefined) out[item.at] = err(st);
        }
        for (const at of gens) {
          if (out[at] === undefined) out[at] = err(st);
        }
        for (const at of maps) {
          if (out[at] === undefined) out[at] = err(st);
        }
        for (const at of orders) {
          if (out[at] === undefined) out[at] = err(st);
        }
      }
    }
    if (blocks.length > 0) {
      const [, st] = await this.#readPacked(blockFile, blocks, out);
      if (st !== Status.Success) {
        for (const item of blocks) {
          if (out[item.at] === undefined) out[item.at] = err(st);
        }
      }
    }
    if (tags.length > 0) {
      const [, st] = await this.#readPacked(tagFile, tags, out);
      if (st !== Status.Success) {
        for (const item of tags) {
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

  // readCols fills requested pages from columns. Most of the file is one read.
  async #readCols(
    want: readonly { name: string; i: number; at: number }[],
    counts: readonly { name: string; at: number }[],
    gens: readonly number[],
    maps: readonly number[],
    orders: readonly number[],
    out: ValStat<Uint8Array>[],
  ): Promise<ValStat<void>> {
    const path = `${this.dir}/${colFile}`;
    const only = want.length === 1 ? want[0] : undefined;
    if (
      only !== undefined && counts.length === 0 && gens.length === 0 &&
      maps.length === 0 && orders.length === 0
    ) {
      out[only.at] = await this.#readColOne(path, only.name, only.i);
      return ok(undefined);
    }

    // A missing file fills every slot that this read owns.
    const fail = (st: StatusNOK) => {
      for (const item of want) {
        if (out[item.at] === undefined) out[item.at] = err(st);
      }
      for (const item of counts) {
        if (out[item.at] === undefined) out[item.at] = err(st);
      }
      for (const at of gens) if (out[at] === undefined) out[at] = err(st);
      for (const at of maps) if (out[at] === undefined) out[at] = err(st);
      for (const at of orders) if (out[at] === undefined) out[at] = err(st);
    };

    let fh: Deno.FsFile;
    try {
      fh = await Deno.open(path, { read: true });
    } catch (e) {
      const st: StatusNOK = e instanceof Deno.errors.NotFound
        ? Status.NotFound
        : Status.StorageError;
      fail(st);
      return ok(undefined);
    }
    try {
      const [pack, st] = await readPack(fh);
      if (st !== Status.Success) {
        fail(st);
        return ok(undefined);
      }
      for (const item of counts) out[item.at] = countOf(pack, item.name);
      for (const at of gens) out[at] = ok(genBytes(pack.gen));

      // Resolve page spans. An empty page is a stored zero.
      const spots: PageSpot[] = [];
      let wantBytes = 0;
      for (const item of want) {
        const [spot, spotSt] = pageSpot(pack, item.name, item.i);
        if (spotSt !== Status.Success || spot === undefined) {
          out[item.at] = err(spotSt);
          continue;
        }
        if (spot.len === 0) {
          out[item.at] = ok(new Uint8Array(0));
          continue;
        }
        spots.push({ at: item.at, off: spot.off, len: spot.len });
        wantBytes += spot.len;
      }
      let extra = 0;
      if (maps.length > 0 && pack.map !== undefined) extra += pack.map.len;
      if (orders.length > 0 && pack.order !== undefined) {
        extra += pack.order.len;
      }

      let size = 0;
      try {
        size = (await fh.stat()).size;
      } catch {
        fail(Status.StorageError);
        return ok(undefined);
      }

      // A load of most of the file reads it once. A query reads its spans.
      if (mostCols(wantBytes + extra, size)) {
        const [file, fst] = await readExact(fh, 0, size);
        if (fst !== Status.Success) {
          fail(fst);
          return ok(undefined);
        }
        for (const spot of spots) {
          if (spot.off + spot.len > file.byteLength) {
            out[spot.at] = err(Status.InvalidMessage);
            continue;
          }
          out[spot.at] = ok(file.subarray(spot.off, spot.off + spot.len));
        }
        for (const at of maps) out[at] = spanView(file, pack.map);
        for (const at of orders) out[at] = spanView(file, pack.order);
        return ok(undefined);
      }

      await readJoined(fh, spots, out);
      for (const at of maps) out[at] = await readSpanBytes(fh, pack.map);
      for (const at of orders) out[at] = await readSpanBytes(fh, pack.order);
      return ok(undefined);
    } finally {
      fh.close();
    }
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
