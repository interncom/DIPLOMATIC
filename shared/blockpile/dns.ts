// Dns stores the download queue, one pager of its own.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { BtreeFile, countAll, dropPre, putCell } from "./btreefile.ts";
import { decodeDn, type DnRow, encodeDn } from "./dnrow.ts";
import { openDb, type PageIO, Pager } from "./pager.ts";
import { PageSeal } from "./pageseal.ts";
import { spillTake } from "./spill.ts";
import { dnKey, labelKey, readDnKey } from "./tabkey.ts";

// Dns queues downloads under host, realm, and seq.
export class Dns {
  // constructor wraps the tree file.
  private constructor(private file: BtreeFile, private pager: Pager) {}

  // create allocates an empty download tree.
  static create(io: PageIO, seal: PageSeal): ValStat<Dns> {
    return openDb(io, seal, (pager) => {
      const [file, st] = BtreeFile.create(pager);
      if (st !== Status.Success || file === undefined) return err(st);
      return ok(new Dns(file, pager));
    });
  }

  // open returns the tree flush stored.
  static open(io: PageIO, seal: PageSeal): ValStat<Dns> {
    return openDb(io, seal, (pager) => {
      const [file, st] = BtreeFile.open(pager);
      if (st !== Status.Success || file === undefined) return err(st);
      return ok(new Dns(file, pager));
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

  // put stores one download under host, realm, and seq.
  put(row: DnRow): Status {
    const label = row.label ?? "";
    const index = row.index ?? 0;
    const [key, kst] = dnKey(row.host, label, index, row.seq);
    if (kst !== Status.Success || key === undefined) return kst;
    const [raw, rst] = encodeDn(row);
    if (rst !== Status.Success || raw === undefined) return rst;
    return putCell(this.pager, this.file.btree(), key, raw);
  }

  // del drops seqs for host and realm. Omit label and index for the default realm.
  del(host: string, seqs: Iterable<number>, label = "", index = 0): Status {
    for (const seq of seqs) {
      const [key, kst] = dnKey(host, label, index, seq);
      if (kst !== Status.Success || key === undefined) return kst;
      const st = this.file.btree().remove(key);
      if (st !== Status.Success) return st;
    }
    return Status.Success;
  }

  // list returns every queued download.
  list(): ValStat<DnRow[]> {
    const out: DnRow[] = [];
    let fail = Status.Success;
    const st = this.file.btree().scan(new Uint8Array(0), (key, cell) => {
      const parsed = readDnKey(key);
      if (parsed === undefined) {
        fail = Status.InvalidMessage;
        return false;
      }
      const [raw, rst] = spillTake(this.pager, cell);
      if (rst !== Status.Success || raw === undefined) {
        fail = rst;
        return false;
      }
      const [row, dst] = decodeDn(parsed, raw);
      if (dst !== Status.Success || row === undefined) {
        fail = dst;
        return false;
      }
      out.push(row);
      return true;
    });
    if (st !== Status.Success) return err(st);
    if (fail !== Status.Success) return err(fail);
    return ok(out);
  }

  // count counts every queued download.
  count(): ValStat<number> {
    return countAll(this.file.btree());
  }

  // drop removes every download for host.
  drop(host: string): Status {
    const [pre, pst] = labelKey(host);
    if (pst !== Status.Success || pre === undefined) return pst;
    return dropPre(this.file.btree(), pre);
  }

  // wipe drops every queued download.
  wipe(): Status {
    return this.file.wipe();
  }
}
