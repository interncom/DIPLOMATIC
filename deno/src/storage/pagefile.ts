// Page file for a Pager. Reads wait, so a walk can pause on this file.

import { Status } from "../../../shared/consts.ts";
import { PageIO } from "../../../shared/blockpile/btree/pager.ts";
import { err, ok, ValStat } from "../../../shared/valstat.ts";

// openPageFile opens path for a pager. A new file is empty until the first flush.
export function openPageFile(path: string): ValStat<PageIO> {
  let fh: Deno.FsFile;
  try {
    fh = Deno.openSync(path, { read: true, write: true, create: true });
  } catch {
    return err(Status.StorageError);
  }
  const io: PageIO = {
    async read(off, len) {
      try {
        fh.seekSync(off, Deno.SeekMode.Start);
        const buf = new Uint8Array(len);
        let got = 0;
        while (got < len) {
          const n = fh.readSync(buf.subarray(got));
          if (n === null) {
            if (got === 0 && off === 0) return err(Status.NotFound);
            return err(Status.StorageError);
          }
          got += n;
        }
        return ok(buf);
      } catch {
        return err(Status.StorageError);
      }
    },

    write(off, bytes) {
      try {
        fh.seekSync(off, Deno.SeekMode.Start);
        let put = 0;
        while (put < bytes.byteLength) {
          const n = fh.writeSync(bytes.subarray(put));
          if (n <= 0) return Status.StorageError;
          put += n;
        }
        return Status.Success;
      } catch {
        return Status.StorageError;
      }
    },

    sync() {
      try {
        fh.syncSync();
        return Status.Success;
      } catch {
        return Status.StorageError;
      }
    },

    close() {
      fh.close();
    },
  };
  return ok(io);
}
