import "server-only";

import { getMainDb } from "@/src/server/db/sqlite";
import { decryptJson, encryptJson } from "@/src/server/services/crypto";

// Claims never expire: losing a response does not prove that a grant is unused.
// Receipts use the same encrypted storage as credentials and survive a crash
// between receiving the rotated grant and updating its credential holders.
export function claimCodexRefresh(key: string) {
  return durable(() => getMainDb().prepare(
    "INSERT INTO codex_refresh_journal (token_key, created_at) VALUES (?, ?) ON CONFLICT DO NOTHING",
  ).run(key, new Date().toISOString()).changes > 0);
}

export function readCodexRefresh<T>(key: string): T | null {
  const row = getMainDb().prepare("SELECT receipt_envelope FROM codex_refresh_journal WHERE token_key = ?").get(key);
  return row?.receipt_envelope ? decryptJson<T>(String(row.receipt_envelope)) : null;
}

export function completeCodexRefresh(key: string, receipt: unknown) {
  const envelope = encryptJson(receipt);
  durable(() => getMainDb().prepare("UPDATE codex_refresh_journal SET receipt_envelope = ? WHERE token_key = ?").run(envelope, key));
}

// Release only when the transport proves no bytes could have reached OpenAI.
export function releaseCodexRefresh(key: string) {
  durable(() => getMainDb().prepare("DELETE FROM codex_refresh_journal WHERE token_key = ? AND receipt_envelope IS NULL").run(key));
}

function durable<T>(write: () => T): T {
  const db = getMainDb();
  db.exec("PRAGMA synchronous = FULL");
  try {
    return write();
  } finally {
    db.exec("PRAGMA synchronous = NORMAL");
  }
}
