// Column files for a pile, one file per head column.

import { Decoder, encodeStruct, ICodecStruct } from "../../codec.ts";
import { columnCodec as slotCodec } from "../../codecs/column.ts";
import { Status } from "../../consts.ts";
import { err, ValStat } from "../../valstat.ts";
import { Column } from "../column.ts";
import { IPileStorage } from "./block.ts";
import { pilePath } from "./name.ts";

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
