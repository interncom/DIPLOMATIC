// Realms stores realm counters, one pager of its own.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
import { BtreeFile, getCell, putCell } from "./btreefile.ts";
import { openDb, type PageIO, Pager } from "./pager.ts";
import { PageSeal } from "./pageseal.ts";
import { decodeRealm, encodeRealm, type RealmRow } from "./realmrow.ts";
import { spillTake } from "./spill.ts";
import { labelKey, readLabel } from "./tabkey.ts";

// Realms maps a realm label to its index and older indexes.
export class Realms {
  // constructor wraps the tree file.
  private constructor(private file: BtreeFile, private pager: Pager) {}

  // create allocates an empty realm tree.
  static create(io: PageIO, seal: PageSeal): ValStat<Realms> {
    return openDb(io, seal, (pager) => {
      const [file, st] = BtreeFile.create(pager);
      if (st !== Status.Success || file === undefined) return err(st);
      return ok(new Realms(file, pager));
    });
  }

  // open returns the tree flush stored.
  static open(io: PageIO, seal: PageSeal): ValStat<Realms> {
    return openDb(io, seal, (pager) => {
      const [file, st] = BtreeFile.open(pager);
      if (st !== Status.Success || file === undefined) return err(st);
      return ok(new Realms(file, pager));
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

  // put stores the counter for label.
  put(row: RealmRow): Status {
    const [key, kst] = labelKey(row.label);
    if (kst !== Status.Success || key === undefined) return kst;
    const [raw, rst] = encodeRealm(row);
    if (rst !== Status.Success || raw === undefined) return rst;
    return putCell(this.pager, this.file.btree(), key, raw);
  }

  // get returns the realm, or undefined when the label is absent.
  get(label: string): ValStat<RealmRow | undefined> {
    const [key, kst] = labelKey(label);
    if (kst !== Status.Success || key === undefined) return err(kst);
    const [raw, st] = getCell(this.pager, this.file.btree(), key);
    if (st !== Status.Success) return err(st);
    if (raw === undefined) return ok(undefined);
    return decodeRealm(label, raw);
  }

  // list returns every realm row.
  list(): ValStat<RealmRow[]> {
    const out: RealmRow[] = [];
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
      const [row, dst] = decodeRealm(label, raw);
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

  // wipe drops every realm row.
  wipe(): Status {
    return this.file.wipe();
  }
}
