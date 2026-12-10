// Realms stores realm counters, one pager of its own.

import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { BtreeFile, getCell, putCell } from "../btree/btreefile.ts";
import { openDb, type PageIO, Pager } from "../btree/pager.ts";
import type { PageSeal } from "../btree/pageseal.ts";
import { decodeRealm, encodeRealm, type RealmRow } from "./realmrow.ts";
import { spillTake } from "../btree/spill.ts";
import { labelKey, readLabel } from "./tabkey.ts";

// Realms maps a realm label to its index and older indexes.
export class Realms {
  // constructor wraps the tree file.
  private constructor(private file: BtreeFile, private pager: Pager) {}

  // create allocates an empty realm tree.
  static async create(io: PageIO, seal: PageSeal): Promise<ValStat<Realms>> {
    return openDb(io, seal, async (pager) => {
      const [file, st] = await BtreeFile.create(pager);
      if (st !== Status.Success) return err(st);
      return ok(new Realms(file, pager));
    });
  }

  // open returns the tree flush stored.
  static async open(io: PageIO, seal: PageSeal): Promise<ValStat<Realms>> {
    return openDb(io, seal, async (pager) => {
      const [file, st] = await BtreeFile.open(pager);
      if (st !== Status.Success) return err(st);
      return ok(new Realms(file, pager));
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

  // put stores the counter for label.
  async put(row: RealmRow): Promise<Status> {
    const [key, kst] = labelKey(row.label);
    if (kst !== Status.Success) return kst;
    const [raw, rst] = encodeRealm(row);
    if (rst !== Status.Success) return rst;
    return await putCell(this.pager, this.file.btree(), key, raw);
  }

  // get returns the realm, or undefined when the label is absent.
  async get(label: string): Promise<ValStat<RealmRow | undefined>> {
    const [key, kst] = labelKey(label);
    if (kst !== Status.Success) return err(kst);
    const [raw, st] = await getCell(this.pager, this.file.btree(), key);
    if (st !== Status.Success) return err(st);
    if (raw === undefined) return ok(undefined);
    return decodeRealm(label, raw);
  }

  // list returns every realm row.
  async list(): Promise<ValStat<RealmRow[]>> {
    const out: RealmRow[] = [];
    let fail = Status.Success;
    const st = await this.file.btree().scan(
      new Uint8Array(0),
      async (key, cell) => {
        const label = readLabel(key);
        if (label === undefined) {
          fail = Status.InvalidMessage;
          return false;
        }
        const [raw, rst] = await spillTake(this.pager, cell);
        if (rst !== Status.Success) {
          fail = rst;
          return false;
        }
        const [row, dst] = decodeRealm(label, raw);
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

  // wipe drops every realm row.
  async wipe(): Promise<Status> {
    return await this.file.wipe();
  }
}
