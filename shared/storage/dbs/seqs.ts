// Seqs stores host cursors, one pager of its own.

import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { putTime, readTime } from "../btree/bytes.ts";
import { BtreeFile, dropPre } from "../btree/btreefile.ts";
import { openDb, type PageIO } from "../btree/pager.ts";
import type { PageSeal } from "../btree/pageseal.ts";
import { labelKey, readSeq, safe, seqKey, type SeqRow } from "./tabkey.ts";

// Seqs maps a host, realm label, and realm index to lastSeq.
export class Seqs {
  // constructor wraps the tree file.
  private constructor(private file: BtreeFile) {}

  // create allocates an empty cursor tree.
  static async create(io: PageIO, seal: PageSeal): Promise<ValStat<Seqs>> {
    return openDb(io, seal, async (pager) => {
      const [file, st] = await BtreeFile.create(pager);
      if (st !== Status.Success) return err(st);
      return ok(new Seqs(file));
    });
  }

  // open returns the tree flush stored.
  static async open(io: PageIO, seal: PageSeal): Promise<ValStat<Seqs>> {
    return openDb(io, seal, async (pager) => {
      const [file, st] = await BtreeFile.open(pager);
      if (st !== Status.Success) return err(st);
      return ok(new Seqs(file));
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

  // put stores lastSeq for one host realm. It replaces, including a lower seq.
  async put(
    host: string,
    label: string,
    index: number,
    lastSeq: number,
  ): Promise<Status> {
    const [key, kst] = seqKey(host, label, index);
    if (kst !== Status.Success) return kst;
    if (!safe(lastSeq)) return Status.InvalidParam;
    const val = new Uint8Array(8);
    putTime(val, 0, lastSeq);
    return await this.file.btree().put(key, val);
  }

  // get returns lastSeq, or undefined when that cursor is absent.
  async get(
    host: string,
    label: string,
    index: number,
  ): Promise<ValStat<number | undefined>> {
    const [key, kst] = seqKey(host, label, index);
    if (kst !== Status.Success) return err(kst);
    const [val, st] = await this.file.btree().get(key);
    if (st !== Status.Success) return err(st);
    if (val === undefined) return ok(undefined);
    if (val.byteLength !== 8) return err(Status.InvalidMessage);
    return ok(readTime(val, 0));
  }

  // list returns every cursor for host.
  async list(host: string): Promise<ValStat<SeqRow[]>> {
    const [pre, pst] = labelKey(host);
    if (pst !== Status.Success) return err(pst);
    const out: SeqRow[] = [];
    let fail = Status.Success;
    const st = await this.file.btree().scan(pre, async (key, val) => {
      const row = readSeq(host, pre.byteLength, key, val);
      if (row === undefined) {
        fail = Status.InvalidMessage;
        return false;
      }
      out.push(row);
      return true;
    });
    if (st !== Status.Success) return err(st);
    if (fail !== Status.Success) return err(fail);
    return ok(out);
  }

  // has reports whether host has any cursor row.
  async has(host: string): Promise<ValStat<boolean>> {
    const [pre, pst] = labelKey(host);
    if (pst !== Status.Success) return err(pst);
    let found = false;
    const st = await this.file.btree().scan(pre, async () => {
      found = true;
      return false;
    });
    if (st !== Status.Success) return err(st);
    return ok(found);
  }

  // drop removes every cursor for host.
  async drop(host: string): Promise<Status> {
    const [pre, pst] = labelKey(host);
    if (pst !== Status.Success) return pst;
    return await dropPre(this.file.btree(), pre);
  }

  // wipe drops every cursor.
  async wipe(): Promise<Status> {
    return await this.file.wipe();
  }
}
