// One file holds every column page. The page index sits at the end.
//
// A filesystem store uses this file. IndexedDB keeps one row per path.
// The file is the payload, then the index, then a 12-byte trailer. The
// trailer is a u32 index length, the save counter gen, and the magic
// colPackMagic ("cols"). The index length does not include the trailer.
// The index starts with a u32 column count. Each column follows, in name
// order: a u8 name length, the name (1-8 lowercase letters), a u8 count
// length, the slot count when that length is 4, a u32 page count, then
// one u32 offset and one u32 length per page. The slot count is the
// name.cnt file. A length of 0 means that count is not stored yet. The
// index ends with two spans, the block map and then the eid order file.
// Each span is a u8 flag, then a u32 offset and a u32 length when the
// flag is 1. A flag of 0 means that span is not stored. A page may leave
// a gap in the payload. The first write packs pages from offset 0 in name
// order, then page order. A later write that keeps a page's length
// overwrites those bytes and leaves the index in place. A changed gen
// overwrites its 4 trailer bytes in that same write. A block map or an
// order file of the same length overwrites its offset too. A longer page,
// map, or order file is appended at the payload end, where the old index
// began, and a new index is written after it. The old span stays as a
// gap. A shorter page keeps its offset. A slot count that matches the
// stored one does not rewrite the index. An omitted gen keeps the stored
// counter. An omitted map or order file keeps the stored span. The index
// sits at the end so growing the file does not move pages already stored.

import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { putU32, readU32 } from "../bytes.ts";
import { tagMapEntMaxNum } from "../consts.ts";

// colPackMagic marks the trailer. The bytes are "cols".
export const colPackMagic = 0x736c6f63;

// colPackTailBytes is the trailer width: index length, gen, and magic.
export const colPackTailBytes = 12;

// colPackMapMax is the longest block map, one u32 count per ent.
export const colPackMapMax = tagMapEntMaxNum * 4;

// colPackOrderMax is the longest eid order file. It holds three header
// words, one length per eid chunk, and one leaf id per leaf.
export const colPackOrderMax = (2 * tagMapEntMaxNum + 3) * 4;

// colPackMaxCols is the most columns one file holds.
const colPackMaxCols = 256;

// colNameWidth is the digits in a chunk filename, as in crds00000001.col.
const colNameWidth = 8;

// ColPages is one column's slot count and its page offsets and lengths.
// num is absent when the count file has not been stored.
export type ColPages = {
  name: string;
  num: number | undefined;
  offs: number[];
  lens: number[];
};

// ColMap is one payload span. len may be 0.
export type ColMap = { off: number; len: number };

// ColPack is every column in the file. end is the first index byte.
// gen is the save counter stored in the trailer.
// map is absent when the block map has not been stored.
// order is absent when the eid order file has not been stored.
export type ColPack = {
  cols: ColPages[];
  end: number;
  gen: number;
  map?: ColMap;
  order?: ColMap;
};

// ColPut is one page to store at its chunk index.
export type ColPut = { name: string; i: number; bytes: Uint8Array };

// ColCount is the slot count for one column, the bytes of its count file.
export type ColCount = { name: string; num: number };

// ColSpot is a payload write at a file offset.
export type ColSpot = { off: number; bytes: Uint8Array };

// ColPlan is how to apply puts to the packed column file.
// inplace overwrites payloads and leaves the index alone.
// gen is set when that counter changes, so the caller writes those 4 bytes.
// tail writes payloads, then a new index at indexAt. The file ends at end.
export type ColPlan =
  | { kind: "inplace"; puts: ColSpot[]; gen?: number }
  | {
    kind: "tail";
    puts: ColSpot[];
    indexAt: number;
    tail: Uint8Array;
    end: number;
  };

// nameOk reports whether name can be a column prefix.
function nameOk(name: string): boolean {
  if (name.length < 1 || name.length > 8) return false;
  for (let c = 0; c < name.length; c++) {
    const n = name.charCodeAt(c);
    if (n < 97 || n > 122) return false;
  }
  return true;
}

// cmpName orders column names byte by byte.
function cmpName(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

// colCountRef reads the column name from a count path.
// colCountRef returns undefined when path is not a column count.
export function colCountRef(path: string): string | undefined {
  const tail = ".cnt";
  if (!path.endsWith(tail)) return undefined;
  const name = path.slice(0, path.length - tail.length);
  if (!nameOk(name)) return undefined;
  return name;
}

// colChunkRef reads the column name and page index from a chunk path.
// colChunkRef returns undefined when path is not a column chunk.
export function colChunkRef(
  path: string,
): { name: string; i: number } | undefined {
  const tail = ".col";
  if (!path.endsWith(tail)) return undefined;
  const stem = path.slice(0, path.length - tail.length);
  if (stem.length <= colNameWidth) return undefined;
  const name = stem.slice(0, stem.length - colNameWidth);
  const digits = stem.slice(stem.length - colNameWidth);
  if (!nameOk(name)) return undefined;
  let i = 0;
  for (let c = 0; c < digits.length; c++) {
    const n = digits.charCodeAt(c);
    if (n < 48 || n > 57) return undefined;
    i = i * 10 + (n - 48);
  }
  if (i >= tagMapEntMaxNum) return undefined;
  return { name, i };
}

// spanWidth is the index bytes of one span. An absent span is one flag byte.
function spanWidth(span: ColMap | undefined, max: number): ValStat<number> {
  if (span === undefined) return ok(1);
  if (
    !Number.isInteger(span.off) || !Number.isInteger(span.len) ||
    span.off < 0 || span.len < 0 || span.len % 4 !== 0
  ) {
    return err(Status.InvalidParam);
  }
  if (span.len > max) return err(Status.VarLimitExceeded);
  if (span.off > 0xffffffff - span.len) return err(Status.VarLimitExceeded);
  return ok(9);
}

// writeSpan writes the flag and, when present, the offset and length.
function writeSpan(
  buf: Uint8Array,
  p: number,
  span: ColMap | undefined,
): number {
  if (span === undefined) {
    buf[p] = 0;
    return p + 1;
  }
  buf[p] = 1;
  putU32(buf, p + 1, span.off);
  putU32(buf, p + 5, span.len);
  return p + 9;
}

// SpanAt is a decoded span and the cursor just past it.
type SpanAt = { span?: ColMap; p: number };

// readSpan reads one flag. 0 means absent. 1 is the offset and length.
function readSpan(
  index: Uint8Array,
  p: number,
  end: number,
  max: number,
): ValStat<SpanAt> {
  if (p >= index.byteLength) return err(Status.InvalidMessage);
  const flag = index[p];
  if (flag === undefined) return err(Status.InvalidMessage);
  p++;
  if (flag === 0) return ok({ p });
  if (flag !== 1) return err(Status.InvalidMessage);
  if (p + 8 > index.byteLength) return err(Status.InvalidMessage);
  const off = readU32(index, p);
  const len = readU32(index, p + 4);
  p += 8;
  if (len > max || len % 4 !== 0) return err(Status.InvalidMessage);
  if (len > end || off > end - len) return err(Status.InvalidMessage);
  return ok({ span: { off, len }, p });
}

// Place is where a span landed, and whether the index must move.
type Place = { end: number; span: ColMap | undefined; moved: boolean };

// placeSpan keeps a same-length span and appends a longer one.
// bytes is omitted when this save does not replace the span.
function placeSpan(
  spots: ColSpot[],
  end: number,
  old: ColMap | undefined,
  bytes: Uint8Array | undefined,
  max: number,
): ValStat<Place> {
  if (bytes === undefined) return ok({ end, span: old, moved: false });
  const len = bytes.byteLength;
  if (len % 4 !== 0) return err(Status.InvalidMessage);
  if (len > max) return err(Status.VarLimitExceeded);
  if (old !== undefined && len === old.len) {
    if (len > 0) spots.push({ off: old.off, bytes });
    return ok({ end, span: old, moved: false });
  }
  if (old !== undefined && len < old.len) {
    if (len > 0) spots.push({ off: old.off, bytes });
    return ok({ end, span: { off: old.off, len }, moved: true });
  }
  if (end > 0xffffffff - len) return err(Status.VarLimitExceeded);
  const off = len === 0 ? 0 : end;
  if (len > 0) spots.push({ off, bytes });
  return ok({ end: end + len, span: { off, len }, moved: true });
}

// colPackTail builds the index and trailer with gen, the map, and the order.
export function colPackTail(
  cols: readonly ColPages[],
  gen: number,
  map?: ColMap,
  order?: ColMap,
): ValStat<Uint8Array> {
  if (!Number.isInteger(gen) || gen < 0 || gen > 0xffffffff) {
    return err(Status.InvalidParam);
  }
  if (cols.length > colPackMaxCols) return err(Status.VarLimitExceeded);
  const ordered = [...cols].sort((a, b) => cmpName(a.name, b.name));
  let n = 4;
  let prev = "";
  for (const col of ordered) {
    if (!nameOk(col.name) || col.name === prev) {
      return err(Status.InvalidParam);
    }
    if (col.offs.length !== col.lens.length) return err(Status.InvalidMessage);
    if (col.offs.length > tagMapEntMaxNum) return err(Status.VarLimitExceeded);
    if (col.num !== undefined) {
      if (!Number.isInteger(col.num) || col.num < 0) {
        return err(Status.InvalidParam);
      }
      if (col.num > tagMapEntMaxNum) return err(Status.VarLimitExceeded);
    }
    prev = col.name;
    // Name, count length, the count when present, page count, then pages.
    const countBytes = col.num === undefined ? 0 : 4;
    n += 1 + col.name.length + 1 + countBytes + 4 + col.offs.length * 8;
  }
  const [mapBytes, mapSt] = spanWidth(map, colPackMapMax);
  if (mapSt !== Status.Success) return err(mapSt);
  const [orderBytes, orderSt] = spanWidth(order, colPackOrderMax);
  if (orderSt !== Status.Success) return err(orderSt);
  n += mapBytes + orderBytes;
  if (n > 0xffffffff - colPackTailBytes) return err(Status.VarLimitExceeded);

  // n is the index. The trailer after it stores n, gen, then the magic.
  const buf = new Uint8Array(n + colPackTailBytes);
  putU32(buf, 0, ordered.length);
  let p = 4;
  for (const col of ordered) {
    buf[p] = col.name.length;
    p++;
    for (let i = 0; i < col.name.length; i++) {
      buf[p] = col.name.charCodeAt(i);
      p++;
    }
    // 0 means the count file is absent. 4 is the u32 slot count.
    if (col.num === undefined) {
      buf[p] = 0;
      p++;
    } else {
      buf[p] = 4;
      p++;
      putU32(buf, p, col.num);
      p += 4;
    }
    putU32(buf, p, col.offs.length);
    p += 4;
    for (let i = 0; i < col.offs.length; i++) {
      putU32(buf, p, col.offs[i] ?? 0);
      putU32(buf, p + 4, col.lens[i] ?? 0);
      p += 8;
    }
  }
  // The block map flag comes first. The eid order flag follows it.
  p = writeSpan(buf, p, map);
  p = writeSpan(buf, p, order);
  if (p !== n) return err(Status.DatabaseError);
  putU32(buf, n, n);
  putU32(buf, n + 4, gen);
  putU32(buf, n + 8, colPackMagic);
  return ok(buf);
}

// readColIndex checks index and pairs it with the trailer counter gen.
export function readColIndex(
  index: Uint8Array,
  end: number,
  gen: number,
): ValStat<ColPack> {
  if (index.byteLength < 4) return err(Status.InvalidMessage);
  const n = readU32(index, 0);
  if (n > colPackMaxCols) return err(Status.InvalidMessage);
  const cols: ColPages[] = [];
  let p = 4;
  let prev = "";
  for (let c = 0; c < n; c++) {
    if (p >= index.byteLength) return err(Status.InvalidMessage);
    const nameLen = index[p];
    if (nameLen === undefined || nameLen < 1 || nameLen > 8) {
      return err(Status.InvalidMessage);
    }
    p++;
    if (p + nameLen + 5 > index.byteLength) return err(Status.InvalidMessage);
    let name = "";
    for (let i = 0; i < nameLen; i++) {
      const ch = index[p + i];
      if (ch === undefined || ch < 97 || ch > 122) {
        return err(Status.InvalidMessage);
      }
      name += String.fromCharCode(ch);
    }
    if (prev !== "" && name <= prev) return err(Status.InvalidMessage);
    prev = name;
    p += nameLen;
    if (p >= index.byteLength) return err(Status.InvalidMessage);
    const countLen = index[p];
    if (countLen === undefined) return err(Status.InvalidMessage);
    p++;
    let num: number | undefined;
    // 0 means the count file is absent. 4 is the u32 slot count.
    if (countLen === 4) {
      if (p + 4 > index.byteLength) return err(Status.InvalidMessage);
      num = readU32(index, p);
      p += 4;
      if (num > tagMapEntMaxNum) return err(Status.InvalidMessage);
    } else if (countLen !== 0) {
      return err(Status.InvalidMessage);
    }
    if (p + 4 > index.byteLength) return err(Status.InvalidMessage);
    const pages = readU32(index, p);
    p += 4;
    if (pages > tagMapEntMaxNum) return err(Status.InvalidMessage);
    if (p + pages * 8 > index.byteLength) return err(Status.InvalidMessage);
    const offs: number[] = [];
    const lens: number[] = [];
    for (let i = 0; i < pages; i++) {
      const off = readU32(index, p);
      const len = readU32(index, p + 4);
      p += 8;
      // A gap between pages is allowed. The bytes must sit in the payload.
      if (len > end || off > end - len) return err(Status.InvalidMessage);
      offs.push(off);
      lens.push(len);
    }
    cols.push({ name, num, offs, lens });
  }
  const [mapAt, mst] = readSpan(index, p, end, colPackMapMax);
  if (mst !== Status.Success) return err(mst);
  const [orderAt, ost] = readSpan(index, mapAt.p, end, colPackOrderMax);
  if (ost !== Status.Success) return err(ost);
  if (orderAt.p !== index.byteLength) return err(Status.InvalidMessage);
  return ok({ cols, end, gen, map: mapAt.span, order: orderAt.span });
}

// readColPack reads the page index from the end of a packed column file.
export function readColPack(file: Uint8Array): ValStat<ColPack> {
  // The last 12 bytes are the index length, the save counter, and the magic.
  if (file.byteLength < colPackTailBytes) return err(Status.InvalidMessage);
  const tailAt = file.byteLength - colPackTailBytes;
  const indexLen = readU32(file, tailAt);
  const gen = readU32(file, tailAt + 4);
  if (readU32(file, tailAt + 8) !== colPackMagic) {
    return err(Status.InvalidMessage);
  }
  if (indexLen < 4 || indexLen > tailAt) return err(Status.InvalidMessage);
  const end = tailAt - indexLen;
  return readColIndex(file.subarray(end, end + indexLen), end, gen);
}

// planColPack places puts, counts, gen, the map, and the order.
export function planColPack(
  pack: ColPack,
  puts: readonly ColPut[],
  counts: readonly ColCount[] = [],
  gen?: number,
  map?: Uint8Array,
  order?: Uint8Array,
): ValStat<ColPlan> {
  if (
    gen !== undefined &&
    (!Number.isInteger(gen) || gen < 0 || gen > 0xffffffff)
  ) {
    return err(Status.InvalidParam);
  }
  for (const put of puts) {
    if (!nameOk(put.name)) return err(Status.InvalidParam);
    if (!Number.isInteger(put.i) || put.i < 0 || put.i >= tagMapEntMaxNum) {
      return err(Status.OutOfBounds);
    }
  }

  // Last count for a name wins. A bad count is InvalidParam.
  const byCount = new Map<string, number>();
  for (const count of counts) {
    if (!nameOk(count.name)) return err(Status.InvalidParam);
    if (!Number.isInteger(count.num) || count.num < 0) {
      return err(Status.InvalidParam);
    }
    if (count.num > tagMapEntMaxNum) return err(Status.VarLimitExceeded);
    byCount.set(count.name, count.num);
  }

  // Last put for a column page wins.
  const byName = new Map<string, Map<number, Uint8Array>>();
  for (const put of puts) {
    let pages = byName.get(put.name);
    if (pages === undefined) {
      pages = new Map();
      byName.set(put.name, pages);
    }
    pages.set(put.i, put.bytes);
  }

  // Copy the live index. Puts below change the copy.
  const spans = new Map<string, ColPages>();
  for (const col of pack.cols) {
    spans.set(col.name, {
      name: col.name,
      num: col.num,
      offs: col.offs.slice(),
      lens: col.lens.slice(),
    });
  }

  // Place each put. end is the first byte of the index.
  let end = pack.end;
  let moved = false;
  const spots: ColSpot[] = [];
  const names = [...new Set([...byName.keys(), ...byCount.keys()])].sort(
    cmpName,
  );
  for (const name of names) {
    const pages = byName.get(name);
    let span = spans.get(name);
    if (span === undefined) {
      span = { name, num: undefined, offs: [], lens: [] };
      spans.set(name, span);
    }

    // The same slot count leaves the index alone.
    const num = byCount.get(name);
    if (num !== undefined && num !== span.num) {
      span.num = num;
      moved = true;
    }
    if (pages === undefined) continue;
    let maxI = span.lens.length - 1;
    for (const i of pages.keys()) {
      if (i > maxI) maxI = i;
    }
    // A page number past the stored tail adds an empty page. It takes no bytes.
    if (maxI >= span.lens.length) moved = true;
    while (span.lens.length <= maxI) {
      span.offs.push(0);
      span.lens.push(0);
    }
    const idxs = [...pages.keys()].sort((a, b) => a - b);
    for (const i of idxs) {
      const bytes = pages.get(i);
      const old = span.lens[i];
      const off = span.offs[i];
      if (bytes === undefined || old === undefined || off === undefined) {
        return err(Status.DatabaseError);
      }
      const len = bytes.byteLength;

      // Same length overwrites the old offset and leaves the index alone.
      if (len === old) {
        if (len > 0) spots.push({ off, bytes });
        continue;
      }

      // A shorter page keeps its offset. The spare bytes stay in the file.
      if (len < old) {
        span.lens[i] = len;
        if (len > 0) spots.push({ off, bytes });
        moved = true;
        continue;
      }

      // A longer page is appended. Its old bytes remain as a gap.
      if (end > 0xffffffff - len) return err(Status.VarLimitExceeded);
      span.offs[i] = end;
      span.lens[i] = len;
      if (len > 0) spots.push({ off: end, bytes });
      end += len;
      moved = true;
    }
  }

  // A same-length map or order file overwrites its span. A longer one appends.
  const [mapped, mapSt] = placeSpan(spots, end, pack.map, map, colPackMapMax);
  if (mapSt !== Status.Success) return err(mapSt);
  end = mapped.end;
  if (mapped.moved) moved = true;
  const [ordered, ordSt] = placeSpan(
    spots,
    end,
    pack.order,
    order,
    colPackOrderMax,
  );
  if (ordSt !== Status.Success) return err(ordSt);
  end = ordered.end;
  if (ordered.moved) moved = true;

  // No pages yet writes the trailer whole. A stored file patches a changed gen.
  const fresh = pack.cols.length === 0 && pack.end === 0 &&
    pack.map === undefined && pack.order === undefined;
  const nextGen = gen === undefined ? pack.gen : gen;
  const genWrite = gen !== undefined && (gen !== pack.gen || fresh)
    ? gen
    : undefined;
  if (!moved && !(fresh && genWrite !== undefined)) {
    return ok({ kind: "inplace", puts: spots, gen: genWrite });
  }

  const cols = [...spans.values()];
  const [tail, tst] = colPackTail(cols, nextGen, mapped.span, ordered.span);
  if (tst !== Status.Success) return err(tst);
  if (end > 0xffffffff - tail.byteLength) return err(Status.VarLimitExceeded);
  return ok({
    kind: "tail",
    puts: spots,
    indexAt: end,
    tail,
    end: end + tail.byteLength,
  });
}
