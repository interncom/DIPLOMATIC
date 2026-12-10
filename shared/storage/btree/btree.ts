// Btree is a B+ tree of byte keys stored in pager pages.

import { Status } from "../../consts.ts";
import { err, ok, ValStat } from "../../valstat.ts";
import { putU32 } from "./bytes.ts";
import {
  childAt,
  cmp,
  compact,
  descend,
  dropSlot,
  hasPrefix,
  headBytes,
  idBytes,
  init,
  insertCell,
  keyAt,
  lower,
  nOf,
  place,
  prevOf,
  replace,
  setN,
  sideOf,
  valAt,
} from "./btreenode.ts";
import { Pager } from "./pager.ts";

// kindLeaf is a page of keys and values. kindBranch is a page of separators.
const kindLeaf = 1;
const kindBranch = 2;

// maxKey is the longest key, in bytes.
const maxKey = 1024;

// usableOf is the bytes a node's cells may occupy.
function usableOf(page: Uint8Array): number {
  return page.byteLength - headBytes;
}

// Split is a separator pushed to the parent, and the new right page.
type Split = { sep: Uint8Array; right: number };

// cellGap is the bytes one cell takes, including its slot.
function cellGap(key: Uint8Array, val: Uint8Array): number {
  return 6 + key.byteLength + val.byteLength;
}

// usedGap sums cells from, inclusive, through to, exclusive.
function usedGap(page: Uint8Array, from: number, to: number): number {
  let n = 0;
  for (let i = from; i < to; i++) {
    n += cellGap(keyAt(page, i), valAt(page, i));
  }
  return n;
}

// Btree maps a byte key to a byte value. Keys are ordered lexicographically.
export class Btree {
  #pager: Pager;
  #root: number;

  // constructor opens the tree rooted at root. create allocates that page.
  private constructor(pager: Pager, root: number) {
    this.#pager = pager;
    this.#root = root;
  }

  // create allocates an empty leaf and returns the tree rooted there.
  static async create(pager: Pager): Promise<ValStat<Btree>> {
    const id = pager.alloc();
    const [page, st] = await pager.page(id);
    if (st !== Status.Success) return err(st);
    init(page, kindLeaf, 0);
    pager.dirty(id);
    return ok(new Btree(pager, id));
  }

  // open returns the tree rooted at root.
  static open(pager: Pager, root: number): Btree {
    return new Btree(pager, root);
  }

  // root is the page id of the root. It changes when the root splits.
  get root(): number {
    return this.#root;
  }

  // get returns the value for key, or undefined when the key is absent.
  // A cached path is not a promise.
  get(
    key: Uint8Array,
  ):
    | ValStat<Uint8Array | undefined>
    | Promise<ValStat<Uint8Array | undefined>> {
    return this.#get(this.#root, key);
  }

  // remove drops key. An empty leaf returns to alloc. A missing key is success.
  async remove(key: Uint8Array): Promise<Status> {
    const [drop, st] = await this.#del(this.#root, key);
    if (st !== Status.Success) return st;
    if (drop !== 0) return Status.DatabaseError;
    return Status.Success;
  }

  // put inserts key or replaces its value. edge splits a full leaf at key.
  async put(
    key: Uint8Array,
    val: Uint8Array,
    edge = false,
  ): Promise<Status> {
    if (key.byteLength > maxKey) return Status.VarLimitExceeded;
    if (cellGap(key, val) > this.#pager.plainBytes - headBytes) {
      return Status.VarLimitExceeded;
    }
    const [ups, st] = await this.#ins(this.#root, key, val, edge);
    if (st !== Status.Success) return st;
    return this.#lift(ups);
  }

  // scan visits keys from the first key >= prefix, while the key has that prefix.
  // fn returns false to stop. key and val alias the page until fn returns.
  // A finished leaf is released.
  async scan(
    prefix: Uint8Array,
    fn: (key: Uint8Array, val: Uint8Array) => boolean | Promise<boolean>,
  ): Promise<Status> {
    const sought = this.#seek(this.#root, prefix);
    const [found, st] = sought instanceof Promise ? await sought : sought;
    if (st !== Status.Success) return st;
    if (found === undefined) return Status.DatabaseError;
    let id = found[0];
    let i = found[1];
    while (id !== 0) {
      const got = this.#pager.page(id);
      const [page, pst] = got instanceof Promise ? await got : got;
      if (pst !== Status.Success) return pst;
      if (page === undefined || (page[0] ?? 0) !== kindLeaf) {
        return Status.DatabaseError;
      }
      const n = nOf(page);
      while (i < n) {
        const key = keyAt(page, i);
        if (!hasPrefix(key, prefix)) {
          this.#pager.release(id);
          return Status.Success;
        }
        const go = fn(key, valAt(page, i));
        if (!(go instanceof Promise ? await go : go)) {
          this.#pager.release(id);
          return Status.Success;
        }
        i++;
      }
      const next = sideOf(page);
      if (next !== 0) this.#pager.page(next);
      this.#pager.release(id);
      id = next;
      i = 0;
    }
    return Status.Success;
  }

  // rscan visits keys with prefix backward, from the last key before end.
  // A finished leaf is released.
  async rscan(
    prefix: Uint8Array,
    end: Uint8Array,
    fn: (key: Uint8Array, val: Uint8Array) => boolean | Promise<boolean>,
  ): Promise<Status> {
    const sought = this.#seek(this.#root, end);
    const [found, st] = sought instanceof Promise ? await sought : sought;
    if (st !== Status.Success) return st;
    if (found === undefined) return Status.DatabaseError;
    let id = found[0];
    const firstGot = this.#pager.page(id);
    const [first, fst] = firstGot instanceof Promise
      ? await firstGot
      : firstGot;
    if (fst !== Status.Success) return fst;
    if (first === undefined) return Status.DatabaseError;
    let page = first;
    let i = found[1];

    // The slot is the first key >= end. Start on the key before it.
    if (i === 0) {
      const prev = prevOf(page);
      if (prev !== 0) this.#pager.page(prev);
      this.#pager.release(id);
      if (prev === 0) return Status.Success;
      id = prev;
      const olderGot = this.#pager.page(id);
      const [older, pst] = olderGot instanceof Promise
        ? await olderGot
        : olderGot;
      if (pst !== Status.Success) return pst;
      if (older === undefined) return Status.DatabaseError;
      page = older;
      i = nOf(page);
    }
    while (id !== 0) {
      while (i > 0) {
        i--;
        const key = keyAt(page, i);
        if (!hasPrefix(key, prefix)) {
          this.#pager.release(id);
          return Status.Success;
        }
        const go = fn(key, valAt(page, i));
        if (!(go instanceof Promise ? await go : go)) {
          this.#pager.release(id);
          return Status.Success;
        }
      }
      const prev = prevOf(page);
      if (prev !== 0) this.#pager.page(prev);
      this.#pager.release(id);
      if (prev === 0) return Status.Success;
      id = prev;
      const olderGot = this.#pager.page(id);
      const [older, pst] = olderGot instanceof Promise
        ? await olderGot
        : olderGot;
      if (pst !== Status.Success) return pst;
      if (older === undefined) return Status.DatabaseError;
      page = older;
      i = nOf(page);
    }
    return Status.Success;
  }

  // get walks to the leaf that would hold key. A cached path does not wait.
  #get(
    id: number,
    key: Uint8Array,
  ):
    | ValStat<Uint8Array | undefined>
    | Promise<ValStat<Uint8Array | undefined>> {
    const got = this.#pager.page(id);
    if (got instanceof Promise) return this.#getWait(key, got);
    return this.#getHave(key, got);
  }

  // getWait continues get after the page is read.
  #getWait(
    key: Uint8Array,
    got: Promise<ValStat<Uint8Array>>,
  ): Promise<ValStat<Uint8Array | undefined>> {
    return got.then((res) => this.#getHave(key, res));
  }

  // getHave steps one page of get. The next page may wait.
  #getHave(
    key: Uint8Array,
    res: ValStat<Uint8Array>,
  ):
    | ValStat<Uint8Array | undefined>
    | Promise<ValStat<Uint8Array | undefined>> {
    const [page, st] = res;
    if (st !== Status.Success) return err(st);
    if (page === undefined) return err(Status.DatabaseError);
    if ((page[0] ?? 0) === kindLeaf) {
      const i = lower(page, key);
      if (i < nOf(page) && cmp(keyAt(page, i), key) === 0) {
        return ok(valAt(page, i).slice());
      }
      return ok(undefined);
    }
    if ((page[0] ?? 0) !== kindBranch) return err(Status.DatabaseError);
    const child = childAt(page, descend(page, key));
    if (child < 0) return err(Status.DatabaseError);
    return this.#get(child, key);
  }

  // del drops key under id. The result is a page the parent must free, or 0.
  async #del(id: number, key: Uint8Array): Promise<ValStat<number>> {
    const [page, st] = await this.#pager.page(id);
    if (st !== Status.Success) return err(st);
    if ((page[0] ?? 0) === kindLeaf) {
      const i = lower(page, key);
      if (i < nOf(page) && cmp(keyAt(page, i), key) === 0) {
        dropSlot(page, i);
        compact(page);
        this.#pager.dirty(id);
      }
      if (nOf(page) === 0 && id !== this.#root) return ok(id);
      return ok(0);
    }
    if ((page[0] ?? 0) !== kindBranch) return err(Status.DatabaseError);
    const slot = descend(page, key);
    const child = childAt(page, slot);
    if (child < 0) return err(Status.DatabaseError);
    const [drop, dst] = await this.#del(child, key);
    if (dst !== Status.Success) return err(dst);
    if (drop === undefined || drop === 0) return ok(0);
    return this.#reclaim(id, page, slot, drop);
  }

  // reclaim frees child. It returns this page when the parent must free it.
  async #reclaim(
    id: number,
    page: Uint8Array,
    slot: number,
    child: number,
  ): Promise<ValStat<number>> {
    // A child that alloc cannot take stays linked.
    if (!this.#pager.canFree(child)) return ok(0);
    const [kid, st] = await this.#pager.page(child);
    if (st !== Status.Success) return err(st);
    if (kid === undefined) return err(Status.DatabaseError);
    const kind = kid[0] ?? 0;

    // The empty leaf is the only child. The root becomes that leaf.
    if (kind === kindLeaf && nOf(page) === 0) {
      if (id === this.#root) {
        this.#root = child;
        const fst = this.#pager.free(id);
        if (fst !== Status.Success) return err(fst);
        return ok(0);
      }
      const ust = await this.#unlink(kid);
      if (ust !== Status.Success) return err(ust);
      const fst = this.#pager.free(child);
      if (fst !== Status.Success) return err(fst);
      return ok(id);
    }

    // The only child is an empty branch, so this branch goes too.
    if (kind === kindBranch && nOf(page) === 0) {
      const fst = this.#pager.free(child);
      if (fst !== Status.Success) return err(fst);
      if (id !== this.#root) return ok(id);
      const nid = this.#pager.alloc();
      const [fresh, pst] = await this.#pager.page(nid);
      if (pst !== Status.Success) return err(pst);
      if (fresh === undefined) return err(Status.DatabaseError);
      init(fresh, kindLeaf, 0);
      this.#pager.dirty(nid);
      this.#root = nid;
      if (nid === id) return ok(0);
      const rst = this.#pager.free(id);
      if (rst !== Status.Success) return err(rst);
      return ok(0);
    }

    if (kind === kindLeaf) {
      const ust = await this.#unlink(kid);
      if (ust !== Status.Success) return err(ust);
    } else if (kind !== kindBranch) {
      return err(Status.DatabaseError);
    }
    if (!this.#dropChild(page, slot)) return err(Status.DatabaseError);
    const fst = this.#pager.free(child);
    if (fst !== Status.Success) return err(fst);
    this.#pager.dirty(id);
    if (id === this.#root && nOf(page) === 0) {
      const only = sideOf(page);
      if (only <= 0) return err(Status.DatabaseError);
      this.#root = only;
      const rst = this.#pager.free(id);
      if (rst !== Status.Success) return err(rst);
    }
    return ok(0);
  }

  // unlink pulls a leaf out of the sibling chain.
  async #unlink(page: Uint8Array): Promise<Status> {
    const prev = prevOf(page);
    const next = sideOf(page);
    let left: Uint8Array | undefined;
    let right: Uint8Array | undefined;

    // Both siblings are read before either is changed.
    if (prev !== 0) {
      const [got, st] = await this.#pager.page(prev);
      if (st !== Status.Success) return st;
      left = got;
    }
    if (next !== 0) {
      const [got, st] = await this.#pager.page(next);
      if (st !== Status.Success) return st;
      right = got;
    }
    if (left !== undefined) {
      putU32(left, 8, next);
      this.#pager.dirty(prev);
    }
    if (right !== undefined) {
      putU32(right, 12, prev);
      this.#pager.dirty(next);
    }
    return Status.Success;
  }

  // dropChild removes child slot and packs the branch.
  #dropChild(page: Uint8Array, slot: number): boolean {
    const n = nOf(page);
    if (slot < 0 || slot > n) return false;
    if (slot === 0) {
      if (n < 1) return false;
      const next = childAt(page, 1);
      if (next < 0) return false;
      putU32(page, 8, next);
      dropSlot(page, 0);
    } else {
      dropSlot(page, slot - 1);
    }
    compact(page);
    return true;
  }

  // lift makes a new root for each separator the old root could not hold.
  async #lift(ups: Split[]): Promise<Status> {
    let pending = ups;
    while (pending.length > 0) {
      const id = this.#pager.alloc();
      const [page, pst] = await this.#pager.page(id);
      if (pst !== Status.Success) return pst;
      init(page, kindBranch, this.#root);
      this.#pager.dirty(id);
      this.#root = id;
      const [rest, st] = await this.#absorb(id, page, pending);
      if (st !== Status.Success) return st;
      pending = rest;
    }
    return Status.Success;
  }

  // ins inserts key under id. Splits are the separators the parent must store.
  async #ins(
    id: number,
    key: Uint8Array,
    val: Uint8Array,
    edge: boolean,
  ): Promise<ValStat<Split[]>> {
    const [page, st] = await this.#pager.page(id);
    if (st !== Status.Success) return err(st);
    if ((page[0] ?? 0) === kindLeaf) {
      return this.#insLeaf(id, page, key, val, edge);
    }
    if ((page[0] ?? 0) !== kindBranch) return err(Status.DatabaseError);

    // Descend to the child for key. An equal key sits on the right.
    const child = childAt(page, descend(page, key));
    if (child < 0) return err(Status.DatabaseError);
    const [ups, ust] = await this.#ins(child, key, val, edge);
    if (ust !== Status.Success) return err(ust);
    return this.#absorb(id, page, ups);
  }

  // absorb inserts separators into this branch, smallest first.
  // A later separator follows the right page of a split it sorts after.
  async #absorb(
    id: number,
    page: Uint8Array,
    ups: Split[],
  ): Promise<ValStat<Split[]>> {
    if (ups.length === 0) return ok([]);
    const ordered = ups.slice().sort((a, b) => cmp(a.sep, b.sep));
    const out: Split[] = [];
    for (const up of ordered) {
      let curId = id;
      let cur = page;
      for (let s = out.length - 1; s >= 0; s--) {
        const prev = out[s];
        if (prev === undefined || cmp(up.sep, prev.sep) < 0) continue;
        curId = prev.right;
        const [next, nst] = await this.#pager.page(curId);
        if (nst !== Status.Success) return err(nst);
        cur = next;
        break;
      }
      const [raised, rst] = await this.#addSep(curId, cur, up);
      if (rst !== Status.Success) return err(rst);
      for (const split of raised) out.push(split);
    }
    return ok(out);
  }

  // addSep stores one separator. A branch that cannot hold it pushes one up.
  async #addSep(
    id: number,
    page: Uint8Array,
    up: Split,
  ): Promise<ValStat<Split[]>> {
    const child = idBytes(up.right);
    if (insertCell(page, lower(page, up.sep), up.sep, child)) {
      this.#pager.dirty(id);
      return ok([]);
    }
    if (this.#halfFits(page, up.sep)) {
      const [split, st] = await this.#split(id, page, kindBranch);
      if (st !== Status.Success) return err(st);
      const dest = cmp(up.sep, split.sep) < 0 ? id : split.right;
      const [into, dst] = await this.#pager.page(dest);
      if (dst !== Status.Success) return err(dst);
      if (!insertCell(into, lower(into, up.sep), up.sep, child)) {
        return err(Status.DatabaseError);
      }
      this.#pager.dirty(dest);
      return ok([split]);
    }
    const [split, st] = await this.#pushSep(id, page, up);
    if (st !== Status.Success) return err(st);
    return ok([split]);
  }

  // halfFits reports whether a count split leaves room for sep on its side.
  #halfFits(page: Uint8Array, sep: Uint8Array): boolean {
    const n = nOf(page);
    if (n < 2) return false;
    const mid = n >>> 1;
    const need = 10 + sep.byteLength;
    const left = usedGap(page, 0, mid);
    const right = usedGap(page, mid + 1, n);
    if (cmp(sep, keyAt(page, mid)) < 0) {
      return left + need <= usableOf(page) && right <= usableOf(page);
    }
    return left <= usableOf(page) && right + need <= usableOf(page);
  }

  // pushSep splits this branch at up. The new separator is the one pushed up.
  async #pushSep(
    id: number,
    page: Uint8Array,
    up: Split,
  ): Promise<ValStat<Split>> {
    const i = lower(page, up.sep);
    const n = nOf(page);
    const rightId = this.#pager.alloc();
    const [right, st] = await this.#pager.page(rightId);
    if (st !== Status.Success) return err(st);
    init(right, kindBranch, up.right);
    for (let s = i; s < n; s++) {
      const key = keyAt(page, s).slice();
      const val = valAt(page, s).slice();
      if (!place(right, s - i, key, val)) return err(Status.DatabaseError);
    }
    setN(page, i);
    compact(page);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep: up.sep.slice(), right: rightId });
  }

  // insLeaf inserts key into a leaf, splitting when the page is full.
  async #insLeaf(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
    edge: boolean,
  ): Promise<ValStat<Split[]>> {
    const i = lower(page, key);
    const exists = i < nOf(page) && cmp(keyAt(page, i), key) === 0;
    if (exists && replace(page, i, key, val)) {
      this.#pager.dirty(id);
      return ok([]);
    }
    if (!exists && insertCell(page, i, key, val)) {
      this.#pager.dirty(id);
      return ok([]);
    }

    // The old cell is too small. Drop it, then use the gap it leaves.
    if (exists) {
      dropSlot(page, i);
      compact(page);
    }
    if (insertCell(page, lower(page, key), key, val)) {
      this.#pager.dirty(id);
      return ok([]);
    }
    return this.#fitLeaf(id, page, key, val, edge);
  }

  // fitLeaf splits a full leaf so the new cell fits on one page.
  async #fitLeaf(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
    edge: boolean,
  ): Promise<ValStat<Split[]>> {
    const need = cellGap(key, val);
    const pref = this.#leafAt(page, key, edge);
    if (this.#leafRoom(page, pref, key, need)) {
      const [split, st] = await this.#cutLeaf(id, page, key, val, pref);
      if (st !== Status.Success) return err(st);
      return ok([split]);
    }
    const slot = lower(page, key);
    if (pref !== slot && this.#leafRoom(page, slot, key, need)) {
      const [split, st] = await this.#cutLeaf(id, page, key, val, slot);
      if (st !== Status.Success) return err(st);
      return ok([split]);
    }

    // The new key starts the right leaf. An oversized neighbor stays left.
    if (this.#rightRoom(page, slot, need)) {
      const [split, st] = await this.#cutLeafRight(id, page, key, val, slot);
      if (st !== Status.Success) return err(st);
      return ok([split]);
    }
    return this.#cutLeafMid(id, page, key, val, slot);
  }

  // leafAt is the split slot the usual rule would choose.
  #leafAt(page: Uint8Array, key: Uint8Array, edge: boolean): number {
    const n = nOf(page);
    if (n < 1) return 0;
    if (cmp(key, keyAt(page, 0)) < 0) return 0;
    if (cmp(key, keyAt(page, n - 1)) > 0) return n;
    const at = lower(page, key);
    if (edge && at > 0 && at < n) return at;
    return n >>> 1;
  }

  // leafRoom reports whether key fits on the side of a cut at at.
  #leafRoom(
    page: Uint8Array,
    at: number,
    key: Uint8Array,
    need: number,
  ): boolean {
    const n = nOf(page);
    if (at < 0 || at > n) return false;
    const left = usedGap(page, 0, at);
    const right = usedGap(page, at, n);
    const fit = usableOf(page);
    if (at === n) return need <= fit && left <= fit;
    if (cmp(key, keyAt(page, at)) < 0) {
      return left + need <= fit && right <= fit;
    }
    return left <= fit && right + need <= fit;
  }

  // rightRoom reports whether key and the keys from slot fit on the right.
  #rightRoom(page: Uint8Array, slot: number, need: number): boolean {
    const n = nOf(page);
    if (slot < 0 || slot > n) return false;
    const fit = usableOf(page);
    return usedGap(page, 0, slot) <= fit &&
      usedGap(page, slot, n) + need <= fit;
  }

  // seek finds the leaf and slot of the first key >= probe.
  // A cached path does not wait.
  #seek(
    id: number,
    probe: Uint8Array,
  ): ValStat<[number, number]> | Promise<ValStat<[number, number]>> {
    const got = this.#pager.page(id);
    if (got instanceof Promise) return this.#seekWait(id, probe, got);
    return this.#seekHave(id, probe, got);
  }

  // seekWait continues seek after id is read.
  #seekWait(
    id: number,
    probe: Uint8Array,
    got: Promise<ValStat<Uint8Array>>,
  ): Promise<ValStat<[number, number]>> {
    return got.then((res) => this.#seekHave(id, probe, res));
  }

  // seekHave steps one page of seek. The next page may wait.
  #seekHave(
    id: number,
    probe: Uint8Array,
    res: ValStat<Uint8Array>,
  ): ValStat<[number, number]> | Promise<ValStat<[number, number]>> {
    const [page, st] = res;
    if (st !== Status.Success) return err(st);
    if (page === undefined) return err(Status.DatabaseError);
    if ((page[0] ?? 0) === kindLeaf) return ok([id, lower(page, probe)]);
    if ((page[0] ?? 0) !== kindBranch) return err(Status.DatabaseError);
    const child = childAt(page, descend(page, probe));
    if (child < 0) return err(Status.DatabaseError);
    return this.#seek(child, probe);
  }

  // cutLeaf moves keys from at to a new right leaf, then stores key there.
  async #cutLeaf(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
    at: number,
  ): Promise<ValStat<Split>> {
    const n = nOf(page);
    if (at === n) return this.#spillAndPut(id, page, key, val);
    if (at === 0 && n > 0 && cmp(key, keyAt(page, 0)) < 0) {
      return this.#shiftAndPut(id, page, key, val);
    }
    if (at <= 0 || at >= n) return err(Status.DatabaseError);
    const sep = keyAt(page, at).slice();
    const rightId = this.#pager.alloc();
    const [right, st] = await this.#pager.page(rightId);
    if (st !== Status.Success) return err(st);
    init(right, kindLeaf, 0);
    for (let i = at; i < n; i++) {
      const k = keyAt(page, i).slice();
      const v = valAt(page, i).slice();
      if (!place(right, i - at, k, v)) return err(Status.DatabaseError);
    }
    setN(page, at);
    compact(page);
    const destLeft = cmp(key, sep) < 0;
    const into = destLeft ? page : right;
    if (!insertCell(into, lower(into, key), key, val)) {
      return err(Status.DatabaseError);
    }
    const tst = await this.#tie(id, page, rightId, right);
    if (tst !== Status.Success) return err(tst);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep, right: rightId });
  }

  // cutLeafRight opens a right leaf that starts with key. Earlier keys stay.
  async #cutLeafRight(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
    slot: number,
  ): Promise<ValStat<Split>> {
    const n = nOf(page);
    const rightId = this.#pager.alloc();
    const [right, st] = await this.#pager.page(rightId);
    if (st !== Status.Success) return err(st);
    init(right, kindLeaf, 0);
    if (!place(right, 0, key, val)) return err(Status.DatabaseError);
    for (let i = slot; i < n; i++) {
      const k = keyAt(page, i).slice();
      const v = valAt(page, i).slice();
      if (!place(right, i - slot + 1, k, v)) return err(Status.DatabaseError);
    }
    setN(page, slot);
    compact(page);
    const tst = await this.#tie(id, page, rightId, right);
    if (tst !== Status.Success) return err(tst);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep: key.slice(), right: rightId });
  }

  // cutLeafMid puts key on its own leaf, between the keys before and after.
  async #cutLeafMid(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
    slot: number,
  ): Promise<ValStat<Split[]>> {
    const n = nOf(page);
    if (slot <= 0 || slot >= n) return err(Status.DatabaseError);
    const sepRight = keyAt(page, slot).slice();
    const midId = this.#pager.alloc();
    const [mid, mst] = await this.#pager.page(midId);
    if (mst !== Status.Success) return err(mst);
    const rightId = this.#pager.alloc();
    const [right, rst] = await this.#pager.page(rightId);
    if (rst !== Status.Success) return err(rst);
    init(mid, kindLeaf, 0);
    if (!place(mid, 0, key, val)) return err(Status.DatabaseError);
    init(right, kindLeaf, 0);
    for (let i = slot; i < n; i++) {
      const k = keyAt(page, i).slice();
      const v = valAt(page, i).slice();
      if (!place(right, i - slot, k, v)) return err(Status.DatabaseError);
    }
    setN(page, slot);
    compact(page);
    const leftTie = await this.#tie(id, page, midId, mid);
    if (leftTie !== Status.Success) return err(leftTie);
    const rightTie = await this.#tie(midId, mid, rightId, right);
    if (rightTie !== Status.Success) return err(rightTie);
    this.#pager.dirty(id);
    this.#pager.dirty(midId);
    this.#pager.dirty(rightId);
    return ok([
      { sep: key.slice(), right: midId },
      { sep: sepRight, right: rightId },
    ]);
  }

  // shiftAndPut moves every cell onto a new right sibling. key stays here.
  async #shiftAndPut(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
  ): Promise<ValStat<Split>> {
    const n = nOf(page);
    const rightId = this.#pager.alloc();
    const [right, st] = await this.#pager.page(rightId);
    if (st !== Status.Success) return err(st);
    init(right, kindLeaf, 0);
    for (let i = 0; i < n; i++) {
      const k = keyAt(page, i).slice();
      const v = valAt(page, i).slice();
      if (!place(right, i, k, v)) return err(Status.DatabaseError);
    }
    const sep = keyAt(right, 0).slice();
    setN(page, 0);
    compact(page);
    if (!insertCell(page, 0, key, val)) return err(Status.DatabaseError);
    const tst = await this.#tie(id, page, rightId, right);
    if (tst !== Status.Success) return err(tst);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep, right: rightId });
  }

  // spillAndPut opens an empty right sibling and stores key there.
  async #spillAndPut(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
  ): Promise<ValStat<Split>> {
    const rightId = this.#pager.alloc();
    const [right, st] = await this.#pager.page(rightId);
    if (st !== Status.Success) return err(st);
    init(right, kindLeaf, 0);
    if (!insertCell(right, 0, key, val)) return err(Status.DatabaseError);
    const tst = await this.#tie(id, page, rightId, right);
    if (tst !== Status.Success) return err(tst);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep: key.slice(), right: rightId });
  }

  // tie links right after left and points the old next leaf back at right.
  async #tie(
    leftId: number,
    left: Uint8Array,
    rightId: number,
    right: Uint8Array,
  ): Promise<Status> {
    const oldNext = sideOf(left);
    putU32(left, 8, rightId);
    putU32(right, 8, oldNext);
    putU32(right, 12, leftId);
    if (oldNext === 0) return Status.Success;
    const [nxt, st] = await this.#pager.page(oldNext);
    if (st !== Status.Success) return st;
    putU32(nxt, 12, rightId);
    this.#pager.dirty(oldNext);
    return Status.Success;
  }

  // split moves the upper half of id into a new page and returns the separator.
  async #split(
    id: number,
    page: Uint8Array,
    kind: number,
  ): Promise<ValStat<Split>> {
    const n = nOf(page);
    if (n < 2) return err(Status.DatabaseError);
    const mid = n >>> 1;
    const sep = keyAt(page, mid).slice();
    const rightId = this.#pager.alloc();
    const [right, st] = await this.#pager.page(rightId);
    if (st !== Status.Success) return err(st);

    // A leaf keeps the separator key. A branch pushes it up.
    const from = kind === kindLeaf ? mid : mid + 1;
    const rightSide = kind === kindLeaf ? sideOf(page) : childAt(page, mid + 1);
    if (rightSide < 0) return err(Status.DatabaseError);
    init(right, kind, rightSide);
    for (let i = from; i < n; i++) {
      const key = keyAt(page, i).slice();
      const val = valAt(page, i).slice();
      if (!place(right, i - from, key, val)) return err(Status.DatabaseError);
    }
    setN(page, mid);
    if (kind === kindLeaf) {
      const tst = await this.#tie(id, page, rightId, right);
      if (tst !== Status.Success) return err(tst);
    }
    compact(page);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep, right: rightId });
  }
}
