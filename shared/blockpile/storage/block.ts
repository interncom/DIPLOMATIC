// Block files for a pile, one file per body block.

import { Decoder, encodeStruct } from "../../codec.ts";
import { blockCodec } from "../../codecs/block.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { Block } from "../block.ts";
import { tagMapEntMaxNum } from "../consts.ts";

// IPileStorage reads and writes pile bytes at a filepath.
export interface IPileStorage {
  // write stores bytes at path. A filesystem failure is StorageError.
  write(path: string, bytes: Uint8Array): Promise<ValStat<void>>;

  // read returns bytes the caller may keep. A missing file is NotFound.
  read(path: string): Promise<ValStat<Uint8Array>>;
}

// blockNameWidth is the digits in a block filename, as in block00000001.blk.
const blockNameWidth = 8;

// blockPath is the filename for block index i.
export function blockPath(i: number): string {
  return `block${i.toString().padStart(blockNameWidth, "0")}.blk`;
}

// blockIndex reads a block filename's index, or undefined if it does not match.
function blockIndex(path: string): number | undefined {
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
  // A bad index, or one past the ent cap, is OutOfBounds.
  if (!Number.isInteger(i) || i < 0 || i >= tagMapEntMaxNum) {
    return err(Status.OutOfBounds);
  }

  // Encode the block, then write those bytes under its index.
  const [bytes, st] = encodeStruct(blockCodec(), block);
  if (st !== Status.Success) return err(st);
  if (bytes === undefined) return err(Status.InvalidMessage);
  return await storage.write(blockPath(i), bytes);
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

  // Read the file.
  const [bytes, st] = await storage.read(path);
  if (st !== Status.Success) return err(st);
  if (bytes === undefined) return err(Status.InvalidMessage);

  // Open the block. soft is not in the file, so the default cap applies.
  const dec = new Decoder(bytes);
  const [block, bst] = dec.readStruct(blockCodec());
  if (bst !== Status.Success) return err(bst);
  if (block === undefined) return err(Status.InvalidMessage);
  if (!dec.done()) return err(Status.ExtraBodyContent);
  return ok([i, block]);
}
