import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';

const db = new DatabaseSync(workerData.dbPath, { timeout: 25 });
const insert = db.prepare(`INSERT INTO model_observations (
  request_id, attempt_no, started_ms, account_ref, node_ref, channel_ref, protocol,
  requested_model, forwarded_model, declaration_state, model_trace_json, effort, terminal,
  input_tokens, cached_tokens, output_tokens, reasoning_tokens, ttft_ms, text_events,
  text_reads, text_span_ms, dimensions_json, features_json, flags_json, feature_version, received_ms
) VALUES (${Array(26).fill('?')}) ON CONFLICT(request_id,attempt_no) DO NOTHING`);

// Replay never runs in the writer or request thread, even on cold start.
const mode = process.env.RELAY_MODEL_OBSERVATION_MODE ?? 'identity';
let running = false;
function replay() {
  if (running) return;
  try {
    const job = new Worker(join(process.cwd(), 'scripts/model-replay.mjs'), {workerData: {dbPath:workerData.dbPath}});
    running = true;
    job.on('error', () => console.warn('Model replay unavailable'));
    job.on('exit', () => { running = false; });
  } catch { console.warn('Model replay unavailable'); }
}
if (['identity','drift','shadow'].includes(mode)) {
  setInterval(replay, 300000).unref();
  setTimeout(replay, 30000).unref();
}

// The sender keeps a single batch in flight, including during lock backoff.
parentPort.on('message', async rows => {
  for (const row of rows) {
    for (const index of [10, 21, 22, 23]) row[index] = JSON.stringify(row[index]);
  }
  for (let attempt = 0; ; attempt++) {
    try {
      db.exec('BEGIN IMMEDIATE');
      const received = Date.now();
      for (const row of rows) insert.run(...row, received);
      db.exec('COMMIT');
      parentPort.postMessage(true);
      return;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      if (error.errcode !== 5 || attempt >= 2) {
        parentPort.postMessage(false);
        return;
      }
      await delay(50 * (attempt + 1));
    }
  }
});
