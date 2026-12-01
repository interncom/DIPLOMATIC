// Column files for a pile, one file per head column.

import { Decoder, encodeStruct, ICodecStruct } from "../../codec.ts";
import { columnCodec as slotCodec } from "../../codecs/column.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { putU32, readU32 } from "../bytes.ts";
import { colChunkSlots, Column } from "../column.ts";
import { tagMapEntMaxNum } from "../consts.ts";
import { IPileStorage, type PileFile } from "./block.ts";
import { pilePath } from "./name.ts";

// colNameWidth is the digits in a chunk filename, as in crds00000001.col.
const colNameWidth = 8;

// columnPath is the filename for name, like column-pids.col.
export function columnPath(name: string): ValStat<string> {
  return pilePath("column", name, "col");
}

// columnCodec reads and writes a column file. blank fills a gap on a later append.
export function columnCodec(
  width: number,
  blank = 0,
): ICodecStruct<Column> {
  const slots = slotCodec(width);
  return {
    encode(enc, col) {
      return slots.encode(enc, col);
    },

    decode(dec) {
      const [col, st] = slots.decode(dec);
      if (st !== Status.Success) return err(st);

      // blank is not in the file. A later gap uses this value.
      return Column.open(width, col.bytes(), blank);
    },
  };
}

// saveColumn writes column to the file for name.
export async function saveColumn(
  storage: IPileStorage,
  name: string,
  column: Column,
): Promise<ValStat<void>> {
  const [path, pst] = columnPath(name);
  if (pst !== Status.Success) return err(pst);
  const [bytes, st] = encodeStruct(
    columnCodec(column.width, column.blank),
    column,
  );
  if (st !== Status.Success) return err(st);
  return storage.write(path, bytes);
}

// loadColumn reads the file for name and returns that column.
export async function loadColumn(
  storage: IPileStorage,
  name: string,
  width: number,
  blank: number = 0,
): Promise<ValStat<Column>> {
  const [path, pst] = columnPath(name);
  if (pst !== Status.Success) return err(pst);

  // Read the file and open the slots. width and blank are not in the file.
  const [bytes, st] = await storage.read(path);
  if (st !== Status.Success) return err(st);
  return new Decoder(bytes).readStruct(columnCodec(width, blank));
}

// colNameOk reports whether name can be a column chunk prefix.
function colNameOk(name: string): boolean {
  if (name.length < 1 || name.length > 8) return false;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 97 || c > 122) return false;
  }
  return true;
}

// colCountPath is the file that holds how many slots name has, like crds.cnt.
export function colCountPath(name: string): ValStat<string> {
  if (!colNameOk(name)) return err(Status.InvalidParam);
  return ok(`${name}.cnt`);
}

// colChunkPath returns the filename for chunk i of name. The index is the stitch order.
export function colChunkPath(name: string, i: number): ValStat<string> {
  if (!colNameOk(name)) return err(Status.InvalidParam);
  if (!Number.isInteger(i) || i < 0 || i >= tagMapEntMaxNum) {
    return err(Status.OutOfBounds);
  }
  return ok(`${name}${i.toString().padStart(colNameWidth, "0")}.col`);
}

// colFiles returns the named chunks and the count file.
// An undefined chunk list writes every chunk. An empty list writes only the count.
export function colFiles(
  name: string,
  col: Column,
  chunks: readonly number[] | undefined,
): ValStat<PileFile[]> {
  const [countPath, cst] = colCountPath(name);
  if (cst !== Status.Success) return err(cst);
  const num = col.num;
  if (num > tagMapEntMaxNum) return err(Status.VarLimitExceeded);
  const count = col.chunkCount;
  const which = chunks ?? indexes(count);

  // Copy each named chunk, then the slot count. The name's index is the stitch order.
  const files: PileFile[] = [];
  const seen = new Set<number>();
  for (const i of which) {
    if (!Number.isInteger(i) || i < 0 || i >= count) {
      return err(Status.InvalidParam);
    }
    if (seen.has(i)) continue;
    seen.add(i);
    const [path, pst] = colChunkPath(name, i);
    if (pst !== Status.Success) return err(pst);
    const view = col.chunkBytes(i);
    if (view === undefined) return err(Status.InvalidMessage);
    const bytes = new Uint8Array(view.byteLength);
    bytes.set(view);
    files.push([path, bytes]);
  }
  const cnt = new Uint8Array(4);
  putU32(cnt, 0, num);
  files.push([countPath, cnt]);
  return ok(files);
}

// indexes returns 0 .. n-1.
function indexes(n: number): number[] {
  const xs: number[] = [];
  for (let i = 0; i < n; i++) xs.push(i);
  return xs;
}

// ColSpec is one column to load: its name, width, blank, and count file.
type ColSpec = {
  name: string;
  width: number;
  blank: number;
  count: Uint8Array;
};

// loadCols reads the chunks for each spec and returns the columns in that order.
// One array holds each column. Chunk i is copied in at that chunk's offset.
export async function loadCols(
  storage: IPileStorage,
  specs: readonly ColSpec[],
): Promise<ValStat<Column[]>> {
  // The count file says how many slots exist, so the chunk list is 0 .. count-1.
  const plans: { num: number; per: number; chunks: number; at: number }[] = [];
  const paths: string[] = [];
  for (const spec of specs) {
    if (spec.count.byteLength !== 4) return err(Status.InvalidMessage);
    const num = readU32(spec.count, 0);
    if (num > tagMapEntMaxNum) return err(Status.VarLimitExceeded);
    const per = colChunkSlots(spec.width);
    if (per < 1) return err(Status.InvalidParam);
    const chunks = num === 0 ? 0 : Math.floor((num - 1) / per) + 1;
    const at = paths.length;
    for (let i = 0; i < chunks; i++) {
      const [path, st] = colChunkPath(spec.name, i);
      if (st !== Status.Success) return err(st);
      paths.push(path);
    }
    plans.push({ num, per, chunks, at });
  }

  // One read returns every chunk. Slot order matches paths.
  const got = await storage.readMany(paths);
  if (got.length !== paths.length) return err(Status.DatabaseError);

  // Copy each chunk to the offset for its index, then open the column.
  const cols: Column[] = [];
  for (let s = 0; s < specs.length; s++) {
    const spec = specs[s];
    const plan = plans[s];
    if (spec === undefined || plan === undefined) {
      return err(Status.DatabaseError);
    }
    const buf = new Uint8Array(plan.num * spec.width);
    for (let i = 0; i < plan.chunks; i++) {
      const slot = got[plan.at + i];
      if (slot === undefined) return err(Status.DatabaseError);
      const [file, fst] = slot;
      if (fst !== Status.Success) return err(fst);
      const n = i + 1 === plan.chunks ? plan.num - i * plan.per : plan.per;
      const expect = n * spec.width;
      if (file.byteLength !== expect) return err(Status.InvalidMessage);
      buf.set(file, i * plan.per * spec.width);
    }
    const [col, ost] = Column.open(spec.width, buf, spec.blank);
    if (ost !== Status.Success) return err(ost);
    cols.push(col);
  }
  return ok(cols);
}
