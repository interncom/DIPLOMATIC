// Btree is a B+ tree of byte keys stored in pager pages.

import { Status } from "../consts.ts";
import { err, ok, ValStat } from "../valstat.ts";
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
import { pageBytes, Pager } from "./pager.ts";

// kindLeaf is a page of keys and values. kindBranch is a page of separators.
const kindLeaf = 1;
const kindBranch = 2;

// maxKey is the longest key, in bytes.
const maxKey = 1024;

// usable is the bytes a node's cells may occupy.
const usable = pageBytes - headBytes;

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
  static create(pager: Pager): ValStat<Btree> {
    const id = pager.alloc();
    const [page, st] = pager.page(id);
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
  get(key: Uint8Array): ValStat<Uint8Array | undefined> {
    return this.#get(this.#root, key);
  }

  // remove drops key and leaves its leaf in place, so a later insert can reuse the hole.
  remove(key: Uint8Array): Status {
    return this.#del(this.#root, key);
  }

  // put inserts key or replaces its value. edge splits a full leaf at key.
  put(key: Uint8Array, val: Uint8Array, edge = false): Status {
    if (key.byteLength > maxKey) return Status.VarLimitExceeded;
    if (cellGap(key, val) > usable) return Status.VarLimitExceeded;
    const [ups, st] = this.#ins(this.#root, key, val, edge);
    if (st !== Status.Success) return st;
    return this.#lift(ups);
  }

  // scan visits keys from the first key >= prefix, while the key has that prefix.
  // fn returns false to stop. key and val alias the page until fn returns.
  scan(
    prefix: Uint8Array,
    fn: (key: Uint8Array, val: Uint8Array) => boolean,
  ): Status {
    const [found, st] = this.#seek(this.#root, prefix);
    if (st !== Status.Success) return st;
    let id = found[0];
    let i = found[1];
    while (id !== 0) {
      const [page, pst] = this.#pager.page(id);
      if (pst !== Status.Success) return pst;
      if ((page[0] ?? 0) !== kindLeaf) return Status.DatabaseError;
      const n = nOf(page);
      while (i < n) {
        const key = keyAt(page, i);
        if (!hasPrefix(key, prefix)) return Status.Success;
        if (!fn(key, valAt(page, i))) return Status.Success;
        i++;
      }
      id = sideOf(page);
      i = 0;
    }
    return Status.Success;
  }

  // rscan visits keys with prefix backward, from the last key before end.
  rscan(
    prefix: Uint8Array,
    end: Uint8Array,
    fn: (key: Uint8Array, val: Uint8Array) => boolean,
  ): Status {
    const [found, st] = this.#seek(this.#root, end);
    if (st !== Status.Success) return st;
    let id = found[0];
    const [first, fst] = this.#pager.page(id);
    if (fst !== Status.Success) return fst;
    let page = first;
    let i = found[1];

    // The slot is the first key >= end. Start on the key before it.
    if (i === 0) {
      id = prevOf(page);
      if (id === 0) return Status.Success;
      const [prev, pst] = this.#pager.page(id);
      if (pst !== Status.Success) return pst;
      page = prev;
      i = nOf(page);
    }
    while (id !== 0) {
      while (i > 0) {
        i--;
        const key = keyAt(page, i);
        if (!hasPrefix(key, prefix)) return Status.Success;
        if (!fn(key, valAt(page, i))) return Status.Success;
      }
      id = prevOf(page);
      if (id === 0) return Status.Success;
      const [prev, pst] = this.#pager.page(id);
      if (pst !== Status.Success) return pst;
      page = prev;
      i = nOf(page);
    }
    return Status.Success;
  }

  // get walks to the leaf that would hold key.
  #get(id: number, key: Uint8Array): ValStat<Uint8Array | undefined> {
    const [page, st] = this.#pager.page(id);
    if (st !== Status.Success) return err(st);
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

  // del drops key under id. A missing key is success.
  #del(id: number, key: Uint8Array): Status {
    const [page, st] = this.#pager.page(id);
    if (st !== Status.Success) return st;
    if ((page[0] ?? 0) === kindLeaf) {
      const i = lower(page, key);
      if (i < nOf(page) && cmp(keyAt(page, i), key) === 0) {
        dropSlot(page, i);
        compact(page);
        this.#pager.dirty(id);
      }
      return Status.Success;
    }
    if ((page[0] ?? 0) !== kindBranch) return Status.DatabaseError;
    const child = childAt(page, descend(page, key));
    if (child < 0) return Status.DatabaseError;
    return this.#del(child, key);
  }

  // lift makes a new root for each separator the old root could not hold.
  #lift(ups: Split[]): Status {
    let pending = ups;
    while (pending.length > 0) {
      const id = this.#pager.alloc();
      const [page, pst] = this.#pager.page(id);
      if (pst !== Status.Success) return pst;
      init(page, kindBranch, this.#root);
      this.#pager.dirty(id);
      this.#root = id;
      const [rest, st] = this.#absorb(id, page, pending);
      if (st !== Status.Success) return st;
      pending = rest;
    }
    return Status.Success;
  }

  // ins inserts key under id. Splits are the separators the parent must store.
  #ins(
    id: number,
    key: Uint8Array,
    val: Uint8Array,
    edge: boolean,
  ): ValStat<Split[]> {
    const [page, st] = this.#pager.page(id);
    if (st !== Status.Success) return err(st);
    if ((page[0] ?? 0) === kindLeaf) {
      return this.#insLeaf(id, page, key, val, edge);
    }
    if ((page[0] ?? 0) !== kindBranch) return err(Status.DatabaseError);

    // Descend to the child for key. An equal key sits on the right.
    const child = childAt(page, descend(page, key));
    if (child < 0) return err(Status.DatabaseError);
    const [ups, ust] = this.#ins(child, key, val, edge);
    if (ust !== Status.Success) return err(ust);
    return this.#absorb(id, page, ups);
  }

  // absorb inserts separators into this branch, smallest first.
  // A later separator follows the right page of a split it sorts after.
  #absorb(
    id: number,
    page: Uint8Array,
    ups: Split[],
  ): ValStat<Split[]> {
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
        const [next, nst] = this.#pager.page(curId);
        if (nst !== Status.Success) return err(nst);
        cur = next;
        break;
      }
      const [raised, rst] = this.#addSep(curId, cur, up);
      if (rst !== Status.Success) return err(rst);
      for (const split of raised) out.push(split);
    }
    return ok(out);
  }

  // addSep stores one separator. A branch that cannot hold it pushes one up.
  #addSep(id: number, page: Uint8Array, up: Split): ValStat<Split[]> {
    const child = idBytes(up.right);
    if (insertCell(page, lower(page, up.sep), up.sep, child)) {
      this.#pager.dirty(id);
      return ok([]);
    }
    if (this.#halfFits(page, up.sep)) {
      const [split, st] = this.#split(id, page, kindBranch);
      if (st !== Status.Success) return err(st);
      const dest = cmp(up.sep, split.sep) < 0 ? id : split.right;
      const [into, dst] = this.#pager.page(dest);
      if (dst !== Status.Success) return err(dst);
      if (!insertCell(into, lower(into, up.sep), up.sep, child)) {
        return err(Status.DatabaseError);
      }
      this.#pager.dirty(dest);
      return ok([split]);
    }
    const [split, st] = this.#pushSep(id, page, up);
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
      return left + need <= usable && right <= usable;
    }
    return left <= usable && right + need <= usable;
  }

  // pushSep splits this branch at up. The new separator is the one pushed up.
  #pushSep(id: number, page: Uint8Array, up: Split): ValStat<Split> {
    const i = lower(page, up.sep);
    const n = nOf(page);
    const rightId = this.#pager.alloc();
    const [right, st] = this.#pager.page(rightId);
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
  #insLeaf(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
    edge: boolean,
  ): ValStat<Split[]> {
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
  #fitLeaf(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
    edge: boolean,
  ): ValStat<Split[]> {
    const need = cellGap(key, val);
    const pref = this.#leafAt(page, key, edge);
    if (this.#leafRoom(page, pref, key, need)) {
      const [split, st] = this.#cutLeaf(id, page, key, val, pref);
      if (st !== Status.Success) return err(st);
      return ok([split]);
    }
    const slot = lower(page, key);
    if (pref !== slot && this.#leafRoom(page, slot, key, need)) {
      const [split, st] = this.#cutLeaf(id, page, key, val, slot);
      if (st !== Status.Success) return err(st);
      return ok([split]);
    }

    // The new key starts the right leaf. An oversized neighbor stays left.
    if (this.#rightRoom(page, slot, need)) {
      const [split, st] = this.#cutLeafRight(id, page, key, val, slot);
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
    if (at === n) return need <= usable && left <= usable;
    if (cmp(key, keyAt(page, at)) < 0) {
      return left + need <= usable && right <= usable;
    }
    return left <= usable && right + need <= usable;
  }

  // rightRoom reports whether key and the keys from slot fit on the right.
  #rightRoom(page: Uint8Array, slot: number, need: number): boolean {
    const n = nOf(page);
    if (slot < 0 || slot > n) return false;
    return usedGap(page, 0, slot) <= usable &&
      usedGap(page, slot, n) + need <= usable;
  }

  // seek finds the leaf and slot of the first key >= probe.
  #seek(
    id: number,
    probe: Uint8Array,
  ): ValStat<[number, number]> {
    const [page, st] = this.#pager.page(id);
    if (st !== Status.Success) return err(st);
    if ((page[0] ?? 0) === kindLeaf) return ok([id, lower(page, probe)]);
    if ((page[0] ?? 0) !== kindBranch) return err(Status.DatabaseError);
    const child = childAt(page, descend(page, probe));
    if (child < 0) return err(Status.DatabaseError);
    return this.#seek(child, probe);
  }

  // cutLeaf moves keys from at to a new right leaf, then stores key there.
  #cutLeaf(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
    at: number,
  ): ValStat<Split> {
    const n = nOf(page);
    if (at === n) return this.#spillAndPut(id, page, key, val);
    if (at === 0 && n > 0 && cmp(key, keyAt(page, 0)) < 0) {
      return this.#shiftAndPut(id, page, key, val);
    }
    if (at <= 0 || at >= n) return err(Status.DatabaseError);
    const sep = keyAt(page, at).slice();
    const rightId = this.#pager.alloc();
    const [right, st] = this.#pager.page(rightId);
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
    const tst = this.#tie(id, page, rightId, right);
    if (tst !== Status.Success) return err(tst);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep, right: rightId });
  }

  // cutLeafRight opens a right leaf that starts with key. Earlier keys stay.
  #cutLeafRight(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
    slot: number,
  ): ValStat<Split> {
    const n = nOf(page);
    const rightId = this.#pager.alloc();
    const [right, st] = this.#pager.page(rightId);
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
    const tst = this.#tie(id, page, rightId, right);
    if (tst !== Status.Success) return err(tst);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep: key.slice(), right: rightId });
  }

  // cutLeafMid puts key on its own leaf, between the keys before and after.
  #cutLeafMid(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
    slot: number,
  ): ValStat<Split[]> {
    const n = nOf(page);
    if (slot <= 0 || slot >= n) return err(Status.DatabaseError);
    const sepRight = keyAt(page, slot).slice();
    const midId = this.#pager.alloc();
    const [mid, mst] = this.#pager.page(midId);
    if (mst !== Status.Success) return err(mst);
    const rightId = this.#pager.alloc();
    const [right, rst] = this.#pager.page(rightId);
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
    const leftTie = this.#tie(id, page, midId, mid);
    if (leftTie !== Status.Success) return err(leftTie);
    const rightTie = this.#tie(midId, mid, rightId, right);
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
  #shiftAndPut(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
  ): ValStat<Split> {
    const n = nOf(page);
    const rightId = this.#pager.alloc();
    const [right, st] = this.#pager.page(rightId);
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
    const tst = this.#tie(id, page, rightId, right);
    if (tst !== Status.Success) return err(tst);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep, right: rightId });
  }

  // spillAndPut opens an empty right sibling and stores key there.
  #spillAndPut(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
  ): ValStat<Split> {
    const rightId = this.#pager.alloc();
    const [right, st] = this.#pager.page(rightId);
    if (st !== Status.Success) return err(st);
    init(right, kindLeaf, 0);
    if (!insertCell(right, 0, key, val)) return err(Status.DatabaseError);
    const tst = this.#tie(id, page, rightId, right);
    if (tst !== Status.Success) return err(tst);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep: key.slice(), right: rightId });
  }

  // tie links right after left and points the old next leaf back at right.
  #tie(
    leftId: number,
    left: Uint8Array,
    rightId: number,
    right: Uint8Array,
  ): Status {
    const oldNext = sideOf(left);
    putU32(left, 8, rightId);
    putU32(right, 8, oldNext);
    putU32(right, 12, leftId);
    if (oldNext === 0) return Status.Success;
    const [nxt, st] = this.#pager.page(oldNext);
    if (st !== Status.Success) return st;
    putU32(nxt, 12, rightId);
    this.#pager.dirty(oldNext);
    return Status.Success;
  }

  // split moves the upper half of id into a new page and returns the separator.
  #split(id: number, page: Uint8Array, kind: number): ValStat<Split> {
    const n = nOf(page);
    if (n < 2) return err(Status.DatabaseError);
    const mid = n >>> 1;
    const sep = keyAt(page, mid).slice();
    const rightId = this.#pager.alloc();
    const [right, st] = this.#pager.page(rightId);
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
      const tst = this.#tie(id, page, rightId, right);
      if (tst !== Status.Success) return err(tst);
    }
    compact(page);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep, right: rightId });
  }
}
