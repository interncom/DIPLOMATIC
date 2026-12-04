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

// Split is a separator pushed to the parent, and the new right page.
type Split = { sep: Uint8Array; right: number };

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
    if (4 + key.byteLength + val.byteLength + 2 > pageBytes - headBytes) {
      return Status.VarLimitExceeded;
    }
    const [up, st] = this.#ins(this.#root, key, val, edge);
    if (st !== Status.Success) return st;
    if (up === undefined) return Status.Success;

    // The root split. The new root has one separator and two children.
    const id = this.#pager.alloc();
    const [page, pst] = this.#pager.page(id);
    if (pst !== Status.Success) return pst;
    init(page, kindBranch, this.#root);
    if (!place(page, 0, up.sep, idBytes(up.right))) {
      return Status.DatabaseError;
    }
    this.#pager.dirty(id);
    this.#root = id;
    return Status.Success;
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

  // ins inserts key under id. A split returns the separator for the parent.
  #ins(
    id: number,
    key: Uint8Array,
    val: Uint8Array,
    edge: boolean,
  ): ValStat<Split | undefined> {
    const [page, st] = this.#pager.page(id);
    if (st !== Status.Success) return err(st);
    if ((page[0] ?? 0) === kindLeaf) {
      return this.#insLeaf(id, page, key, val, edge);
    }
    if ((page[0] ?? 0) !== kindBranch) return err(Status.DatabaseError);

    // Descend into the child that covers key. A key equal to a separator sits on the right.
    const i = descend(page, key);
    const child = childAt(page, i);
    if (child < 0) return err(Status.DatabaseError);
    const [up, ust] = this.#ins(child, key, val, edge);
    if (ust !== Status.Success) return err(ust);
    if (up === undefined) return ok(undefined);

    // The child split. Insert its separator at this slot.
    if (insertCell(page, i, up.sep, idBytes(up.right))) {
      this.#pager.dirty(id);
      return ok(undefined);
    }
    const [split, sst] = this.#split(id, page, kindBranch);
    if (sst !== Status.Success) return err(sst);
    const dest = cmp(up.sep, split.sep) < 0 ? id : split.right;
    const [into, dst] = this.#pager.page(dest);
    if (dst !== Status.Success) return err(dst);
    const j = lower(into, up.sep);
    if (!insertCell(into, j, up.sep, idBytes(up.right))) {
      return err(Status.DatabaseError);
    }
    this.#pager.dirty(dest);
    return ok(split);
  }

  // insLeaf inserts key into a leaf, splitting when the page is full.
  #insLeaf(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    val: Uint8Array,
    edge: boolean,
  ): ValStat<Split | undefined> {
    const i = lower(page, key);
    if (i < nOf(page) && cmp(keyAt(page, i), key) === 0) {
      if (replace(page, i, key, val)) {
        this.#pager.dirty(id);
        return ok(undefined);
      }
      dropSlot(page, i);
      compact(page);
    }
    if (insertCell(page, lower(page, key), key, val)) {
      this.#pager.dirty(id);
      return ok(undefined);
    }
    // An ordered insert lands at an edge. Keep that full page and open a sibling.
    const [split, st] = this.#splitLeaf(id, page, key, edge);
    if (st !== Status.Success) return err(st);
    const dest = cmp(key, split.sep) < 0 ? id : split.right;
    const [into, dst] = this.#pager.page(dest);
    if (dst !== Status.Success) return err(dst);
    if (!insertCell(into, lower(into, key), key, val)) {
      return err(Status.DatabaseError);
    }
    this.#pager.dirty(dest);
    return ok(split);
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

  // splitLeaf splits a full leaf. edge cuts at key so the next prefix stays apart.
  #splitLeaf(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
    edge: boolean,
  ): ValStat<Split> {
    const n = nOf(page);
    if (n < 1) return err(Status.DatabaseError);
    if (cmp(key, keyAt(page, 0)) < 0) return this.#shiftRight(id, page);
    if (cmp(key, keyAt(page, n - 1)) > 0) {
      return this.#spillRight(id, page, key);
    }
    const at = lower(page, key);
    if (edge && at > 0 && at < n) return this.#splitAt(id, page, at);
    return this.#split(id, page, kindLeaf);
  }

  // splitAt moves keys from slot at onto a new right page. The new key stays here.
  #splitAt(id: number, page: Uint8Array, at: number): ValStat<Split> {
    const n = nOf(page);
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
    const tst = this.#tie(id, page, rightId, right);
    if (tst !== Status.Success) return err(tst);
    compact(page);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep, right: rightId });
  }

  // shiftRight moves every cell onto a new right sibling. The smaller key lands here.
  #shiftRight(id: number, page: Uint8Array): ValStat<Split> {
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
    const tst = this.#tie(id, page, rightId, right);
    if (tst !== Status.Success) return err(tst);
    compact(page);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep, right: rightId });
  }

  // spillRight opens an empty right sibling for a key past the last one.
  #spillRight(
    id: number,
    page: Uint8Array,
    key: Uint8Array,
  ): ValStat<Split> {
    const rightId = this.#pager.alloc();
    const [right, st] = this.#pager.page(rightId);
    if (st !== Status.Success) return err(st);
    const sep = key.slice();
    init(right, kindLeaf, 0);
    const tst = this.#tie(id, page, rightId, right);
    if (tst !== Status.Success) return err(tst);
    this.#pager.dirty(id);
    this.#pager.dirty(rightId);
    return ok({ sep, right: rightId });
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
