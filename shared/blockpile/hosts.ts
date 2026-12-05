// Hosts stores linked hosts, one pager of its own.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { BtreeFile, getCell, putCell } from "./btreefile.ts";
import { decodeHost, encodeHost, type HostRow } from "./hostrow.ts";
import { openDb, type PageIO, Pager } from "./pager.ts";
import { PageSeal } from "./pageseal.ts";
import { spillTake } from "./spill.ts";
import { labelKey, readLabel } from "./tabkey.ts";

// Hosts maps a host label to its row.
export class Hosts {
  // constructor wraps the tree file.
  private constructor(private file: BtreeFile, private pager: Pager) {}

  // create allocates an empty host tree.
  static create(io: PageIO, seal: PageSeal): ValStat<Hosts> {
    return openDb(io, seal, (pager) => {
      const [file, st] = BtreeFile.create(pager);
      if (st !== Status.Success || file === undefined) return err(st);
      return ok(new Hosts(file, pager));
    });
  }

  // open returns the tree flush stored.
  static open(io: PageIO, seal: PageSeal): ValStat<Hosts> {
    return openDb(io, seal, (pager) => {
      const [file, st] = BtreeFile.open(pager);
      if (st !== Status.Success || file === undefined) return err(st);
      return ok(new Hosts(file, pager));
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

  // put stores row under its label.
  put(row: HostRow): Status {
    const [key, kst] = labelKey(row.label);
    if (kst !== Status.Success || key === undefined) return kst;
    const [raw, rst] = encodeHost(row);
    if (rst !== Status.Success || raw === undefined) return rst;
    return putCell(this.pager, this.file.btree(), key, raw);
  }

  // get returns the host, or undefined when the label is absent.
  get(label: string): ValStat<HostRow | undefined> {
    const [key, kst] = labelKey(label);
    if (kst !== Status.Success || key === undefined) return err(kst);
    const [raw, st] = getCell(this.pager, this.file.btree(), key);
    if (st !== Status.Success) return err(st);
    if (raw === undefined) return ok(undefined);
    return decodeHost(label, raw);
  }

  // del removes the host. Cursors and queues live in their own pagers.
  del(label: string): Status {
    const [key, kst] = labelKey(label);
    if (kst !== Status.Success || key === undefined) return kst;
    return this.file.btree().remove(key);
  }

  // list returns every host row.
  list(): ValStat<HostRow[]> {
    const out: HostRow[] = [];
    let fail = Status.Success;
    const st = this.file.btree().scan(new Uint8Array(0), (key, cell) => {
      const label = readLabel(key);
      if (label === undefined) {
        fail = Status.InvalidMessage;
        return false;
      }
      const [raw, rst] = spillTake(this.pager, cell);
      if (rst !== Status.Success || raw === undefined) {
        fail = rst;
        return false;
      }
      const [row, dst] = decodeHost(label, raw);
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

  // wipe drops every host.
  wipe(): Status {
    return this.file.wipe();
  }
}
