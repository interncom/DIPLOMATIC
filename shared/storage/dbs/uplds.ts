// Uplds stores the upload queue, one pager of its own.

import { hashBytes, Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { BtreeFile, countAll, dropPre } from "../btree/btreefile.ts";
import { emptyVal } from "./indexes.ts";
import { openDb, type PageIO } from "../btree/pager.ts";
import type { PageSeal } from "../btree/pageseal.ts";
import { labelKey, upKey } from "./tabkey.ts";

// Uplds queues message hashes per host. The value is empty.
export class Uplds {
  // constructor wraps the tree file.
  private constructor(private file: BtreeFile) {}

  // create allocates an empty upload tree.
  static async create(io: PageIO, seal: PageSeal): Promise<ValStat<Uplds>> {
    return openDb(io, seal, async (pager) => {
      const [file, st] = await BtreeFile.create(pager);
      if (st !== Status.Success) return err(st);
      return ok(new Uplds(file));
    });
  }

  // open returns the tree flush stored.
  static async open(io: PageIO, seal: PageSeal): Promise<ValStat<Uplds>> {
    return openDb(io, seal, async (pager) => {
      const [file, st] = await BtreeFile.open(pager);
      if (st !== Status.Success) return err(st);
      return ok(new Uplds(file));
    });
  }

  // gen is the commit count flush last wrote.
  gen(): number {
    return this.file.gen();
  }

  // flush writes the root and the commit count, then syncs.
  async flush(): Promise<Status> {
    return await this.file.flush();
  }

  // close releases the pager file.
  close(): void {
    this.file.close();
  }

  // enq queues each hash for host.
  async enq(host: string, hashes: Iterable<Uint8Array>): Promise<Status> {
    for (const hash of hashes) {
      const [key, kst] = upKey(host, hash);
      if (kst !== Status.Success) return kst;
      const st = await this.file.btree().put(key, emptyVal);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  }

  // deq drops each hash for host. A missing hash is success.
  async deq(host: string, hashes: Iterable<Uint8Array>): Promise<Status> {
    for (const hash of hashes) {
      const [key, kst] = upKey(host, hash);
      if (kst !== Status.Success) return kst;
      const st = await this.file.btree().remove(key);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  }

  // list returns the hashes queued for host.
  async list(host: string): Promise<ValStat<Uint8Array[]>> {
    const [pre, pst] = labelKey(host);
    if (pst !== Status.Success) return err(pst);
    const out: Uint8Array[] = [];
    let fail = Status.Success;
    const st = await this.file.btree().scan(pre, async (key) => {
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
  async count(): Promise<ValStat<number>> {
    return await countAll(this.file.btree());
  }

  // drop removes every upload for host.
  async drop(host: string): Promise<Status> {
    const [pre, pst] = labelKey(host);
    if (pst !== Status.Success) return pst;
    return await dropPre(this.file.btree(), pre);
  }

  // wipe drops every queued upload.
  async wipe(): Promise<Status> {
    return await this.file.wipe();
  }
}
