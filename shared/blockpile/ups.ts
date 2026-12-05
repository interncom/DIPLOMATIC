// Ups stores the upload queue, one pager of its own.

import { hashBytes, Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { BtreeFile, countAll, dropPre } from "./btreefile.ts";
import { emptyVal } from "./indexes.ts";
import { openDb, type PageIO } from "./pager.ts";
import { PageSeal } from "./pageseal.ts";
import { labelKey, upKey } from "./tabkey.ts";

// Ups queues message hashes per host. The value is empty.
export class Ups {
  // constructor wraps the tree file.
  private constructor(private file: BtreeFile) {}

  // create allocates an empty upload tree.
  static create(io: PageIO, seal: PageSeal): ValStat<Ups> {
    return openDb(io, seal, (pager) => {
      const [file, st] = BtreeFile.create(pager);
      if (st !== Status.Success || file === undefined) return err(st);
      return ok(new Ups(file));
    });
  }

  // open returns the tree flush stored.
  static open(io: PageIO, seal: PageSeal): ValStat<Ups> {
    return openDb(io, seal, (pager) => {
      const [file, st] = BtreeFile.open(pager);
      if (st !== Status.Success || file === undefined) return err(st);
      return ok(new Ups(file));
    });
  }

  // gen is the commit count flush last wrote.
  gen(): number {
    return this.file.gen();
  }

  // flush writes the root and the commit count, then syncs.
  flush(): Status {
    return this.file.flush();
  }

  // close releases the pager file.
  close(): void {
    this.file.close();
  }

  // enq queues each hash for host.
  enq(host: string, hashes: Iterable<Uint8Array>): Status {
    for (const hash of hashes) {
      const [key, kst] = upKey(host, hash);
      if (kst !== Status.Success || key === undefined) return kst;
      const st = this.file.btree().put(key, emptyVal);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  }

  // deq drops each hash for host. A missing hash is success.
  deq(host: string, hashes: Iterable<Uint8Array>): Status {
    for (const hash of hashes) {
      const [key, kst] = upKey(host, hash);
      if (kst !== Status.Success || key === undefined) return kst;
      const st = this.file.btree().remove(key);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  }

  // list returns the hashes queued for host.
  list(host: string): ValStat<Uint8Array[]> {
    const [pre, pst] = labelKey(host);
    if (pst !== Status.Success || pre === undefined) return err(pst);
    const out: Uint8Array[] = [];
    let fail = Status.Success;
    const st = this.file.btree().scan(pre, (key) => {
      if (key.byteLength !== pre.byteLength + hashBytes) {
        fail = Status.InvalidMessage;
        return false;
      }
      out.push(key.subarray(pre.byteLength).slice());
      return true;
    });
    if (st !== Status.Success) return err(st);
    if (fail !== Status.Success) return err(fail);
    return ok(out);
  }

  // count counts every queued upload.
  count(): ValStat<number> {
    return countAll(this.file.btree());
  }

  // drop removes every upload for host.
  drop(host: string): Status {
    const [pre, pst] = labelKey(host);
    if (pst !== Status.Success || pre === undefined) return pst;
    return dropPre(this.file.btree(), pre);
  }

  // wipe drops every queued upload.
  wipe(): Status {
    return this.file.wipe();
  }
}
