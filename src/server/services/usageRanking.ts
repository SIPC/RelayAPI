import "server-only";

import { getLogDb, getMainDb } from "@/src/server/db/sqlite";
import { HttpError } from "@/src/server/http/errors";
import { standardRates } from "@/src/server/services/standardPricing";
import { calendarDate, startOfDay, statisticsZone } from "@/src/server/services/statisticsTime";
import type {
  UsageRankingHour, UsageRankingReport, UsageRankingRow, UsageRankingTokens,
} from "@/src/shared/types/entities";

const HOUR = 3_600_000;
// Same weights as the Claude credential quota panel.
const PRICE_WEIGHTS = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 };
const TODAY_TTL_MS = 15_000;
const PAST_DAY_TTL_MS = HOUR;
const ROW_MODEL_LIMIT = 5;

// One local day of request_logs, grouped by UTC quarter hour (so time zones
// with :30 and :45 offsets still map to whole local hours), key, credential
// and model. A day is one range read of idx_request_logs_started: about 25 ms
// for 10k requests. Finished days are cached for an hour, today for 15 s.
type DayGroup = {
  quarter: string; api_key_id: string; api_key_name: string | null; credential_id: string;
  credential_email: string | null; model: string; requests: number; errors: number;
  max_prompt: number; input: number; cached: number; cache_write: number; output: number; total: number;
};

const dayCache = new Map<string, { expiresAt: number; groups: DayGroup[] }>();

export async function getUsageRanking(
  input: { date?: string | null; days?: number; timeZone?: string | null },
  now = Date.now(),
): Promise<UsageRankingReport> {
  const timeZone = statisticsZone(input.timeZone);
  const dateAt = calendarDate(timeZone);
  const days = input.days ?? 1;
  if (days !== 1 && days !== 7) throw new HttpError(400, "invalid_days", "days must be 1 or 7");
  const today = dateAt(now);
  const endDate = input.date || today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate) || Number.isNaN(Date.parse(`${endDate}T00:00:00Z`))) {
    throw new HttpError(400, "invalid_date", "date must be YYYY-MM-DD");
  }

  const boundaries = Array.from({ length: days + 1 }, (_, index) =>
    startOfDay(addDays(endDate, index - days + 1), dateAt));
  const groups: DayGroup[] = [];
  for (let i = 0; i < days; i++) {
    groups.push(...await dayGroups(boundaries[i], boundaries[i + 1], now));
  }

  const from = boundaries[0], to = boundaries[days];
  const hours: UsageRankingHour[] = [];
  const byQuarter = new Map<number, UsageRankingHour>();
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23", timeZoneName: "longOffset" });
  let previous = "";
  // Iterate real instants so skipped hours disappear and both occurrences of
  // a repeated hour keep their own requests, even on half-hour transitions.
  for (let at = from; at < to; at += HOUR / 4) {
    const parts = Object.fromEntries(clock.formatToParts(at).map(({ type, value }) => [type, value]));
    const hour = `${dateAt(at)}T${parts.hour}`;
    const key = hour + parts.timeZoneName;
    if (key !== previous) {
      hours.push({ hour, offset: parts.timeZoneName, ...emptyTokens() });
      previous = key;
    }
    byQuarter.set(at, hours[hours.length - 1]);
  }
  const keyNames = new Map((getMainDb().prepare("SELECT id, name, prefix FROM api_keys").all() as
    Array<{ id: string; name: string; prefix: string }>).map((row) => [row.id, row]));
  const byApiKey = new Map<string, UsageRankingRow>();
  const byCredential = new Map<string, UsageRankingRow>();
  const byModel = new Map<string, UsageRankingRow>();
  const totals = emptyTokens();
  for (const group of groups) {
    const tokens = groupTokens(group);
    addTokens(totals, tokens);
    addTokens(byQuarter.get(Date.parse(`${group.quarter}Z`))!, tokens);
    const key = keyNames.get(group.api_key_id);
    const model = group.model.trim() || "未知模型";
    addRow(byApiKey, group.api_key_id, key?.name || group.api_key_name || "未知 Key",
      key?.prefix ?? null, model, tokens);
    addRow(byCredential, group.credential_id, group.credential_email || group.credential_id || "未记录",
      group.credential_email ? group.credential_id : null, model, tokens);
    addRow(byModel, model, model, null, model, tokens);
  }

  const availableSince = (getLogDb().prepare("SELECT MIN(started_at) AS first FROM request_logs").get() as
    { first: string | null }).first;
  return {
    generatedAt: new Date(now).toISOString(),
    timeZone,
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    availableSince: availableSince ? dateAt(Date.parse(availableSince)) : null,
    priceWeights: PRICE_WEIGHTS,
    totals: { ...totals, weighted: Math.round(totals.weighted) },
    hours: hours.map((hour) => ({ ...hour, weighted: Math.round(hour.weighted) })),
    byApiKey: ranked(byApiKey),
    byCredential: ranked(byCredential),
    byModel: ranked(byModel),
  };
}

async function dayGroups(from: number, to: number, now: number) {
  const cacheKey = `${from}:${to}`;
  const cached = dayCache.get(cacheKey);
  if (cached && cached.expiresAt > now) return cached.groups;
  // Let relay requests run between the days of a 7-day ranking.
  await new Promise((resolve) => setImmediate(resolve));
  // Split at both pricing thresholds before summing. Within a band the
  // longest request selects the same rates as every other request.
  const groups = getLogDb().prepare(`SELECT
      substr(started_at, 1, 14) || printf('%02d', CAST(substr(started_at, 15, 2) AS INTEGER) / 15 * 15) AS quarter,
      COALESCE(api_key_id, '') AS api_key_id, MAX(api_key_name) AS api_key_name,
      COALESCE(credential_id, '') AS credential_id, MAX(credential_email) AS credential_email, model,
      COUNT(*) AS requests, SUM(status_code >= 400) AS errors,
      MAX(prompt_tokens) AS max_prompt,
      SUM(MAX(0, prompt_tokens - COALESCE(cached_tokens, 0) - COALESCE(cache_write_tokens, 0))) AS input,
      SUM(cached_tokens) AS cached,
      COALESCE(SUM(cache_write_tokens), 0) AS cache_write,
      SUM(completion_tokens) AS output, SUM(total_tokens) AS total
    FROM request_logs INDEXED BY idx_request_logs_started
    WHERE started_at >= ? AND started_at < ? AND request_type <> 'models'
    GROUP BY quarter, 2, 4, model, prompt_tokens > 100000, prompt_tokens > 272000`)
    .all(new Date(from).toISOString(), new Date(to).toISOString()) as DayGroup[];
  for (const [key, entry] of dayCache) if (entry.expiresAt <= now) dayCache.delete(key);
  dayCache.set(cacheKey, { expiresAt: now + (to > now ? TODAY_TTL_MS : PAST_DAY_TTL_MS), groups });
  return groups;
}

// prompt_tokens include cache reads and, for Claude, cache writes.
function groupTokens(group: DayGroup): UsageRankingTokens {
  const cacheRead = Number(group.cached);
  const cacheWrite = Number(group.cache_write);
  const output = Number(group.output);
  const input = Number(group.input);
  const rates = standardRates(group.model, group.max_prompt);
  const [base, read, out, write] = rates ?? [0, 0, 0];
  return {
    costUsd: (input * base + cacheRead * read + cacheWrite * (write ?? 0) + output * out) / 1e6,
    missingPrice: (!rates && group.total > 0) || (cacheWrite > 0 && write === undefined),
    requests: Number(group.requests), errors: Number(group.errors), input, cacheRead, cacheWrite, output,
    total: Number(group.total),
    weighted: input * PRICE_WEIGHTS.input + cacheRead * PRICE_WEIGHTS.cacheRead
      + cacheWrite * PRICE_WEIGHTS.cacheWrite + output * PRICE_WEIGHTS.output,
  };
}

function addRow(
  rows: Map<string, UsageRankingRow>, key: string, label: string, subLabel: string | null,
  model: string, tokens: UsageRankingTokens,
) {
  let row = rows.get(key);
  if (!row) {
    row = { key, label, subLabel, models: [], ...emptyTokens() };
    rows.set(key, row);
  }
  addTokens(row, tokens);
  if (!tokens.weighted) return;
  let entry = row.models.find((item) => item.model === model);
  if (!entry) {
    entry = { model, requests: 0, total: 0, weighted: 0 };
    row.models.push(entry);
  }
  entry.requests += tokens.requests;
  entry.total += tokens.total;
  entry.weighted += tokens.weighted;
}

function ranked(rows: Map<string, UsageRankingRow>) {
  return [...rows.values()]
    .map((row) => ({
      ...row,
      weighted: Math.round(row.weighted),
      models: row.models.sort((a, b) => b.weighted - a.weighted).slice(0, ROW_MODEL_LIMIT)
        .map((item) => ({ ...item, weighted: Math.round(item.weighted) })),
    }))
    .sort((a, b) => b.costUsd - a.costUsd || b.weighted - a.weighted || b.total - a.total);
}

function emptyTokens(): UsageRankingTokens {
  return { costUsd: 0, missingPrice: false, requests: 0, errors: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, weighted: 0 };
}

function addTokens(target: UsageRankingTokens, add: UsageRankingTokens) {
  target.costUsd += add.costUsd;
  target.missingPrice ||= add.missingPrice;
  target.requests += add.requests;
  target.errors += add.errors;
  target.input += add.input;
  target.cacheRead += add.cacheRead;
  target.cacheWrite += add.cacheWrite;
  target.output += add.output;
  target.total += add.total;
  target.weighted += add.weighted;
}

function addDays(date: string, days: number) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 24 * HOUR).toISOString().slice(0, 10);
}
