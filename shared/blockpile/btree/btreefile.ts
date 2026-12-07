// BtreeFile is one B+ tree in its own pager. The meta is the root, then the commit count.

import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { putU32, readU32 } from "./bytes.ts";
import { Btree } from "./btree.ts";
import { Pager } from "./pager.ts";
import { spillPut, spillTake } from "./spill.ts";

const rootOff = 0;

// fileGenOff is the commit count in a one-tree file, after the root.
export const fileGenOff = 4;

// BtreeFile opens, flushes, and replaces the single tree in a pager.
export class BtreeFile {
  // constructor holds the tree flush last stored. commit is that flush's count.
  private constructor(
    private pager: Pager,
    private tree: Btree,
    private commit: number,
  ) {}

  // create allocates an empty tree.
  static async create(pager: Pager): Promise<ValStat<BtreeFile>> {
    const [tree, st] = await Btree.create(pager);
    if (st !== Status.Success) return err(st);
    if (tree === undefined) return err(Status.DatabaseError);
    return ok(new BtreeFile(pager, tree, 0));
  }

  // open returns the tree flush stored. A root of 0 is InvalidMessage.
  static open(pager: Pager): ValStat<BtreeFile> {
    const meta = pager.meta();
    if (meta === undefined || meta.byteLength < fileGenOff + 4) {
      return err(Status.InvalidMessage);
    }
    const root = readU32(meta, rootOff);
    if (root === 0 || root >= pager.count) return err(Status.InvalidMessage);
    return ok(
      new BtreeFile(pager, Btree.open(pager, root), readU32(meta, fileGenOff)),
    );
  }

  // btree is the tree this file holds.
  btree(): Btree {
    return this.tree;
  }

  // gen is the commit count flush last wrote. The first flush stores 1.
  gen(): number {
    return this.commit;
  }

  // flush writes the root and the commit count, then syncs.
  async flush(): Promise<Status> {
    // An unchanged tree stays as it is.
    if (this.pager.clean()) return Status.Success;
    const meta = this.pager.meta();
    if (meta === undefined) return Status.DatabaseError;
    const gen = this.commit + 1;
    if (gen > 0xffffffff) return Status.DatabaseError;
    putU32(meta, rootOff, this.tree.root);
    putU32(meta, fileGenOff, gen);
    this.pager.dirty(0);
    const st = await this.pager.flush();
    if (st !== Status.Success) return st;
    this.commit = gen;
    return Status.Success;
  }

  // close releases the pager file. flush first to keep dirty pages.
  close(): void {
    this.pager.close();
  }

  // wipe replaces the tree with an empty one. Old pages stay allocated.
  async wipe(): Promise<Status> {
    const [tree, st] = await Btree.create(this.pager);
    if (st !== Status.Success) return st;
    if (tree === undefined) return Status.DatabaseError;
    this.tree = tree;
    return Status.Success;
  }
}

// putCell writes raw as a spill cell under key.
export async function putCell(
  pager: Pager,
  tree: Btree,
  key: Uint8Array,
  raw: Uint8Array,
): Promise<Status> {
  const [cell, st] = await spillPut(pager, raw, key.byteLength);
  if (st !== Status.Success) return st;
  if (cell === undefined) return Status.DatabaseError;
  return tree.put(key, cell);
}

// getCell reads a spill cell. Undefined means the key is absent.
export async function getCell(
  pager: Pager,
  tree: Btree,
  key: Uint8Array,
): Promise<ValStat<Uint8Array | undefined>> {
  const [cell, st] = await tree.get(key);
  if (st !== Status.Success) return err(st);
  if (cell === undefined) return ok(undefined);
  return spillTake(pager, cell);
}

// dropPre removes every key that starts with pre.
export async function dropPre(
  tree: Btree,
  pre: Uint8Array,
): Promise<Status> {
  const keys: Uint8Array[] = [];
  const st = await tree.scan(pre, (key) => {
    keys.push(key.slice());
    return true;
  });
  if (st !== Status.Success) return st;
  for (const key of keys) {
    const rst = await tree.remove(key);
    if (rst !== Status.Success) return rst;
  }
  return Status.Success;
}

// countAll counts every key in tree.
export async function countAll(tree: Btree): Promise<ValStat<number>> {
  let n = 0;
  const st = await tree.scan(new Uint8Array(0), () => {
    n++;
    return true;
  });
  if (st !== Status.Success) return err(st);
  return ok(n);
}
