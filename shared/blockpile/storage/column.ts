// Column files for a pile, one file per head column.

import { encodeStruct } from "../../codec.ts";
import { columnCodec } from "../../codecs/column.ts";
import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { Column } from "../column.ts";
import { IPileStorage } from "./block.ts";

// columnNameMaxLen is the longest column name, in characters.
const columnNameMaxLen = 32;

// columnPath is the filename for name, like column-pids.col.
function columnPath(name: string): ValStat<string> {
  // A name is a short lowercase token. Anything else is InvalidParam.
  if (name.length < 1 || name.length > columnNameMaxLen) {
    return err(Status.InvalidParam);
  }
  for (let c = 0; c < name.length; c++) {
    const n = name.charCodeAt(c);
    const digit = n >= 48 && n <= 57;
    const lower = n >= 97 && n <= 122;
    if (c === 0 && !lower) return err(Status.InvalidParam);
    if (!digit && !lower) return err(Status.InvalidParam);
  }
  return ok(`column-${name}.col`);
}

// saveColumn writes column to the file for name.
export async function saveColumn(
  storage: IPileStorage,
  name: string,
  column: Column,
): Promise<ValStat<void>> {
  const [path, pst] = columnPath(name);
  if (pst !== Status.Success) return err(pst);
  if (path === undefined) return err(Status.InvalidParam);

  // Encode the packed slots, then write those bytes under the name.
  const [bytes, st] = encodeStruct(columnCodec(column.width), column);
  if (st !== Status.Success) return err(st);
  if (bytes === undefined) return err(Status.InvalidMessage);
  return await storage.write(path, bytes);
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
  if (path === undefined) return err(Status.InvalidParam);

  // Read the file.
  const [bytes, st] = await storage.read(path);
  if (st !== Status.Success) return err(st);
  if (bytes === undefined) return err(Status.InvalidMessage);

  // Open the slots. width and blank are not in the file.
  const [column, cst] = Column.open(width, bytes, blank);
  if (cst !== Status.Success) return err(cst);
  if (column === undefined) return err(Status.InvalidMessage);
  return ok(column);
}
