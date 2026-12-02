// Block paths for a pile. One path names one body block.

import { Decoder, encodeStruct, ICodecStruct } from "../../codec.ts";
import { blockCodec as bodyCodec } from "../../codecs/block.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { Block } from "../block.ts";
import { tagMapEntMaxNum } from "../consts.ts";

// PileFile is one path and the bytes stored there.
export type PileFile = [string, Uint8Array];

// IPileStorage reads and writes pile bytes at a filepath.
export interface IPileStorage {
  // write stores bytes at path. A filesystem failure is StorageError.
  write(path: string, bytes: Uint8Array): Promise<ValStat<void>>;

  // read returns bytes the caller may keep. A missing file is NotFound.
  read(path: string): Promise<ValStat<Uint8Array>>;

  // writeMany stores every file in one transaction. An empty list is Success.
  writeMany(files: readonly PileFile[]): Promise<ValStat<void>>;

  // readMany reads every path in one transaction. Each slot is that path.
  readMany(paths: readonly string[]): Promise<ValStat<Uint8Array>[]>;
}

// writeEach stores files through write, in order. The first failure stops it.
export async function writeEach(
  storage: IPileStorage,
  files: readonly PileFile[],
): Promise<ValStat<void>> {
  for (const [path, bytes] of files) {
    const [, st] = await storage.write(path, bytes);
    if (st !== Status.Success) return err(st);
  }
  return ok(undefined);
}

// readEach reads paths through read, in order. Each slot keeps that read's status.
export async function readEach(
  storage: IPileStorage,
  paths: readonly string[],
): Promise<ValStat<Uint8Array>[]> {
  const out: ValStat<Uint8Array>[] = [];
  for (const path of paths) out.push(await storage.read(path));
  return out;
}

const body = bodyCodec();

// blockCodec reads and writes one body-block file.
export const blockCodec: ICodecStruct<Block> = {
  encode(enc, block) {
    return body.encode(enc, block);
  },

  decode(dec) {
    const [block, st] = body.decode(dec);
    if (st !== Status.Success) return err(st);

    // Bytes after the block are ExtraBodyContent.
    if (!dec.done()) return err(Status.ExtraBodyContent);
    return ok(block);
  },
};

// blockNameWidth is the digits in a block filename, as in block00000001.blk.
const blockNameWidth = 8;

// blockPath is the filename for block index i.
export function blockPath(i: number): string {
  return `block${i.toString().padStart(blockNameWidth, "0")}.blk`;
}

// blockFilePath is the filename for index i. Past the ent cap is OutOfBounds.
export function blockFilePath(i: number): ValStat<string> {
  if (!Number.isInteger(i) || i < 0 || i >= tagMapEntMaxNum) {
    return err(Status.OutOfBounds);
  }
  return ok(blockPath(i));
}

// blockIndex reads a block filename's index, or undefined if it does not match.
export function blockIndex(path: string): number | undefined {
  const head = "block";
  const tail = ".blk";
  if (!path.startsWith(head) || !path.endsWith(tail)) return undefined;
  const digits = path.slice(head.length, path.length - tail.length);
  if (digits.length !== blockNameWidth) return undefined;

  // Accept only digits, so the index is the filename's number.
  for (let c = 0; c < digits.length; c++) {
    const n = digits.charCodeAt(c);
    if (n < 48 || n > 57) return undefined;
  }
  return Number(digits);
}

// saveBlock writes block to the file for index i.
export async function saveBlock(
  storage: IPileStorage,
  i: number,
  block: Block,
): Promise<ValStat<void>> {
  const [path, pst] = blockFilePath(i);
  if (pst !== Status.Success) return err(pst);
  const [bytes, st] = encodeStruct(blockCodec, block);
  if (st !== Status.Success) return err(st);
  return storage.write(path, bytes);
}

// loadBlock reads path and returns that file's block index and block.
export async function loadBlock(
  storage: IPileStorage,
  path: string,
): Promise<ValStat<[number, Block]>> {
  // The index is the number in the filename. Past the ent cap is OutOfBounds.
  const i = blockIndex(path);
  if (i === undefined) return err(Status.InvalidParam);
  if (i >= tagMapEntMaxNum) return err(Status.OutOfBounds);

  // Read the file and open the block. soft is not in the file.
  const [bytes, st] = await storage.read(path);
  if (st !== Status.Success) return err(st);
  const [block, bst] = new Decoder(bytes).readStruct(blockCodec);
  if (bst !== Status.Success) return err(bst);
  return ok([i, block]);
}
