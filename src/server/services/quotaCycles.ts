import type { QuotaSnapshotRow } from "@/src/server/repositories/quotaSnapshots";

// Where a quota cycle starts. A reset key is only a scheduled end: providers
// reset early and move the schedule, so only observations end a cycle.
// scheduled  the previous key's scheduled end, which fell between the last
//            old and the first new observation (a normal refresh)
// observed   the first snapshot of the new cycle; the reset happened after
//            gapFrom, the previous cycle's last snapshot
// inferred   the first cycle on record: its reset minus one window
// expired    the last key passed its scheduled end and no new key arrived
export type QuotaCycleStart = "scheduled" | "observed" | "inferred" | "expired";

export interface QuotaCycle {
  resetKey: number | null;
  start: number;
  source: QuotaCycleStart;
  gapFrom: number | null;
  rows: QuotaSnapshotRow[];
}

// Rows of one provider, subject and window. A new reset key starts a cycle
// only when the old schedule passed or the reported usage fell. A new key
// while usage keeps rising is the same cycle with a moved schedule; an
// older key reported afterwards (another upstream replica, a late write)
// is ignored, so neither can split a cycle.
export function parseQuotaCycles(rows: QuotaSnapshotRow[], windowMs: number, step: number, now: number) {
  const sorted = [...rows].sort((a, b) => a.first_at - b.first_at || a.last_at - b.last_at);
  const cycles: QuotaCycle[] = [];
  for (const row of sorted) {
    const cycle = cycles.at(-1);
    if (!cycle) {
      cycles.push({ resetKey: row.reset_key, start: Math.min(row.reset_key * 60_000 - windowMs, row.first_at),
        source: "inferred", gapFrom: null, rows: [row] });
      continue;
    }
    if (row.reset_key <= cycle.resetKey!) {
      if (cycle.rows.some((item) => item.reset_key === row.reset_key)) cycle.rows.push(row);
      continue;
    }
    const lastSeen = Math.max(...cycle.rows.map((item) => item.last_at));
    const lastUsed = cycle.rows.find((item) => item.last_at === lastSeen)!.last_used;
    const scheduledEnd = cycle.resetKey! * 60_000;
    if (scheduledEnd > row.first_at && row.first_used >= lastUsed - step) {
      cycle.resetKey = row.reset_key;
      cycle.rows.push(row);
      continue;
    }
    const scheduled = scheduledEnd > lastSeen && scheduledEnd <= row.first_at;
    cycles.push({
      resetKey: row.reset_key, start: scheduled ? scheduledEnd : row.first_at,
      source: scheduled ? "scheduled" : "observed", gapFrom: scheduled ? null : lastSeen, rows: [row],
    });
  }
  const last = cycles.at(-1);
  if (last && last.resetKey! * 60_000 <= now) {
    cycles.push({ resetKey: null, start: last.resetKey! * 60_000, source: "expired", gapFrom: null, rows: [] });
  }
  return cycles;
}
