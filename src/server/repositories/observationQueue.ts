import "server-only";
import { Worker } from "node:worker_threads";
import path from "node:path";
import { serverConfig } from "@/src/server/config/env";

type ObservationValue = string | number | boolean | null | ObservationValue[];
type Row = ObservationValue[];
class ObservationQueue {
  pending: { row: Row; bytes: number }[] = [];
  bytes = 0;
  dropped = 0;
  errors = 0;
  private worker?: Worker;
  private timer?: NodeJS.Timeout;
  private sending = 0;

  enqueue(row: Row, estimatedBytes?: number) {
    const bytes = estimatedBytes ?? Buffer.byteLength(JSON.stringify(row));
    if (this.pending.length >= 2000 || this.bytes + bytes > 4 * 1024 * 1024) {
      this.dropped++;
      return;
    }
    this.pending.push({ row, bytes });
    this.bytes += bytes;
    if (!this.sending && this.pending.length >= 100) this.flush();
    else if (!this.timer && !this.sending) this.timer = setTimeout(() => this.flush(), 500);
  }

  flush() {
    if (this.sending || !this.pending.length) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.sending = Math.min(100, this.pending.length);
    try {
      if (!this.worker) {
        // Turbopack merges its globals into workerData and discards primitive values.
        const worker = new Worker(path.join(process.cwd(), "scripts/observation-writer.mjs"), { workerData: { dbPath: serverConfig.logDbPath } });
        this.worker = worker;
        worker.on("message", ok => this.complete(ok));
        worker.on("error", () => { if (++this.errors === 1) console.warn("Model observation writer unavailable"); });
        worker.on("exit", () => {
          if (this.worker !== worker) return;
          this.worker = undefined;
          if (this.sending) this.complete(false);
        });
      }
      this.worker.ref();
      this.worker.postMessage(this.pending.slice(0, this.sending).map(item => item.row));
    } catch {
      this.complete(false);
    }
  }

  private complete(ok: boolean) {
    if (!ok) this.dropped += this.sending;
    for (const item of this.pending.splice(0, this.sending)) this.bytes -= item.bytes;
    this.sending = 0;
    this.worker?.unref();
    if (this.pending.length) this.timer = setTimeout(() => this.flush(), ok ? 0 : 500);
  }
}

export const observations = ((globalThis as { __relayObservations?: ObservationQueue }).__relayObservations ??= new ObservationQueue());
