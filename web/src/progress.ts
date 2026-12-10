/** Sync / import progress phase ticks.
 *
 * Exposed only via `IDiplomaticClientXferState.progress` on `client.xferState`
 * (get + listen / `useClientXferState`). There is no separate progress channel. */

export type SyncPhase =
  | "peek"
  | "pull"
  | "open"
  | "exec"
  | "push"
  | "import"
  | "idle";

export interface SyncProgressEvent {
  phase: SyncPhase;
  /** Host label when the work is host-scoped. */
  host?: string;
  /** Items completed in this phase so far (when known). */
  done?: number;
  /** Total items for this phase (when known up front). */
  total?: number;
  /** Bytes completed (optional; push/pull soft budgets). */
  bytesDone?: number;
  /** Bytes total for the phase snapshot (optional). */
  bytesTotal?: number;
}

/** Resting progress when no sync/import is in flight. */
export const idleProgress: SyncProgressEvent = { phase: "idle" };

export type ProgressFn = (ev: SyncProgressEvent) => void;

/* Default peek progress stride: emit every N heads (plus first and last). */
export const defaultPeekProgressEvery = 50;

/** Emit when `done` is 1, every `every` heads, and on the final head. */
export function shouldEmitItemProgress(
  done: number,
  total: number,
  every: number,
): boolean {
  if (done <= 0 || total <= 0) {
    return false;
  }
  if (done === 1 || done === total) {
    return true;
  }
  return done % every === 0;
}

/* Import bar stride in messages. Batches are 100, so this skips paints. */
export const defaultImportProgressEvery = 1000;

// shouldEmitImportProgress reports whether this import tick should paint.
export function shouldEmitImportProgress(
  prevDone: number,
  prevTotal: number,
  done: number,
  total: number,
  every: number,
): boolean {
  // The directory is the first time total is known.
  if (total > 0 && prevTotal === 0) return true;
  if (done <= 0 || total <= 0) return false;

  // First applied batch and the last batch paint.
  if (prevDone <= 0 || done >= total) return true;
  if (every < 1) return true;
  return Math.floor(done / every) !== Math.floor(prevDone / every);
}
