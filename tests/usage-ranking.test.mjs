import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Usage ranking on a synthetic log database; expectations are worked out by hand.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-usage-ranking-"));
process.env.DATA_DIR = dataDir;
process.env.RELAY_MAIN_DB_PATH = path.join(dataDir, "main.sqlite");
process.env.RELAY_LOG_DB_PATH = path.join(dataDir, "logs.sqlite");
process.env.RELAY_ENCRYPTION_KEY = "synthetic-ranking-test-secret";
process.env.RELAY_IMPORT_LEGACY_CREDENTIALS = "0";
const projectRoot = new URL("../", import.meta.url);
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
  if (specifier.startsWith("@/")) return nextResolve(new URL(specifier.slice(2) + ".ts", projectRoot).href, context);
  return nextResolve(specifier, context);
} });

const { appendRequestLog } = await import("../src/server/repositories/logs.ts");
const { getUsageRanking } = await import("../src/server/services/usageRanking.ts");

function log({ at, key, model = "claude-opus", credential = "cred-1", prompt = 0, cached = 0, cacheWrite, cacheWrite1h, output = 0, status = 200, requestType = "messages" }) {
  appendRequestLog({
    startedAt: at, completedAt: at, method: "POST", path: "/v1/messages", requestType, stream: true,
    model, statusCode: status, latencyMs: 100, apiKeyId: key, apiKeyPrefix: key + "-p", apiKeyName: key.toUpperCase(),
    channelId: "ch", channelName: "Ch", credentialId: credential, credentialEmail: credential + "@example.com",
    usage: { promptTokens: prompt, completionTokens: output, totalTokens: prompt + output, cachedTokens: cached, cacheWriteTokens: cacheWrite, cacheWrite1hTokens: cacheWrite1h },
  });
}

// Singapore is UTC+8, so local 2026-12-10 runs from 12-09T16:00Z to 12-10T16:00Z.
log({ at: "2026-12-09T15:59:59.999Z", key: "early", prompt: 999 }); // local 12-09 23:59
log({ at: "2026-12-09T16:00:00.000Z", key: "a", prompt: 1000, cached: 600, cacheWrite: 100, output: 50 }); // local 00:00
log({ at: "2026-12-10T01:20:00.000Z", key: "a", model: "gpt-5", credential: "cred-2", prompt: 200, output: 10, status: 500 }); // local 09:20
log({ at: "2026-12-10T05:00:00.000Z", key: "b", prompt: 100, output: 300 }); // local 13:00
log({ at: "2026-12-10T15:59:59.999Z", key: "b", prompt: 10 }); // local 23:59
log({ at: "2026-12-10T16:00:00.000Z", key: "late", prompt: 777 }); // local 12-11 00:00
log({ at: "2026-12-04T12:00:00.000Z", key: "week", prompt: 5 }); // local 12-04 20:00, inside 12-04..12-10
log({ at: "2026-12-03T12:00:00.000Z", key: "older", prompt: 5 }); // local 12-03, outside

const now = Date.parse("2026-12-12T00:00:00Z");

test("merge unnamed usage across quarters, keep failed calls and omit empty badges and model lists", async () => {
  const base = { at: "2026-12-01T00:00:00Z", key: "a", model: "" };
  log({ ...base, requestType: "models" });
  log({ ...base, prompt: 20 });
  log({ ...base, at: "2026-12-01T01:00:00Z", output: 3 });
  log({ ...base, model: "unused", status: 503 });
  log({ ...base, key: "b", status: 400 });
  const report = await getUsageRanking({ date: "2026-12-01", timeZone: "UTC" }, now);
  assert.deepEqual([report.totals.requests, report.totals.errors, report.totals.weighted], [4, 2, 35]);
  assert.deepEqual(report.byApiKey[0].models, [{ model: "未知模型", requests: 2, total: 23, weighted: 35 }]);
  assert.deepEqual(report.byApiKey[1].models, []);
  assert.deepEqual(report.byCredential[0].models.map(m => m.model), ["未知模型"]);
  assert.equal(report.byModel[0].models.length, 1);
});

test("single day keeps weights but ranks priced usage before missing prices", async () => {
  const report = await getUsageRanking({ date: "2026-12-10", days: 1, timeZone: "Asia/Singapore" }, now);
  assert.equal(report.from, "2026-12-09T16:00:00.000Z");
  assert.equal(report.to, "2026-12-10T16:00:00.000Z");
  assert.equal(report.hours.length, 24);
  assert.equal(report.hours[0].hour, "2026-12-10T00");
  assert.equal(report.totals.requests, 4);
  assert.equal(report.totals.errors, 1);

  // a: input (1000-600-100)+200 = 500, cache read 600, write 100, output 60.
  // weighted = 500 + 60 + 125 + 300 = 985. b: input 110, output 300 -> 110 + 1500 = 1610.
  assert.deepEqual(report.byApiKey.map((row) => [row.key, row.weighted]), [["a", 985], ["b", 1610]]);
  const a = report.byApiKey[0];
  assert.equal(a.costUsd, 0.00035);
  assert.equal(a.missingPrice, true);
  assert.equal(report.byApiKey[1].costUsd, 0);
  assert.equal(report.totals.missingPrice, true);
  assert.deepEqual([a.input, a.cacheRead, a.cacheWrite, a.output, a.total], [500, 600, 100, 60, 1260]);
  assert.equal(a.label, "A");
  // gpt-5 for a: 200 + 50 = 250 weighted; claude-opus: 300 + 60 + 125 + 250 = 735.
  assert.deepEqual(a.models.map((m) => [m.model, m.weighted]), [["claude-opus", 735], ["gpt-5", 250]]);

  assert.deepEqual(report.byCredential.map((row) => [row.key, row.weighted]), [["cred-2", 250], ["cred-1", 2345]]);
  assert.equal(report.byCredential[1].label, "cred-1@example.com");
  assert.deepEqual(report.byModel.map((row) => row.key), ["gpt-5", "claude-opus"]);

  const busy = report.hours.filter((hour) => hour.requests).map((hour) => [hour.hour, hour.requests]);
  assert.deepEqual(busy, [["2026-12-10T00", 1], ["2026-12-10T09", 1], ["2026-12-10T13", 1], ["2026-12-10T23", 1]]);
});

test("price each request before grouping by local hour, key, credential and model", async () => {
  const base = { at: "2026-10-08T16:00:00.000Z", key: "a", model: "openai/gpt-6.3-astra" };
  // Same quarter, different tiers: $0.1088 cached + $0.04 output, then $1.144 long.
  log({ ...base, prompt: 272000, cached: 272000, output: 1000 });
  log({ ...base, prompt: 300000, cached: 280000, output: 10000 });
  log({ ...base, model: "claude-opus-5-5", prompt: 100000, cached: 20000, cacheWrite: 50000, output: 1000 });
  log({ ...base, key: "b", credential: "cred-2", model: "gpt-6-luna", prompt: 1000000 });
  log({ ...base, key: "b", model: "gpt-6-luna(xhigh)", output: 2000000, at: "2026-10-02T16:00:00.000Z" });
  const input = { date: "2026-10-09", timeZone: "Asia/Singapore" };
  const day = await getUsageRanking(input, now);
  assert.equal(day.totals.missingPrice, false);
  assert.equal(day.hours[0].costUsd.toFixed(4), "1.8868");
  assert.deepEqual(day.byApiKey.map(r => [r.key, r.costUsd.toFixed(4)]), [["a", "1.6868"], ["b", "0.2000"]]);
  const week = await getUsageRanking({ ...input, days: 7 }, now);
  assert.deepEqual(week.byCredential.map(r => r.costUsd.toFixed(4)), ["2.6868", "0.2000"]);
  // A request option suffix keeps its own row but uses the base model's price.
  assert.deepEqual(week.byModel.map(r => [r.key, r.costUsd.toFixed(4), r.missingPrice]), [
    ["openai/gpt-6.3-astra", "1.2928", false], ["gpt-6-luna(xhigh)", "1.0000", false],
    ["claude-opus-5-5", "0.3940", false], ["gpt-6-luna", "0.2000", false]]);
  assert.deepEqual(week.byApiKey.map(r => r.costUsd.toFixed(4)), ["1.6868", "1.2000"]);
});

test("Claude prices 5m and 1h cache writes, skips the 272k tier and keeps Haiku 5.5's 100k tier", async () => {
  const at = "2026-09-15T08:00:00.000Z";
  // $0.4 input + $0.02 read + 150k 5m writes $0.75 + 50k 1h writes $0.4 + $0.2 output.
  log({ at, key: "c", model: "anthropic/claude-opus-5-6-20261101", prompt: 400000, cached: 100000,
    cacheWrite: 200000, cacheWrite1h: 50000, output: 10000 });
  // 100,000 is the low tier ($0.0105), 100,001 the high one ($0.0525005).
  log({ at, key: "c", model: "claude-haiku-5-5", prompt: 100000, cacheWrite: 0, cacheWrite1h: 0, output: 1000 });
  log({ at, key: "c", model: "claude-haiku-5-5", prompt: 100001, cacheWrite: 0, cacheWrite1h: 0, output: 1000 });
  // Logged without the TTL split: the 5m rate, flagged.
  log({ at, key: "c", model: "claude-sonnet-5-5", prompt: 1000, cacheWrite: 1000 });
  log({ at, key: "c", model: "claude-sonnet-9", prompt: 1000, cacheWrite: 0, cacheWrite1h: 0 });
  const report = await getUsageRanking({ date: "2026-09-15", timeZone: "UTC" }, now);
  assert.deepEqual(report.byModel.map(r => [r.key, r.costUsd.toFixed(4), r.missingPrice, r.cacheTtlUnknown]), [
    ["anthropic/claude-opus-5-6-20261101", "1.7700", false, false], ["claude-haiku-5-5", "0.0630", false, false],
    ["claude-sonnet-5-5", "0.0025", false, true], ["claude-sonnet-9", "0.0000", true, false]]);
  assert.equal(report.totals.cacheTtlUnknown, true);
});

test("seven days end on the chosen date and include its first local day", async () => {
  const report = await getUsageRanking({ date: "2026-12-10", days: 7, timeZone: "Asia/Singapore" }, now);
  assert.equal(report.from, "2026-12-03T16:00:00.000Z");
  assert.equal(report.hours.length, 7 * 24);
  assert.deepEqual(report.byApiKey.map((row) => row.key).sort(), ["a", "b", "early", "week"]);
});

test("time zones with a 45-minute offset bucket into their own local hours", async () => {
  // Kathmandu is UTC+5:45: 01:20Z is local 07:05, 05:00Z is local 10:45.
  const report = await getUsageRanking({ date: "2026-12-10", days: 1, timeZone: "Asia/Kathmandu" }, now);
  assert.equal(report.from, "2026-12-09T18:15:00.000Z");
  const busy = report.hours.filter((hour) => hour.requests).map((hour) => hour.hour);
  assert.deepEqual(busy, ["2026-12-10T07", "2026-12-10T10", "2026-12-10T21"]);
});

test("rejects bad input", async () => {
  await assert.rejects(getUsageRanking({ date: "2026-13-40", days: 1, timeZone: "UTC" }, now), /date/);
  await assert.rejects(getUsageRanking({ date: "2026-12-10", days: 3, timeZone: "UTC" }, now), /days/);
  await assert.rejects(getUsageRanking({ date: "2026-12-10", days: 1, timeZone: "Mars/Base" }, now), /time zone/);
});

test("spring gap and fall fold use real New York hours and seven calendar days", async () => {
  const timeZone = "America/New_York";
  const spring = await getUsageRanking({ timeZone, date: "2026-03-08" }, now);
  assert.equal(spring.hours.length, 23);
  assert.equal(spring.hours[2].hour, "2026-03-08T03");
  assert.equal((await getUsageRanking({ timeZone, date: "2026-03-09", days: 7 }, now)).hours.length, 167);
  log({ at: "2026-11-01T03:59:59.999Z", key: "prev", prompt: 200 });
  log({ at: "2026-11-01T05:30:00.000Z", key: "a", prompt: 11 });
  log({ at: "2026-11-01T06:30:00.000Z", key: "b", prompt: 37 });
  log({ at: "2026-11-02T05:00:00.000Z", key: "next", prompt: 300 });
  const fall = await getUsageRanking({ timeZone, date: "2026-11-01" }, now);
  assert.equal(fall.hours.length, 25);
  assert.deepEqual(fall.hours.filter(h => h.requests).map(h => [h.hour, h.offset, h.total]),
    [["2026-11-01T01", "GMT-04:00", 11], ["2026-11-01T01", "GMT-05:00", 37]]);
  assert.equal(fall.totals.total, 48);
  assert.equal((await getUsageRanking({ timeZone, date: "2026-11-01", days: 7 }, now)).hours.length, 169);
  const utc = await getUsageRanking({ timeZone: "UTC", date: "2026-11-01" }, now);
  assert.equal(utc.totals.total, 248);
});
