// Filenames for named pile files.

import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";

// pileNameMaxLen is the longest pile filename stem, in characters.
export const pileNameMaxLen = 32;

// pilePath is prefix-name.ext, like column-pids.col.
export function pilePath(
  prefix: string,
  name: string,
  ext: string,
): ValStat<string> {
  // A name is a short lowercase token. Anything else is InvalidParam.
  if (name.length < 1 || name.length > pileNameMaxLen) {
    return err(Status.InvalidParam);
  }
  for (let c = 0; c < name.length; c++) {
    const n = name.charCodeAt(c);
    const digit = n >= 48 && n <= 57;
    const lower = n >= 97 && n <= 122;
    if (c === 0 && !lower) return err(Status.InvalidParam);
    if (!digit && !lower) return err(Status.InvalidParam);
  }
  return ok(`${prefix}-${name}.${ext}`);
}
