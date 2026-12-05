// PageSeal turns a plaintext page into the bytes that rest on disk, and back.
// Every database create and open takes one. Replace seal and open to encrypt.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { pageBytes } from "./pager.ts";

// PageSeal is the at-rest boundary for one pager file.
export class PageSeal {
  // seal returns a new buffer holding the at-rest bytes of plain.
  // id is the page index. A cipher binds the page to it. plain is left unchanged.
  seal(id: number, plain: Uint8Array): ValStat<Uint8Array> {
    if (!Number.isInteger(id) || id < 0) return err(Status.InvalidParam);
    if (plain.byteLength !== pageBytes) return err(Status.InvalidMessage);
    const out = new Uint8Array(pageBytes);
    out.set(plain);
    return ok(out);
  }

  // open returns a new buffer holding the plaintext of an at-rest page.
  open(id: number, stored: Uint8Array): ValStat<Uint8Array> {
    if (!Number.isInteger(id) || id < 0) return err(Status.InvalidParam);
    if (stored.byteLength !== pageBytes) return err(Status.InvalidMessage);
    const out = new Uint8Array(pageBytes);
    out.set(stored);
    return ok(out);
  }
}
