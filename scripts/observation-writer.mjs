import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

const db = new DatabaseSync(workerData.dbPath, { timeout: 25 });
const insert = db.prepare(`INSERT INTO model_observations (
  request_id, attempt_no, started_ms, account_ref, node_ref, channel_ref, protocol,
  requested_model, forwarded_model, declaration_state, model_trace_json, effort, terminal,
  input_tokens, cached_tokens, output_tokens, reasoning_tokens, ttft_ms, text_events,
  text_reads, text_span_ms, dimensions_json, features_json, flags_json, feature_version, received_ms
) VALUES (${Array(26).fill('?')}) ON CONFLICT(request_id,attempt_no) DO NOTHING`);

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
