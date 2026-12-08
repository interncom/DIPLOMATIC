import { describe, expect, test } from "vitest";
import {
  defaultImportProgressEvery,
  defaultPeekProgressEvery,
  idleProgress,
  shouldEmitImportProgress,
  shouldEmitItemProgress,
} from "../src/progress";
import {
  progressFromUnknown,
  xferStateFromUnknown,
} from "../src/worker/protocol";

describe("shouldEmitItemProgress", () => {
  test("emits first, every N, and last", () => {
    const every = 50;
    const total = 120;
    const hits: number[] = [];
    for (let done = 1; done <= total; done++) {
      if (shouldEmitItemProgress(done, total, every)) {
        hits.push(done);
      }
    }
    expect(hits[0]).toBe(1);
    expect(hits).toContain(50);
    expect(hits).toContain(100);
    expect(hits[hits.length - 1]).toBe(120);
  });

  test("default stride is 50 heads", () => {
    expect(defaultPeekProgressEvery).toBe(50);
  });

  test("empty totals never emit", () => {
    expect(shouldEmitItemProgress(0, 0, 50)).toBe(false);
    expect(shouldEmitItemProgress(1, 0, 50)).toBe(false);
  });
});

describe("shouldEmitImportProgress", () => {
  test("paints the directory, the first batch, each stride, and the end", () => {
    const every = defaultImportProgressEvery;
    expect(every).toBe(1000);
    expect(shouldEmitImportProgress(0, 0, 0, 2500, every)).toBe(true);
    expect(shouldEmitImportProgress(0, 2500, 100, 2500, every)).toBe(true);
    expect(shouldEmitImportProgress(100, 2500, 200, 2500, every)).toBe(false);
    expect(shouldEmitImportProgress(900, 2500, 1000, 2500, every)).toBe(true);
    expect(shouldEmitImportProgress(2000, 2500, 2500, 2500, every)).toBe(true);
  });

  test("a batch that jumps a stride paints once", () => {
    expect(shouldEmitImportProgress(900, 5000, 1100, 5000, 1000)).toBe(true);
  });

  test("no total and no progress stays quiet", () => {
    expect(shouldEmitImportProgress(0, 0, 0, 0, 1000)).toBe(false);
  });
});

describe("xferState progress snapshot parsing", () => {
  test("idleProgress constant", () => {
    expect(idleProgress).toEqual({ phase: "idle" });
  });

  test("progressFromUnknown accepts phase ticks", () => {
    expect(progressFromUnknown({
      phase: "pull",
      host: "h",
      done: 3,
      total: 10,
    })).toEqual({
      phase: "pull",
      host: "h",
      done: 3,
      total: 10,
    });
    expect(progressFromUnknown({ phase: "nope" })).toBeUndefined();
  });

  test("xferStateFromUnknown includes progress", () => {
    expect(xferStateFromUnknown({
      numUploads: 1,
      numDownloads: 2,
      progress: { phase: "push", done: 1, total: 4 },
    })).toEqual({
      numUploads: 1,
      numDownloads: 2,
      progress: { phase: "push", done: 1, total: 4 },
    });
    // Legacy messages without progress → idle
    expect(xferStateFromUnknown({
      numUploads: 0,
      numDownloads: 0,
    })).toEqual({
      numUploads: 0,
      numDownloads: 0,
      progress: { phase: "idle" },
    });
  });
});
