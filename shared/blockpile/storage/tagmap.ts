// TagMap files for a pile, one file per tag map.

import { Decoder, encodeStruct, ICodecStruct } from "../../codec.ts";
import { tagMapCodec as mapCodec } from "../../codecs/tagmap.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import {
  putU32,
  readU32,
  readVarU32,
  readWidth,
  uvar,
  varU32MaxBytes,
} from "../bytes.ts";
import { tagIdxBytes, tagMapEntMaxNum, tagMapTagsMaxNum } from "../consts.ts";
import { tagChunkSlots, TagMap } from "../tagmap.ts";
import { IPileStorage, type PileFile } from "./block.ts";
import { pilePath } from "./name.ts";

const slots = mapCodec();

// tagMapCodec reads and writes one TagMap file.
export const tagMapCodec: ICodecStruct<TagMap> = {
  encode(enc, map) {
    return slots.encode(enc, map);
  },

  decode(dec) {
    const [map, st] = slots.decode(dec);
    if (st !== Status.Success) return err(st);

    // A file is one map. Bytes after it are ExtraBodyContent.
    if (!dec.done()) return err(Status.ExtraBodyContent);
    return ok(map);
  },
};

// tagmapPath is the filename for name, like tagmap-tags.tag.
export function tagmapPath(name: string): ValStat<string> {
  return pilePath("tagmap", name, "tag");
}

// saveTagMap writes map to the file for name.
export async function saveTagMap(
  storage: IPileStorage,
  name: string,
  map: TagMap,
): Promise<ValStat<void>> {
  const [path, pst] = tagmapPath(name);
  if (pst !== Status.Success) return err(pst);
  const [bytes, st] = encodeStruct(tagMapCodec, map);
  if (st !== Status.Success) return err(st);
  return storage.write(path, bytes);
}

// loadTagMap reads the file for name and returns that map.
export async function loadTagMap(
  storage: IPileStorage,
  name: string,
): Promise<ValStat<TagMap>> {
  const [path, pst] = tagmapPath(name);
  if (pst !== Status.Success) return err(pst);

  // Read the file and open the map. Caps are not in the file.
  const [bytes, st] = await storage.read(path);
  if (st !== Status.Success) return err(st);
  return new Decoder(bytes).readStruct(tagMapCodec);
}

// tagNameWidth is the digits in a chunk filename, as in tags00000001.tag.
const tagNameWidth = 8;

// tagNameOk reports whether name can be a tag chunk prefix.
function tagNameOk(name: string): boolean {
  if (name.length < 1 || name.length > 8) return false;
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 97 || c > 122) return false;
  }
  return true;
}

// tagCountPath is the file that holds how many ents name has, like tags.cnt.
export function tagCountPath(name: string): ValStat<string> {
  if (!tagNameOk(name)) return err(Status.InvalidParam);
  return ok(`${name}.cnt`);
}

// tagChunkPath returns the stitch-order filename for chunk i of name.
export function tagChunkPath(name: string, i: number): ValStat<string> {
  if (!tagNameOk(name)) return err(Status.InvalidParam);
  if (!Number.isInteger(i) || i < 0 || i >= tagMapEntMaxNum) {
    return err(Status.OutOfBounds);
  }
  return ok(`${name}${i.toString().padStart(tagNameWidth, "0")}.tag`);
}

// tagChunkIndex returns the index in a tags chunk path, or undefined otherwise.
export function tagChunkIndex(path: string): number | undefined {
  const head = "tags";
  const tail = ".tag";
  if (!path.startsWith(head) || !path.endsWith(tail)) return undefined;
  const digits = path.slice(head.length, path.length - tail.length);
  if (digits.length !== tagNameWidth) return undefined;
  for (let c = 0; c < digits.length; c++) {
    const n = digits.charCodeAt(c);
    if (n < 48 || n > 57) return undefined;
  }
  return Number(digits);
}

// tagFiles returns the named chunks and the count file.
// Undefined writes every chunk. An empty list writes only the count.
export function tagFiles(
  name: string,
  map: TagMap,
  chunks: readonly number[] | undefined,
): ValStat<PileFile[]> {
  const [countPath, cst] = tagCountPath(name);
  if (cst !== Status.Success) return err(cst);
  const num = map.num;
  if (num > tagMapEntMaxNum) return err(Status.VarLimitExceeded);
  const count = map.chunkCount;
  const which = chunks ?? indexes(count);

  // Copy each named chunk, then the ent count. The name's index is the stitch order.
  const files: PileFile[] = [];
  const seen = new Set<number>();
  for (const i of which) {
    if (!Number.isInteger(i) || i < 0 || i >= count) {
      return err(Status.InvalidParam);
    }
    if (seen.has(i)) continue;
    seen.add(i);
    const [path, pst] = tagChunkPath(name, i);
    if (pst !== Status.Success) return err(pst);
    const [bytes, bst] = map.writeChunk(i);
    if (bst !== Status.Success) return err(bst);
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

// readChunk checks one chunk and copies its codes. Counts land in counts at base.
function readChunk(
  file: Uint8Array,
  n: number,
  counts: Uint32Array,
  base: number,
): ValStat<Uint8Array> {
  const width = tagIdxBytes;
  const need = n * width;
  if (file.byteLength < need) return err(Status.InvalidMessage);
  let codes = 0;
  for (let i = 0; i < n; i++) {
    const c = readWidth(file, i * width, width);
    if (c > tagMapTagsMaxNum) return err(Status.VarLimitExceeded);
    counts[base + i] = c;
    codes += c;
  }

  // The next varint is the code payload's length. Bytes after it are that payload.
  const lenAt = readVarU32(file, need);
  if (lenAt < 0) return err(Status.InvalidMessage);
  const len = uvar[0] ?? 0;
  const byteCap = n * tagMapTagsMaxNum * varU32MaxBytes;
  if (!Number.isSafeInteger(byteCap) || len > byteCap) {
    return err(Status.VarLimitExceeded);
  }
  if (lenAt + len > file.byteLength) return err(Status.InvalidMessage);
  if (lenAt + len !== file.byteLength) return err(Status.ExtraBodyContent);
  const raw = file.subarray(lenAt, lenAt + len);
  let q = 0;
  for (let i = 0; i < codes; i++) {
    q = readVarU32(raw, q);
    if (q < 0) return err(Status.InvalidMessage);
  }
  if (q !== raw.length) return err(Status.InvalidMessage);
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  return ok(copy);
}

// loadTags reads name's chunks and returns that map.
// One count array and one code buffer hold every chunk.
export async function loadTags(
  storage: IPileStorage,
  name: string,
  count: Uint8Array,
): Promise<ValStat<TagMap>> {
  if (count.byteLength !== 4) return err(Status.InvalidMessage);
  const num = readU32(count, 0);
  if (num > tagMapEntMaxNum) return err(Status.VarLimitExceeded);
  const per = tagChunkSlots();
  if (per < 1) return err(Status.InvalidParam);
  const chunks = num === 0 ? 0 : Math.floor((num - 1) / per) + 1;
  const paths: string[] = [];
  for (let i = 0; i < chunks; i++) {
    const [path, st] = tagChunkPath(name, i);
    if (st !== Status.Success) return err(st);
    paths.push(path);
  }

  // One read returns every chunk. Slot order matches paths.
  const got = await storage.readMany(paths);
  if (got.length !== paths.length) return err(Status.DatabaseError);
  const counts = new Uint32Array(num);
  const payloads: Uint8Array[] = [];
  let sum = 0;
  for (let i = 0; i < chunks; i++) {
    const slot = got[i];
    if (slot === undefined) return err(Status.DatabaseError);
    const [file, fst] = slot;
    if (fst !== Status.Success) return err(fst);
    const n = i + 1 === chunks ? num - i * per : per;
    const [pay, pst] = readChunk(file, n, counts, i * per);
    if (pst !== Status.Success) return err(pst);
    payloads.push(pay);
    sum += pay.byteLength;
  }

  // Stitch the codes in chunk order, then open the map.
  const raw = new Uint8Array(sum);
  let p = 0;
  for (const pay of payloads) {
    raw.set(pay, p);
    p += pay.byteLength;
  }
  return TagMap.open(counts, raw);
}
