// Dirty flags for the files a pile save writes.

// DirtyFlags names the files a later saveDirty writes. blocks holds block indexes.
export type DirtyFlags = {
  crds: boolean;
  upds: boolean;
  pids: boolean;
  typs: boolean;
  ctrs: boolean;
  eids: boolean;
  typ: boolean;
  tag: boolean;
  tags: boolean;
  map: boolean;
  blocks: Set<number>;
};

// dirtyFlags sets every head to on and starts a new block set.
function dirtyFlags(on: boolean): DirtyFlags {
  return {
    crds: on,
    upds: on,
    pids: on,
    typs: on,
    ctrs: on,
    eids: on,
    typ: on,
    tag: on,
    tags: on,
    map: on,
    blocks: new Set(),
  };
}

// nullDirtyFlags is a dirty set with nothing to write.
export function nullDirtyFlags(): DirtyFlags {
  return dirtyFlags(false);
}

// freshDirtyFlags marks every head dirty and starts an empty block set.
export function freshDirtyFlags(): DirtyFlags {
  return dirtyFlags(true);
}

// anyDirty reports whether d names a file to write.
export function anyDirty(d: DirtyFlags): boolean {
  return d.crds || d.upds || d.pids || d.typs || d.ctrs || d.eids ||
    d.typ || d.tag || d.tags || d.map || d.blocks.size > 0;
}
