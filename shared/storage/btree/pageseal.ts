// PageSeal turns a plaintext page into the bytes that rest on disk, and back.
// Every database create and open takes one.

import { Status } from "../../consts.ts";
import { err, ok, type ValStat } from "../../valstat.ts";
import { overflowMax } from "./overflow.ts";
import { pageBytes } from "./pager.ts";

// PageSeal is the at-rest boundary for one pager file.
export interface PageSeal {
  // plainBytes is the cache length of a normal page. An overflow page may be longer.
  readonly plainBytes: number;

  // seal returns the stored page. plain is left unchanged.
  seal(id: number, plain: Uint8Array): ValStat<Uint8Array>;

  // open returns the cache page.
  open(id: number, stored: Uint8Array): ValStat<Uint8Array>;
}

// plainSeal leaves pages unchanged. An overflow page may be any positive length.
export const plainSeal: PageSeal = {
  plainBytes: pageBytes,

  seal(id, plain) {
    if (!Number.isInteger(id) || id < 0) return err(Status.InvalidParam);
    if (plain.byteLength < 1 || plain.byteLength > overflowMax) {
      return err(Status.InvalidMessage);
    }
    return ok(plain);
  },

  open(id, stored) {
    if (!Number.isInteger(id) || id < 0) return err(Status.InvalidParam);
    if (stored.byteLength < 1 || stored.byteLength > overflowMax) {
      return err(Status.InvalidMessage);
    }
    return ok(stored);
  },
};
