import "server-only";

import { HttpError } from "@/src/server/http/errors";

export const LARGE_UPLOAD_BYTES = 16 * 1024 * 1024;
const waiting = new Set<() => void>();
let busy = false;

function release() {
  const next = waiting.values().next().value;
  if (next) next();
  else busy = false;
}

// One large upload per process. Transfer the slot directly to the oldest waiter.
export async function acquireLargeUpload(signal: AbortSignal) {
  if (signal.aborted) throw new HttpError(499, "client_closed", "Client disconnected");
  if (!busy) {
    busy = true;
    return release;
  }
  const overloaded = new HttpError(429, "large_upload_busy", "Large uploads are busy. Retry later.");
  if (waiting.size >= 2) throw overloaded;
  await new Promise<void>((resolve, reject) => {
    function finish(error?: HttpError) {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      waiting.delete(ready);
      if (error) reject(error);
      else resolve();
    }
    const ready = () => finish();
    const abort = () => finish(new HttpError(499, "client_closed", "Client disconnected"));
    const timer = setTimeout(() => finish(overloaded), 90_000);
    signal.addEventListener("abort", abort, { once: true });
    waiting.add(ready);
  });
  return release;
}
