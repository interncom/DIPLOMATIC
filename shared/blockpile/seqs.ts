// Seqs stores host cursors, one pager of its own.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { putTime, readTime } from "./bytes.ts";
import { BtreeFile, dropPre } from "./btreefile.ts";
import { openDb, type PageIO } from "./pager.ts";
import { PageSeal } from "./pageseal.ts";
import { labelKey, readSeq, safe, seqKey, type SeqRow } from "./tabkey.ts";

// Seqs maps a host, realm label, and realm index to lastSeq.
export class Seqs {
  // constructor wraps the tree file.
  private constructor(private file: BtreeFile) {}

  // create allocates an empty cursor tree.
  static create(io: PageIO, seal: PageSeal): ValStat<Seqs> {
    return openDb(io, seal, (pager) => {
      const [file, st] = BtreeFile.create(pager);
      if (st !== Status.Success || file === undefined) return err(st);
      return ok(new Seqs(file));
    });
  }

  // open returns the tree flush stored.
  static open(io: PageIO, seal: PageSeal): ValStat<Seqs> {
    return openDb(io, seal, (pager) => {
      const [file, st] = BtreeFile.open(pager);
      if (st !== Status.Success || file === undefined) return err(st);
      return ok(new Seqs(file));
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

  // put stores lastSeq for one host realm. It replaces, including a lower seq.
  put(host: string, label: string, index: number, lastSeq: number): Status {
    const [key, kst] = seqKey(host, label, index);
    if (kst !== Status.Success || key === undefined) return kst;
    if (!safe(lastSeq)) return Status.InvalidParam;
    const val = new Uint8Array(8);
    putTime(val, 0, lastSeq);
    return this.file.btree().put(key, val);
  }

  // get returns lastSeq, or undefined when that cursor is absent.
  get(host: string, label: string, index: number): ValStat<number | undefined> {
    const [key, kst] = seqKey(host, label, index);
    if (kst !== Status.Success || key === undefined) return err(kst);
    const [val, st] = this.file.btree().get(key);
    if (st !== Status.Success) return err(st);
    if (val === undefined) return ok(undefined);
    if (val.byteLength !== 8) return err(Status.InvalidMessage);
    return ok(readTime(val, 0));
  }

  // list returns every cursor for host.
  list(host: string): ValStat<SeqRow[]> {
    const [pre, pst] = labelKey(host);
    if (pst !== Status.Success || pre === undefined) return err(pst);
    const out: SeqRow[] = [];
    let fail = Status.Success;
    const st = this.file.btree().scan(pre, (key, val) => {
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
  has(host: string): ValStat<boolean> {
    const [pre, pst] = labelKey(host);
    if (pst !== Status.Success || pre === undefined) return err(pst);
    let found = false;
    const st = this.file.btree().scan(pre, () => {
      found = true;
      return false;
    });
    if (st !== Status.Success) return err(st);
    return ok(found);
  }

  // drop removes every cursor for host.
  drop(host: string): Status {
    const [pre, pst] = labelKey(host);
    if (pst !== Status.Success || pre === undefined) return pst;
    return dropPre(this.file.btree(), pre);
  }

  // wipe drops every cursor.
  wipe(): Status {
    return this.file.wipe();
  }
}
