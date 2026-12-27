import "server-only";

import { getMainDb } from "@/src/server/db/sqlite";

const STALE_LEASE_MS = 2 * 60 * 60 * 1000;

export function credentialLeaseCounts(credentialIds: string[]) {
  const ids = [...new Set(credentialIds.filter(Boolean))];
  const counts = new Map<string, number>();
  if (!ids.length) return counts;
  const db = getMainDb();
  db.prepare("DELETE FROM credential_leases WHERE started_at < ?").run(Date.now() - STALE_LEASE_MS);
  const placeholders = ids.map(() => "?").join(",");
  const rows = db.prepare(
    `SELECT credential_id, COUNT(*) AS active_count FROM credential_leases
     WHERE provider = 'codex' AND credential_id IN (${placeholders}) GROUP BY credential_id`,
  ).all(...ids) as Array<{ credential_id: string; active_count: number }>;
  for (const row of rows) counts.set(row.credential_id, Number(row.active_count) || 0);
  return counts;
}

// The write transaction makes cooldown checking and in-flight reservation one
// operation across concurrent requests and Node processes sharing SQLite.
export function reserveCredentialLease(credentialId: string, leaseId: string) {
  const db = getMainDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const now = Date.now();
    db.prepare("DELETE FROM credential_leases WHERE started_at < ?").run(now - STALE_LEASE_MS);
    const credential = db.prepare(
      "SELECT metadata_json FROM codex_credentials WHERE id = ? AND enabled = 1",
    ).get(credentialId) as { metadata_json: string } | undefined;
    let cooldownUntil: string | null = null;
    if (credential) {
      try { cooldownUntil = JSON.parse(credential.metadata_json).cooldown_until || null; } catch { cooldownUntil = null; }
    }
    if (!credential || (cooldownUntil && Date.parse(cooldownUntil) > now)) {
      db.exec("COMMIT");
      return false;
    }
    db.prepare(
      "INSERT INTO credential_leases (lease_id, provider, credential_id, started_at) VALUES (?, 'codex', ?, ?)",
    ).run(leaseId, credentialId, now);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function releaseCredentialLease(credentialId: string, leaseId: string) {
  if (!leaseId) return false;
  const result = getMainDb().prepare(
    "DELETE FROM credential_leases WHERE lease_id = ? AND credential_id = ?",
  ).run(leaseId, credentialId);
  return result.changes > 0;
}
