import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { after, test } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-credential-leases-"));
Object.assign(process.env, {
  DATA_DIR: dataDir,
  RELAY_MAIN_DB_PATH: path.join(dataDir, "main.sqlite"),
  RELAY_LOG_DB_PATH: path.join(dataDir, "logs.sqlite"),
  RELAY_ENCRYPTION_KEY: "synthetic-credential-lease-key",
  RELAY_IMPORT_LEGACY_CREDENTIALS: "0",
});
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
  if (specifier.startsWith("@/")) return nextResolve(new URL("../" + specifier.slice(2) + ".ts", import.meta.url).href, context);
  return nextResolve(specifier, context);
} });

const { upsertCodexCredential, getCodexCredentialWithTokens, updateCodexCredential } =
  await import("../src/server/repositories/codexCredentials.ts");
const { createChannel, selectChannelForRequest, recordChannelSuccess, recordChannelFailure } =
  await import("../src/server/services/channels.ts");
const { credentialLeaseCounts } = await import("../src/server/repositories/credentialLeases.ts");

const apiKey = { id: "key-synthetic", name: "synthetic", prefix: "sk-synthetic", scopes: [],
  modelAllowlist: [], channelAllowlist: [], tokenLimitDaily: null };
const model = "gpt-6.3-astra";

function credential() {
  const id = "codex_" + randomUUID();
  upsertCodexCredential({ id, email: id + "@example.invalid", accountId: id,
    planType: "pro", tokens: { access_token: "synthetic", expired: "2099-01-01T00:00:00Z" } });
  return id;
}

function select() {
  return selectChannelForRequest({ operation: "responses", model, apiKey });
}

const first = credential();
const second = credential();
createChannel({ provider: "codex", credentialIds: [first, second], modelAllowlist: [model] });

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

test("a concurrent selection reserves a different credential and release clears in-flight load", () => {
  const one = select();
  const two = select();
  assert.notEqual(one.credential.id, two.credential.id);
  assert.equal(credentialLeaseCounts([first, second]).get(one.credential.id), 1);
  assert.equal(credentialLeaseCounts([first, second]).get(two.credential.id), 1);
  recordChannelSuccess(one.channel);
  assert.equal(credentialLeaseCounts([first, second]).get(one.credential.id) || 0, 0);
  recordChannelFailure(two.channel, { statusCode: null, message: "client canceled" });
  assert.equal(credentialLeaseCounts([first, second]).get(two.credential.id) || 0, 0);
});

test("cooldown is checked during reservation and a late success cannot clear a newer cooldown", () => {
  const selected = select();
  const id = selected.credential.id;
  recordChannelFailure(selected.channel, { statusCode: 429, retryAfterMs: 60_000, message: "route_rate_limit_exceeded" });
  assert.ok(Date.parse(getCodexCredentialWithTokens(id).cooldownUntil) > Date.now());
  recordChannelSuccess(selected.channel);
  assert.ok(Date.parse(getCodexCredentialWithTokens(id).cooldownUntil) > Date.now());
  const replacement = select();
  assert.notEqual(replacement.credential.id, id);
  recordChannelSuccess(replacement.channel);
  updateCodexCredential(id, { cooldownUntil: null, lastError: null });
});

test("successful completion releases its lease without changing eligibility", () => {
  const selected = select();
  const id = selected.credential.id;
  assert.equal(credentialLeaseCounts([id]).get(id), 1);
  recordChannelSuccess(selected.channel);
  assert.equal(credentialLeaseCounts([id]).get(id) || 0, 0);
  assert.equal(getCodexCredentialWithTokens(id).enabled, true);
});
