// Dnlds stores the download queue, one pager of its own.

import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { BtreeFile, countAll, dropPre, putCell } from "../btree/btreefile.ts";
import { decodeDn, type DnRow, encodeDn } from "./dnrow.ts";
import { openDb, type PageIO, Pager } from "../btree/pager.ts";
import type { PageSeal } from "../btree/pageseal.ts";
import { spillTake } from "../btree/spill.ts";
import { dnKey, labelKey, readDnKey } from "./tabkey.ts";

// Dnlds queues downloads under host, realm, and seq.
export class Dnlds {
  // constructor wraps the tree file.
  private constructor(private file: BtreeFile, private pager: Pager) {}

  // create allocates an empty download tree.
  static async create(io: PageIO, seal: PageSeal): Promise<ValStat<Dnlds>> {
    return openDb(io, seal, async (pager) => {
      const [file, st] = await BtreeFile.create(pager);
      if (st !== Status.Success) return err(st);
      return ok(new Dnlds(file, pager));
    });
  }

  // open returns the tree flush stored.
  static async open(io: PageIO, seal: PageSeal): Promise<ValStat<Dnlds>> {
    return openDb(io, seal, async (pager) => {
      const [file, st] = await BtreeFile.open(pager);
      if (st !== Status.Success) return err(st);
      return ok(new Dnlds(file, pager));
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

  // put stores one download under host, realm, and seq.
  async put(row: DnRow): Promise<Status> {
    const label = row.label ?? "";
    const index = row.index ?? 0;
    const [key, kst] = dnKey(row.host, label, index, row.seq);
    if (kst !== Status.Success) return kst;
    const [raw, rst] = encodeDn(row);
    if (rst !== Status.Success) return rst;
    return await putCell(this.pager, this.file.btree(), key, raw);
  }

  // del drops seqs for host and realm. Omit label and index for the default realm.
  async del(
    host: string,
    seqs: Iterable<number>,
    label = "",
    index = 0,
  ): Promise<Status> {
    for (const seq of seqs) {
      const [key, kst] = dnKey(host, label, index, seq);
      if (kst !== Status.Success) return kst;
      const st = await this.file.btree().remove(key);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  }

  // list returns every queued download.
  async list(): Promise<ValStat<DnRow[]>> {
    const out: DnRow[] = [];
    let fail = Status.Success;
    const st = await this.file.btree().scan(
      new Uint8Array(0),
      async (key, cell) => {
        const parsed = readDnKey(key);
        if (parsed === undefined) {
          fail = Status.InvalidMessage;
          return false;
        }
        const [raw, rst] = await spillTake(this.pager, cell);
        if (rst !== Status.Success) {
          fail = rst;
          return false;
        }
        const [row, dst] = decodeDn(parsed, raw);
        if (dst !== Status.Success) {
          fail = dst;
          return false;
        }
        out.push(row);
        return true;
      },
    );
    if (st !== Status.Success) return err(st);
    if (fail !== Status.Success) return err(fail);
    return ok(out);
  }

  // count counts every queued download.
  async count(): Promise<ValStat<number>> {
    return await countAll(this.file.btree());
  }

  // drop removes every download for host.
  async drop(host: string): Promise<Status> {
    const [pre, pst] = labelKey(host);
    if (pst !== Status.Success) return pst;
    return await dropPre(this.file.btree(), pre);
  }

  // wipe drops every queued download.
  async wipe(): Promise<Status> {
    return await this.file.wipe();
  }
}
