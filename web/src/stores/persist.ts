// Asks the browser to keep this origin's storage.

// persistBestEffort requests durable storage and does not fail the open.
export async function persistBestEffort() {
  if (typeof navigator === "undefined" || !navigator.storage?.persist) return;
  try {
    await Promise.race([
      navigator.storage.persist(),
      new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(false), 2_000);
      }),
    ]);
  } catch {
    // Non-fatal: the request is best-effort.
  }
}
