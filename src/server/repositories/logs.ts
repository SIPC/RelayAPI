import "server-only";

import { getLogDb, getMainDb } from "@/src/server/db/sqlite";
import { calendarDate, statisticsZone } from "@/src/server/services/statisticsTime";
import { jsonStringify, randomId } from "@/src/server/services/crypto";
import type { StageTimingEntry } from "@/src/server/http/stageTimer";
import type { ModelTrace } from "@/src/server/http/modelTrace";
import { QUOTA_SNAPSHOT_RETENTION_MS } from "@/src/server/repositories/quotaSnapshots";
import type {
  AdminOverviewStats,
  AdminOverviewTotals,
  ApiKeyModelUsageStatsRow,
  ApiKeyUsageStatsRow,
  CodexAccountUsageHealth,
  CredentialUsageWindow,
  DailyUsageStatsRow,
  UsageSnapshot,
  UsageStatsRow,
} from "@/src/shared/types/entities";

const ADMIN_OVERVIEW_CACHE_TTL_MS = 15_000;
const OVERVIEW_GROUP_LIMIT = 100;
const OVERVIEW_DAILY_WINDOW_DAYS = 30;
const LATENCY_SAMPLE_LIMIT = 1_000;
const FIRST_TOKEN_SAMPLE_LIMIT = 500;

// Next bundles this module separately for instrumentation.ts and each route,
// so the cache lives on globalThis for the startup warm-up to reach the route.
type OverviewSnapshot = Awaited<ReturnType<typeof computeAdminOverviewStats>>;
const adminOverview = ((globalThis as { __relayAdminOverview?: {
  cache: OverviewSnapshot | null;
  pending: Promise<OverviewSnapshot> | null;
} }).__relayAdminOverview ??= { cache: null, pending: null });

export interface RequestLogInput {
  modelEvidence?: ReturnType<ModelTrace["modelEvidence"]>;
  id?: string;
  startedAt: string;
  completedAt?: string;
  method: string;
  path: string;
  requestType: string;
  stream: boolean;
  model?: string;
  statusCode: number;
  latencyMs: number;
  apiKeyId?: string | null;
  apiKeyPrefix?: string | null;
  apiKeyName?: string | null;
  channelId?: string | null;
  channelName?: string | null;
  credentialId?: string | null;
  credentialEmail?: string | null;
  usage?: UsageSnapshot;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface PruneRequestLogsInput {
  summaryRetentionDays: number;
  detailRetentionDays: number;
  vacuum?: boolean;
}

export interface PruneRequestLogsResult {
  summaryRetentionDays: number;
  detailRetentionDays: number;
  summaryCutoff: string;
  detailCutoff: string;
  deletedRequestLogDetails: number;
  deletedRequestLogs: number;
  deletedUsageRecords: number;
  deletedUsageDailyBuckets: number;
  deletedChannelHealthEvents: number;
  vacuumed: boolean;
}

export interface RequestLogDetailInput {
  requestHeaders?: Record<string, string> | null;
  forwardedHeaders?: Record<string, string> | null;
  requestBodyText?: string | null;
  requestBodyTruncated?: boolean;
  requestBodyBytes?: number;
  forwardedBodyText?: string | null;
  forwardedBodyTruncated?: boolean;
  forwardedBodyBytes?: number;
  upstreamStatusCode?: number | null;
  upstreamHeaders?: Record<string, string> | null;
  upstreamBodyText?: string | null;
  upstreamBodyTruncated?: boolean;
  upstreamBodyBytes?: number;
  errorName?: string | null;
  errorMessage?: string | null;
  errorStack?: string | null;
  errorCause?: unknown;
  detail?: unknown;
  stageTimings?: StageTimingEntry[];
}

export function appendRequestLog(input: RequestLogInput) {
  const usage = normalizeUsageSnapshot(input.usage);
  const completedAt = input.completedAt || new Date().toISOString();
  const id = input.id ?? randomId("reqlog");
  getLogDb()
    .prepare(
      `INSERT INTO request_logs (
        id, started_at, completed_at, method, path, request_type, stream,
        model, status_code, latency_ms, api_key_id, api_key_prefix,
        api_key_name, channel_id, channel_name, credential_id, credential_email,
        prompt_tokens, completion_tokens, total_tokens, cached_tokens,
        cache_write_tokens, cache_write_1h_tokens, error_code, error_message,
        requested_model, actual_model, model_match_status, model_evidence_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      input.startedAt,
      completedAt,
      input.method,
      input.path,
      input.requestType,
      input.stream ? 1 : 0,
      input.model || "",
      input.statusCode,
      input.latencyMs,
      input.apiKeyId || null,
      input.apiKeyPrefix || null,
      input.apiKeyName || null,
      input.channelId || null,
      input.channelName || null,
      input.credentialId || null,
      input.credentialEmail || null,
      usage.promptTokens,
      usage.completionTokens,
      usage.totalTokens,
      usage.cachedTokens,
      usage.cacheWriteTokens ?? null,
      usage.cacheWrite1hTokens ?? null,
      input.errorCode || null,
      input.errorMessage || null,
      input.modelEvidence ? input.modelEvidence.requestedModel : input.model || null,
      input.modelEvidence?.actualModel ?? null,
      input.modelEvidence?.status ?? "unknown",
      input.modelEvidence ? jsonStringify(input.modelEvidence.evidence) : null,
    );

  if (usage.totalTokens > 0) {
    appendUsageRecord({
      createdAt: completedAt,
      apiKeyId: input.apiKeyId,
      apiKeyPrefix: input.apiKeyPrefix,
      apiKeyName: input.apiKeyName,
      channelId: input.channelId,
      channelName: input.channelName,
      credentialId: input.credentialId,
      credentialEmail: input.credentialEmail,
      model: input.model || "",
      usage,
    });
  }

  return id;
}

export function appendRequestLogDetail(
  requestLogId: string,
  input: RequestLogDetailInput,
) {
  const now = new Date().toISOString();
  getLogDb()
    .prepare(
      `INSERT INTO request_log_details (
        request_log_id, created_at, updated_at, request_headers_json,
        forwarded_headers_json, request_body_text, request_body_truncated,
        request_body_bytes, forwarded_body_text, forwarded_body_truncated,
        forwarded_body_bytes, upstream_status_code, upstream_headers_json,
        upstream_body_text, upstream_body_truncated, upstream_body_bytes,
        error_name, error_message, error_stack, error_cause_json, detail_json,
        stage_timings_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(request_log_id) DO UPDATE SET
        updated_at = excluded.updated_at,
        request_headers_json = COALESCE(excluded.request_headers_json, request_log_details.request_headers_json),
        forwarded_headers_json = COALESCE(excluded.forwarded_headers_json, request_log_details.forwarded_headers_json),
        request_body_text = COALESCE(excluded.request_body_text, request_log_details.request_body_text),
        request_body_truncated = CASE WHEN excluded.request_body_text IS NULL THEN request_log_details.request_body_truncated ELSE excluded.request_body_truncated END,
        request_body_bytes = CASE WHEN excluded.request_body_text IS NULL THEN request_log_details.request_body_bytes ELSE excluded.request_body_bytes END,
        forwarded_body_text = COALESCE(excluded.forwarded_body_text, request_log_details.forwarded_body_text),
        forwarded_body_truncated = CASE WHEN excluded.forwarded_body_text IS NULL THEN request_log_details.forwarded_body_truncated ELSE excluded.forwarded_body_truncated END,
        forwarded_body_bytes = CASE WHEN excluded.forwarded_body_text IS NULL THEN request_log_details.forwarded_body_bytes ELSE excluded.forwarded_body_bytes END,
        upstream_status_code = COALESCE(excluded.upstream_status_code, request_log_details.upstream_status_code),
        upstream_headers_json = COALESCE(excluded.upstream_headers_json, request_log_details.upstream_headers_json),
        upstream_body_text = COALESCE(excluded.upstream_body_text, request_log_details.upstream_body_text),
        upstream_body_truncated = CASE WHEN excluded.upstream_body_text IS NULL THEN request_log_details.upstream_body_truncated ELSE excluded.upstream_body_truncated END,
        upstream_body_bytes = CASE WHEN excluded.upstream_body_text IS NULL THEN request_log_details.upstream_body_bytes ELSE excluded.upstream_body_bytes END,
        error_name = COALESCE(excluded.error_name, request_log_details.error_name),
        error_message = COALESCE(excluded.error_message, request_log_details.error_message),
        error_stack = COALESCE(excluded.error_stack, request_log_details.error_stack),
        error_cause_json = COALESCE(excluded.error_cause_json, request_log_details.error_cause_json),
        detail_json = COALESCE(excluded.detail_json, request_log_details.detail_json),
        stage_timings_json = COALESCE(excluded.stage_timings_json, request_log_details.stage_timings_json)`,
    )
    .run(
      requestLogId,
      now,
      now,
      input.requestHeaders ? jsonStringify(input.requestHeaders) : null,
      input.forwardedHeaders ? jsonStringify(input.forwardedHeaders) : null,
      input.requestBodyText ?? null,
      input.requestBodyTruncated ? 1 : 0,
      Math.max(0, Math.floor(input.requestBodyBytes || 0)),
      input.forwardedBodyText ?? null,
      input.forwardedBodyTruncated ? 1 : 0,
      Math.max(0, Math.floor(input.forwardedBodyBytes || 0)),
      input.upstreamStatusCode ?? null,
      input.upstreamHeaders ? jsonStringify(input.upstreamHeaders) : null,
      input.upstreamBodyText ?? null,
      input.upstreamBodyTruncated ? 1 : 0,
      Math.max(0, Math.floor(input.upstreamBodyBytes || 0)),
      input.errorName || null,
      input.errorMessage || null,
      input.errorStack || null,
      input.errorCause === undefined ? null : safeDetailJson(input.errorCause),
      input.detail === undefined ? null : safeDetailJson(input.detail),
      input.stageTimings ? jsonStringify(input.stageTimings) : null,
    );
}

export function appendUsageRecord(input: {
  createdAt: string;
  apiKeyId?: string | null;
  apiKeyPrefix?: string | null;
  apiKeyName?: string | null;
  channelId?: string | null;
  channelName?: string | null;
  credentialId?: string | null;
  credentialEmail?: string | null;
  model: string;
  usage: UsageSnapshot;
}) {
  getLogDb()
    .prepare(
      `INSERT INTO usage_records (
        id, created_at, api_key_id, api_key_prefix, api_key_name,
        channel_id, channel_name, credential_id, credential_email, model,
        prompt_tokens, completion_tokens, total_tokens, cached_tokens
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      randomId("usage"),
      input.createdAt,
      input.apiKeyId || null,
      input.apiKeyPrefix || null,
      input.apiKeyName || null,
      input.channelId || null,
      input.channelName || null,
      input.credentialId || null,
      input.credentialEmail || null,
      input.model,
      input.usage.promptTokens,
      input.usage.completionTokens,
      input.usage.totalTokens,
      input.usage.cachedTokens,
    );

  const day = input.createdAt.slice(0, 10);
  getLogDb()
    .prepare(
      `INSERT INTO usage_daily_buckets (
        bucket_date, api_key_id, channel_id, credential_id, model,
        prompt_tokens, completion_tokens, total_tokens, cached_tokens,
        request_count, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(bucket_date, api_key_id, channel_id, credential_id, model)
      DO UPDATE SET
        prompt_tokens = prompt_tokens + excluded.prompt_tokens,
        completion_tokens = completion_tokens + excluded.completion_tokens,
        total_tokens = total_tokens + excluded.total_tokens,
        cached_tokens = cached_tokens + excluded.cached_tokens,
        request_count = request_count + 1,
        updated_at = excluded.updated_at`,
    )
    .run(
      day,
      input.apiKeyId || "",
      input.channelId || "",
      input.credentialId || "",
      input.model,
      input.usage.promptTokens,
      input.usage.completionTokens,
      input.usage.totalTokens,
      input.usage.cachedTokens,
      input.createdAt,
    );
}

export function pruneRequestLogs(
  input: PruneRequestLogsInput,
): PruneRequestLogsResult {
  const summaryRetentionDays = normalizeRetentionDays(
    input.summaryRetentionDays,
  );
  const detailRetentionDays = normalizeRetentionDays(input.detailRetentionDays);
  const summaryCutoff = retentionCutoff(summaryRetentionDays);
  const detailCutoff = retentionCutoff(detailRetentionDays);
  const db = getLogDb();
  const deleted = {
    requestLogDetails: 0,
    requestLogs: 0,
    usageRecords: 0,
    usageDailyBuckets: 0,
    channelHealthEvents: 0,
  };

  db.exec("BEGIN");
  try {
    for (const [table, column, days] of [
      ["model_observations", "started_ms", process.env.RELAY_OBSERVATION_DAYS || 14],
      ["model_detection_windows", "end_ms", process.env.RELAY_WINDOW_DAYS || 90],
    ] as const) {
      if (Number.isSafeInteger(Number(days)) && Number(days) > 0) {
        db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${column} < ? LIMIT 5000)`)
          .run(Date.now() - Number(days) * 86400000);
      }
    }
    deleted.requestLogDetails += changedRows(
      db
        .prepare("DELETE FROM request_log_details WHERE created_at < ?")
        .run(detailCutoff),
    );
    deleted.requestLogDetails += changedRows(
      db
        .prepare(
          `DELETE FROM request_log_details
           WHERE request_log_id IN (
             SELECT id FROM request_logs WHERE started_at < ?
           )`,
        )
        .run(summaryCutoff),
    );
    // Move counts and delete their source rows in the same transaction.
    db.prepare(`INSERT INTO api_key_usage_archive
        (api_key_id, first_at, last_at, request_count, total_tokens, prompt_tokens, completion_tokens, cached_tokens)
      SELECT api_key_id, MIN(started_at), MAX(started_at), COUNT(*), SUM(total_tokens),
        SUM(prompt_tokens), SUM(completion_tokens), SUM(cached_tokens)
      FROM request_logs WHERE started_at < ? AND api_key_id IS NOT NULL AND api_key_id <> ''
      GROUP BY api_key_id
      ON CONFLICT(api_key_id) DO UPDATE SET
        first_at = MIN(first_at, excluded.first_at), last_at = MAX(last_at, excluded.last_at),
        request_count = request_count + excluded.request_count,
        prompt_tokens = prompt_tokens + excluded.prompt_tokens,
        completion_tokens = completion_tokens + excluded.completion_tokens,
        cached_tokens = cached_tokens + excluded.cached_tokens,
        total_tokens = total_tokens + excluded.total_tokens`).run(summaryCutoff);
    deleted.requestLogs = changedRows(
      db
        .prepare("DELETE FROM request_logs WHERE started_at < ?")
        .run(summaryCutoff),
    );
    deleted.usageRecords = changedRows(
      db
        .prepare("DELETE FROM usage_records WHERE created_at < ?")
        .run(summaryCutoff),
    );
    deleted.usageDailyBuckets = changedRows(
      db
        .prepare("DELETE FROM usage_daily_buckets WHERE bucket_date < ?")
        .run(summaryCutoff.slice(0, 10)),
    );
    deleted.requestLogDetails += changedRows(
      db
        .prepare(
          `DELETE FROM request_log_details
           WHERE NOT EXISTS (
             SELECT 1 FROM request_logs
             WHERE request_logs.id = request_log_details.request_log_id
           )`,
        )
        .run(),
    );
    deleted.channelHealthEvents = changedRows(
      db
        .prepare("DELETE FROM channel_health_events WHERE created_at < ?")
        .run(summaryCutoff),
    );
    // Quota burn only reads the last 7 days; keep a month for context.
    db.prepare("DELETE FROM quota_snapshots WHERE last_at < ?")
      .run(Date.now() - QUOTA_SNAPSHOT_RETENTION_MS);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  if (input.vacuum) {
    db.exec("VACUUM");
  }

  adminOverview.cache = null;
  return {
    summaryRetentionDays,
    detailRetentionDays,
    summaryCutoff,
    detailCutoff,
    deletedRequestLogDetails: deleted.requestLogDetails,
    deletedRequestLogs: deleted.requestLogs,
    deletedUsageRecords: deleted.usageRecords,
    deletedUsageDailyBuckets: deleted.usageDailyBuckets,
    deletedChannelHealthEvents: deleted.channelHealthEvents,
    vacuumed: Boolean(input.vacuum),
  };
}

export function appendChannelHealthEvent(input: {
  channelId: string;
  channelName?: string;
  credentialId?: string | null;
  eventType: string;
  statusCode?: number | null;
  healthScore?: number | null;
  cooldownUntil?: string | null;
  message?: string | null;
}) {
  getLogDb()
    .prepare(
      `INSERT INTO channel_health_events (
        id, created_at, channel_id, channel_name, credential_id, event_type,
        status_code, health_score, cooldown_until, message
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      randomId("chevt"),
      new Date().toISOString(),
      input.channelId,
      input.channelName || "",
      input.credentialId || null,
      input.eventType,
      input.statusCode ?? null,
      input.healthScore ?? null,
      input.cooldownUntil || null,
      input.message || null,
    );
}

export function appendAuditLog(input: {
  action: string;
  actorType?: string;
  actorId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  detail?: Record<string, unknown>;
}) {
  getLogDb()
    .prepare(
      `INSERT INTO audit_logs (
        id, created_at, actor_type, actor_id, action, target_type,
        target_id, detail_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      randomId("audit"),
      new Date().toISOString(),
      input.actorType || "system",
      input.actorId || null,
      input.action,
      input.targetType || null,
      input.targetId || null,
      jsonStringify(input.detail || {}),
    );
}

export function getApiKeyUsage(apiKeyId: string, now = Date.now()) {
  const asOf = new Date(now).toISOString();
  const day = new Date(now - 86_400_000).toISOString();
  const week = new Date(now - 7 * 86_400_000).toISOString();
  const counts = (prefix: string, filter: string) => `
    COUNT(*) ${filter} AS ${prefix}_requests,
    COALESCE(SUM(total_tokens) ${filter}, 0) AS ${prefix}_tokens,
    COALESCE(SUM(prompt_tokens) ${filter}, 0) AS ${prefix}_prompt,
    COALESCE(SUM(completion_tokens) ${filter}, 0) AS ${prefix}_completion,
    COALESCE(SUM(cached_tokens) ${filter}, 0) AS ${prefix}_cached`;
  // One SQLite snapshot prevents double counting across a concurrent prune.
  const row = getLogDb().prepare(`
    WITH live AS (
      SELECT MIN(started_at) AS first_at, ${counts("live", "")},
        ${counts("day", "FILTER (WHERE started_at >= $day)")},
        ${counts("week", "FILTER (WHERE started_at >= $week)")}
      FROM request_logs WHERE api_key_id = $key AND started_at <= $now
    )
    SELECT live.*, a.first_at AS archived_first, a.last_at AS archived_last,
      a.request_count, a.total_tokens, a.prompt_tokens, a.completion_tokens, a.cached_tokens, a.breakdown_truncated
    FROM live LEFT JOIN api_key_usage_archive a ON a.api_key_id = $key
  `).get({ $key: apiKeyId, $now: asOf, $day: day, $week: week }) as Record<
    `${"live" | "day" | "week"}_${"requests" | "tokens" | "prompt" | "completion" | "cached"}`, number
  > & {
    first_at: string | null; archived_first: string | null; archived_last: string | null;
    request_count: number | null; total_tokens: number | null; prompt_tokens: number | null;
    completion_tokens: number | null; cached_tokens: number | null; breakdown_truncated: number | null;
  };
  const rolling = (period: "day" | "week") => ({
    requestCount: row[`${period}_requests`], totalTokens: row[`${period}_tokens`],
    promptTokens: row[`${period}_prompt`], completionTokens: row[`${period}_completion`],
    cachedTokens: row[`${period}_cached`],
  });
  return {
    asOf,
    last24h: rolling("day"),
    last7d: { ...rolling("week"),
      truncated: row.archived_last !== null && row.archived_last >= week },
    total: {
      requestCount: row.live_requests + (row.request_count ?? 0),
      totalTokens: row.live_tokens + (row.total_tokens ?? 0),
      promptTokens: row.live_prompt + (row.prompt_tokens ?? 0),
      completionTokens: row.live_completion + (row.completion_tokens ?? 0),
      cachedTokens: row.live_cached + (row.cached_tokens ?? 0),
      breakdownTruncated: row.breakdown_truncated === 1,
      scope: "available_history",
      firstRequestAt: [row.first_at, row.archived_first].filter(Boolean).sort()[0] ?? null,
    },
  };
}

export function getApiKeyDailyUsage(apiKeyId: string, day = new Date()) {
  const bucketDate = day.toISOString().slice(0, 10);
  const row = getLogDb()
    .prepare(
      `SELECT COALESCE(SUM(total_tokens), 0) AS total_tokens
       FROM usage_daily_buckets
       WHERE bucket_date = ? AND api_key_id = ?`,
    )
    .get(bucketDate, apiKeyId) as { total_tokens: number } | undefined;
  return Number(row?.total_tokens || 0);
}

export function latestCredentialUpstreamHeaders(
  credentialId: string,
): { headers: Record<string, string>; observedAt: number } | null {
  const id = credentialId.trim();
  if (!id) {
    return null;
  }
  const rows = getLogDb()
    .prepare(
      `SELECT request_log_details.upstream_headers_json AS upstream_headers_json,
              request_logs.started_at AS observed_at
       FROM request_logs INDEXED BY idx_request_logs_credential
       INNER JOIN request_log_details
         ON request_log_details.request_log_id = request_logs.id
       WHERE request_logs.credential_id = ?
         AND request_log_details.upstream_headers_json IS NOT NULL
         AND request_log_details.upstream_headers_json LIKE '%anthropic-ratelimit-unified-%'
       ORDER BY request_logs.started_at DESC
       LIMIT 20`,
    )
    .all(id) as Array<Record<string, unknown>>;

  for (const row of rows) {
    const headers = parseJsonObject(row.upstream_headers_json);
    if (headers && hasAnthropicUnifiedHeaders(headers)) {
      const observedAt = Date.parse(String(row.observed_at));
      if (Number.isFinite(observedAt)) return { headers, observedAt };
    }
  }
  return null;
}

export function credentialUsageWindows(
  credentialId: string,
  now = new Date(),
): CredentialUsageWindow[] {
  const id = credentialId.trim();
  if (!id) {
    return [];
  }

  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const until = now.toISOString();
  return [
    buildCredentialUsageWindow(id, "today", "今日", todayStart, until),
    buildCredentialUsageWindow(
      id,
      "5h",
      "近 5 小时",
      new Date(now.getTime() - 5 * 60 * 60 * 1000),
      until,
    ),
    buildCredentialUsageWindow(
      id,
      "7d",
      "近 7 天",
      new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      until,
    ),
  ];
}

function buildCredentialUsageWindow(
  credentialId: string,
  id: string,
  label: string,
  since: Date,
  until: string,
): CredentialUsageWindow {
  const row = getLogDb()
    .prepare(
      `SELECT
        COUNT(*) AS request_count,
        SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END) AS success_count,
        SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS error_count,
        SUM(stream) AS stream_count,
        COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
        COALESCE(AVG(latency_ms), 0) AS avg_latency_ms,
        MIN(started_at) AS first_request_at,
        MAX(started_at) AS last_request_at
      FROM request_logs INDEXED BY idx_request_logs_credential
      WHERE credential_id = ? AND started_at >= ? AND started_at <= ?`,
    )
    .get(credentialId, since.toISOString(), until) as
    | Record<string, unknown>
    | undefined;
  const promptTokens = numberValue(row?.prompt_tokens);
  const cachedTokens = numberValue(row?.cached_tokens);
  return {
    id,
    label,
    since: since.toISOString(),
    until,
    requestCount: numberValue(row?.request_count),
    successCount: numberValue(row?.success_count),
    errorCount: numberValue(row?.error_count),
    streamCount: numberValue(row?.stream_count),
    promptTokens,
    completionTokens: numberValue(row?.completion_tokens),
    totalTokens: numberValue(row?.total_tokens),
    cachedTokens,
    cacheHitRate: cacheHitRate(cachedTokens, promptTokens),
    avgLatencyMs: Math.round(numberValue(row?.avg_latency_ms)),
    firstRequestAt: nullableString(row?.first_request_at),
    lastRequestAt: nullableString(row?.last_request_at),
  };
}

export interface PublicRequestLogRow {
  id: string;
  started_at: string;
  method: string;
  path: string;
  request_type: string;
  stream: number;
  model: string;
  status_code: number;
  latency_ms: number;
  first_token_latency_ms: number | null;
  api_key_prefix: string | null;
  api_key_name: string | null;
  channel_name: string | null;
  credential_email: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens: number;
  cache_hit_rate: number;
  error_code: string | null;
  requested_model: string | null;
  actual_model: string | null;
  model_match_status: string;
  model_evidence: unknown;
}

export interface PublicRequestLogDetail {
  diagnostics?: ReturnType<typeof modelReport>;
  log: PublicRequestLogRow & {
    completed_at: string;
    error_message: string | null;
  };
  detail: {
    request_headers: Record<string, string> | null;
    forwarded_headers: Record<string, string> | null;
    request_body_text: string | null;
    request_body_truncated: boolean;
    request_body_bytes: number;
    forwarded_body_text: string | null;
    forwarded_body_truncated: boolean;
    forwarded_body_bytes: number;
    upstream_status_code: number | null;
    upstream_headers: Record<string, string> | null;
    upstream_body_text: string | null;
    upstream_body_truncated: boolean;
    upstream_body_bytes: number;
    error_name: string | null;
    error_message: string | null;
    error_stack: string | null;
    error_cause: unknown;
    detail: unknown;
    stage_timings: StageTimingEntry[];
    created_at: string | null;
    updated_at: string | null;
  } | null;
}

export function latestRequestLogs(limit = 20): PublicRequestLogRow[] {
  return queryRequestLogs({ limit, offset: 0, skipTotal: true }).data;
}

export type RequestLogStatusFilter = "all" | "success" | "error" | "stream";

export interface RequestLogQueryInput {
  limit?: number;
  offset?: number;
  query?: string;
  status?: RequestLogStatusFilter;
  includeSummary?: boolean;
  skipTotal?: boolean;
}

export interface RequestLogQueryResult {
  data: PublicRequestLogRow[];
  limit: number;
  offset: number;
  total: number;
  errorCount: number;
  totalTokens: number;
  cachedTokens: number;
  cacheHitRate: number;
  avgLatencyMs: number;
}

function modelReport(id: string) {
  const db = getLogDb();
  const attempts = db.prepare(`SELECT * FROM model_observations WHERE request_id = ? ORDER BY attempt_no`).all(id);
  return attempts.map(row => {
    const recent = row.account_ref === "unknown" ? [] : db.prepare(`SELECT declaration_state, ttft_ms,
        COALESCE(json_extract(features_json,'$[0]'), json_extract(features_json,'$.eligible')) AS eligible, request_id FROM model_observations
        WHERE account_ref = ? AND forwarded_model = ? AND started_ms >= ? AND terminal = 'completed'
        ORDER BY started_ms DESC LIMIT 500`).all(row.account_ref,row.forwarded_model, Date.now() - 7 * 86400000);
    const traceRows = JSON.parse(String(row.model_trace_json)) as unknown[];
    const dimensionRows = JSON.parse(String(row.dimensions_json)) as unknown[];
    const featureRows = JSON.parse(String(row.features_json)) as unknown[];
    const trace = Array.isArray(traceRows) ? traceRows.map(item => Array.isArray(item)
      ? { source: String(item[0] || ""), model: String(item[1] ?? row.forwarded_model ?? ""), event: String(item[2] || ""), ms: Number(item[3] || 0) / 1000 }
      : item) : [];
    const dimensions = Array.isArray(dimensionRows) ? {
      relay_remap: row.requested_model && row.forwarded_model ? row.requested_model !== row.forwarded_model : null,
      key_ref: dimensionRows[0] as string | null, status: dimensionRows[1] as number | null,
      request_ref: dimensionRows[2] as string | null, session_ref: dimensionRows[3] as string | null,
      route_class: dimensionRows[4] as string | null, service_tier: dimensionRows[5] as string | null,
      task_class: dimensionRows[6] as string | null, tool_count_bin: dimensionRows[7] as string | null,
      parser_version: dimensionRows[8] as number | null, safety_candidate: dimensionRows[9] as string | null,
      response_ref: dimensionRows[10] as string | null, clock_source: dimensionRows[11] as string | null,
    } : dimensionRows;
    const features = Array.isArray(featureRows) ? {
      eligible: Boolean(featureRows[0]), ttfb_ms: featureRows[1] == null ? null : Number(featureRows[1]) / 1000,
      header_ms: featureRows[2] == null ? null : Number(featureRows[2]) / 1000,
      first_event_ms: featureRows[3] == null ? null : Number(featureRows[3]) / 1000,
      total_ms: featureRows[4] == null ? null : Number(featureRows[4]) / 1000,
      bytes_per_sec: Number(row.text_span_ms) > 0 ? 1000 * (Number(featureRows[7]) - Number(featureRows[8])) / Number(row.text_span_ms) : null,
    } : featureRows;
    return {
      attempt: Number(row.attempt_no), account: String(row.account_ref), protocol: String(row.protocol), terminal: String(row.terminal),
      requested: nullableString(row.requested_model), forwarded: nullableString(row.forwarded_model), state: String(row.declaration_state),
      trace: trace as {model:string; event:string; source:string; ms:number}[],
      flags: JSON.parse(String(row.flags_json)) as string[], effort: nullableString(row.effort), reasoning: row.reasoning_tokens as number | null,
      ttft: row.ttft_ms as number | null, events: Number(row.text_events), reads: Number(row.text_reads),
      dimensions: dimensions as {key_ref:string|null; relay_remap:boolean|null; status:number|null; request_ref:string|null},
      features: features as {ttfb_ms:number|null; eligible:boolean; bytes_per_sec:number|null},
      total: recent.length, requests: new Set(recent.map(r => r.request_id)).size,
      visible: recent.filter(r => r.declaration_state !== "missing").length,
      comparable: recent.filter(r => r.declaration_state === "match" || r.declaration_state === "mismatch").length,
      mismatch: recent.filter(r => r.declaration_state === "mismatch").length,
      timed: recent.filter(r => r.ttft_ms !== null).length, eligible: recent.filter(r => r.eligible).length,
    };
  });
}

export function getRequestLogDetail(id: string): PublicRequestLogDetail | null {
  const row = getLogDb()
    .prepare(
      `SELECT
        id, started_at, completed_at, method, path, request_type, stream,
        model, status_code, latency_ms,
        ${firstTokenLatencySelect("request_logs")},
        api_key_id, api_key_prefix, api_key_name, channel_name,
        credential_email, prompt_tokens, completion_tokens, total_tokens,
        cached_tokens, error_code, error_message, requested_model, actual_model,
        model_match_status, model_evidence_json
      FROM request_logs
      WHERE id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;
  if (!row) {
    return null;
  }

  const detailRow = getLogDb()
    .prepare(
      `SELECT
        created_at, updated_at, request_headers_json, forwarded_headers_json,
        request_body_text, request_body_truncated, request_body_bytes,
        forwarded_body_text, forwarded_body_truncated, forwarded_body_bytes,
        upstream_status_code, upstream_headers_json, upstream_body_text,
        upstream_body_truncated,
        upstream_body_bytes, error_name, error_message, error_stack,
        error_cause_json, detail_json, stage_timings_json
      FROM request_log_details
      WHERE request_log_id = ?`,
    )
    .get(id) as Record<string, unknown> | undefined;

  return {
    diagnostics: modelReport(id),
    log: {
      ...toPublicRequestLogRow(attachApiKeyNames([row])[0] || row),
      completed_at: String(row.completed_at || ""),
      error_message: nullableString(row.error_message),
    },
    detail: detailRow ? toPublicRequestLogDetailRow(detailRow) : null,
  };
}

export function queryRequestLogs(
  input: RequestLogQueryInput = {},
): RequestLogQueryResult {
  const limit = Math.max(1, Math.floor(input.limit || 20));
  const offset = Math.max(0, Math.floor(input.offset || 0));
  const { where, params } = requestLogWhere(input);
  const rows = getLogDb()
    .prepare(
      `SELECT
        id, started_at, method, path, request_type, stream, model,
        status_code, latency_ms,
        ${firstTokenLatencySelect("request_logs")},
        api_key_id, api_key_prefix, api_key_name, channel_name,
        credential_email, prompt_tokens, completion_tokens, total_tokens,
        cached_tokens, error_code, requested_model, actual_model,
        model_match_status, model_evidence_json
      FROM request_logs
      ${where}
      ORDER BY started_at DESC
      LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as Array<Record<string, unknown>>;

  const publicRows = attachApiKeyNames(rows).map(toPublicRequestLogRow);
  const pageSummary = input.includeSummary
    ? summarizeRequestLogs(where, params)
    : summarizeRequestLogRows(publicRows);

  return {
    data: publicRows,
    limit,
    offset,
    total: input.skipTotal
      ? publicRows.length
      : countRequestLogs(where, params),
    errorCount: pageSummary.errorCount,
    totalTokens: pageSummary.totalTokens,
    cachedTokens: pageSummary.cachedTokens,
    cacheHitRate: pageSummary.cacheHitRate,
    avgLatencyMs: pageSummary.avgLatencyMs,
  };
}

function countRequestLogs(where: string, params: string[]) {
  const row = getLogDb()
    .prepare(`SELECT COUNT(*) AS total FROM request_logs ${where}`)
    .get(...params) as Record<string, unknown> | undefined;
  return numberValue(row?.total);
}

function summarizeRequestLogs(where: string, params: string[]) {
  const summary = getLogDb()
    .prepare(
      `SELECT
        SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS error_count,
        COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
        COALESCE(AVG(latency_ms), 0) AS avg_latency_ms
      FROM request_logs
      ${where}`,
    )
    .get(...params) as Record<string, unknown> | undefined;
  const promptTokens = numberValue(summary?.prompt_tokens);
  const totalTokens = numberValue(summary?.total_tokens);
  const cachedTokens = numberValue(summary?.cached_tokens);
  return {
    errorCount: numberValue(summary?.error_count),
    totalTokens,
    cachedTokens,
    cacheHitRate: cacheHitRate(cachedTokens, promptTokens),
    avgLatencyMs: Math.round(numberValue(summary?.avg_latency_ms)),
  };
}

function summarizeRequestLogRows(rows: PublicRequestLogRow[]) {
  const errorCount = rows.filter((row) => row.status_code >= 400).length;
  const promptTokens = rows.reduce(
    (total, row) => total + row.prompt_tokens,
    0,
  );
  const totalTokens = rows.reduce((total, row) => total + row.total_tokens, 0);
  const cachedTokens = rows.reduce(
    (total, row) => total + row.cached_tokens,
    0,
  );
  const totalLatencyMs = rows.reduce((total, row) => total + row.latency_ms, 0);
  return {
    errorCount,
    totalTokens,
    cachedTokens,
    cacheHitRate: cacheHitRate(cachedTokens, promptTokens),
    avgLatencyMs:
      rows.length > 0 ? Math.round(totalLatencyMs / rows.length) : 0,
  };
}

function requestLogWhere(input: RequestLogQueryInput) {
  const conditions: string[] = [];
  const params: string[] = [];
  if (input.status === "success") {
    conditions.push("status_code >= 200 AND status_code < 400");
  } else if (input.status === "error") {
    conditions.push("status_code >= 400");
  } else if (input.status === "stream") {
    conditions.push("stream = 1");
  }

  const query = String(input.query || "").trim();
  if (query) {
    const like = `%${query.toLowerCase()}%`;
    conditions.push(
      `(
        lower(method) LIKE ? OR
        lower(path) LIKE ? OR
        lower(request_type) LIKE ? OR
        lower(model) LIKE ? OR
        lower(api_key_prefix) LIKE ? OR
        lower(api_key_name) LIKE ? OR
        lower(channel_name) LIKE ? OR
        lower(credential_email) LIKE ? OR
        lower(error_code) LIKE ? OR
        CAST(status_code AS TEXT) LIKE ?
      )`,
    );
    params.push(like, like, like, like, like, like, like, like, like, like);
  }

  return {
    where: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "",
    params,
  };
}

// Concurrent callers share one computation. The computation takes seconds on a
// production-sized log, so once a result exists a caller gets it at once and a
// stale one is recomputed in the background; fresh waits for a new result.
export async function getAdminOverviewStats(
  options: { fresh?: boolean; now?: number; timeZone?: string | null } = {},
): Promise<AdminOverviewStats> {
  const zone = statisticsZone(options.timeZone);
  const now = options.now ?? Date.now();
  const snapshot = await overviewSnapshot(now, options.fresh);
  return snapshot.localize(zone, now);
}

async function overviewSnapshot(now: number, fresh = false) {
  const cached = adminOverview.cache;
  if (cached && cached.expiresAt > now) {
    return cached;
  }
  if (!adminOverview.pending) {
    adminOverview.pending = computeAdminOverviewStats().then((snapshot) => {
      adminOverview.cache = snapshot;
      return snapshot;
    }).finally(() => {
      adminOverview.pending = null;
    });
  }
  if (cached && !fresh) {
    adminOverview.pending.catch(() => {});
    return cached;
  }
  return adminOverview.pending;
}

// Runs beside relayed requests in the same process: every step is short and
// yields, so quota reads and relaying never wait for a whole computation.
async function computeAdminOverviewStats() {
  const recentStartedAt = overviewRecentStartedAt();
  const window = await scanOverviewWindow(recentStartedAt);
  const totals = getOverviewTotals(window, recentStartedAt);
  await yieldToEventLoop();
  const byApiKey = getApiKeyUsageStats(window);
  const byApiKeyModel = getApiKeyModelUsageStats(window);
  await yieldToEventLoop();
  const common = {
    generatedAt: new Date().toISOString(),
    totals,
    byApiKey,
    byApiKeyModel,
    byModel: getGroupedUsageStats(window, "model"),
    byChannel: getGroupedUsageStats(window, "channel_id"),
    byCredential: getGroupedUsageStats(window, "credential_id"),
    byRequestType: getGroupedUsageStats(window, "request_type"),
  };
  return localOverview(common, window.quarters);
}

function yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

const DEFAULT_CREDENTIAL_USAGE_WINDOW_SIZE = 50;
const DEFAULT_CHANNEL_USAGE_WINDOW_SIZE = 100;
const CREDENTIAL_USAGE_NORMAL_THRESHOLD = 80;
const CREDENTIAL_USAGE_WARNING_THRESHOLD = 50;

export function credentialUsageHealth(
  credentialIds: string[],
  options:
    | number
    | {
        windowSize?: number;
        resetSinceById?: Record<string, string | null | undefined>;
      } = DEFAULT_CREDENTIAL_USAGE_WINDOW_SIZE,
): Record<string, CodexAccountUsageHealth> {
  const windowSize =
    typeof options === "number"
      ? options
      : (options.windowSize ?? DEFAULT_CREDENTIAL_USAGE_WINDOW_SIZE);
  return requestWindowUsageHealth(
    credentialIds,
    "credential_id",
    Math.max(1, Math.floor(windowSize)),
    typeof options === "number" ? undefined : options.resetSinceById,
  );
}

export function channelUsageHealth(
  channelIds: string[],
  windowSize = DEFAULT_CHANNEL_USAGE_WINDOW_SIZE,
): Record<string, CodexAccountUsageHealth> {
  return requestWindowUsageHealth(
    channelIds,
    "channel_id",
    Math.max(1, Math.floor(windowSize)),
  );
}

function requestWindowUsageHealth(
  ids: string[],
  columnName: "credential_id" | "channel_id",
  windowSize: number,
  resetSinceById?: Record<string, string | null | undefined>,
): Record<string, CodexAccountUsageHealth> {
  const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  const healthById: Record<string, CodexAccountUsageHealth> = {};

  for (const id of uniqueIds) {
    healthById[id] = unusedUsageHealth(windowSize);
  }
  if (uniqueIds.length === 0) {
    return healthById;
  }

  const statement = getLogDb().prepare(
    `SELECT ${columnName} AS target_id, started_at, status_code, error_code
     FROM request_logs INDEXED BY ${requestLogWindowIndex(columnName)}
     WHERE ${columnName} = ?
     ORDER BY started_at DESC
     LIMIT ?`,
  );
  const statementSince = getLogDb().prepare(
    `SELECT ${columnName} AS target_id, started_at, status_code, error_code
     FROM request_logs INDEXED BY ${requestLogWindowIndex(columnName)}
     WHERE ${columnName} = ? AND started_at >= ?
     ORDER BY started_at DESC
     LIMIT ?`,
  );

  for (const id of uniqueIds) {
    const resetSince = nullableIsoString(resetSinceById?.[id]);
    const rows = (
      resetSince
        ? statementSince.all(id, resetSince, windowSize)
        : statement.all(id, windowSize)
    ) as Array<Record<string, unknown>>;
    healthById[id] = calculateUsageHealth(rows, windowSize);
  }

  return healthById;
}

function nullableIsoString(value: unknown) {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || !Number.isFinite(Date.parse(trimmed))) {
    return null;
  }
  return trimmed;
}

function requestLogWindowIndex(columnName: "credential_id" | "channel_id") {
  return columnName === "credential_id"
    ? "idx_request_logs_credential"
    : "idx_request_logs_channel";
}

function unusedUsageHealth(windowSize: number): CodexAccountUsageHealth {
  return {
    status: "unused",
    score: 100,
    requestCount: 0,
    successCount: 0,
    errorCount: 0,
    lastUsedAt: null,
    lastStatusCode: null,
    lastErrorCode: null,
    windowSize,
  };
}

function calculateUsageHealth(
  rows: Array<Record<string, unknown>>,
  windowSize: number,
): CodexAccountUsageHealth {
  if (rows.length === 0) {
    return unusedUsageHealth(windowSize);
  }
  const requestCount = rows.length;
  const successCount = rows.filter((row) =>
    isSuccessfulStatusCode(row.status_code),
  ).length;
  const errorCount = requestCount - successCount;
  const score = Math.round((successCount / requestCount) * 100);
  const lastRow = rows[0] || {};
  const lastStatusCode = Number(lastRow.status_code || 0) || null;
  return {
    status:
      score >= CREDENTIAL_USAGE_NORMAL_THRESHOLD
        ? "normal"
        : score >= CREDENTIAL_USAGE_WARNING_THRESHOLD
          ? "warning"
          : "error",
    score,
    requestCount,
    successCount,
    errorCount,
    lastUsedAt: nullableString(lastRow.started_at),
    lastStatusCode,
    lastErrorCode: nullableString(lastRow.error_code),
    windowSize,
  };
}

function isSuccessfulStatusCode(value: unknown) {
  const statusCode = Number(value || 0);
  return statusCode >= 200 && statusCode < 400;
}

// The scan saw every row since recentStartedAt; older retained rows (only when
// retention exceeds the 30-day window) are added with one indexed range read.
function getOverviewTotals(window: OverviewWindow, recentStartedAt: string): AdminOverviewTotals {
  const older = getLogDb()
    .prepare(
      `SELECT
        COUNT(*) AS request_count,
        COALESCE(SUM(CASE WHEN status_code >= 200 AND status_code < 400 THEN 1 ELSE 0 END), 0) AS success_count,
        COALESCE(SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END), 0) AS error_count,
        COALESCE(SUM(stream), 0) AS stream_count,
        COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
        COALESCE(SUM(total_tokens), 0) AS total_tokens,
        COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
        COALESCE(SUM(latency_ms), 0) AS total_latency_ms,
        MIN(started_at) AS first_request_at
      FROM request_logs INDEXED BY idx_request_logs_started
      WHERE started_at < ?`,
    )
    .get(recentStartedAt) as Record<string, unknown>;
  const all = window.all;
  if (numberValue(older.request_count) > 0) {
    // Distinct counts over the older rows need their own read; it only runs
    // when retention is longer than the scanned window.
    const distinct = getLogDb().prepare(
      `SELECT NULLIF(api_key_id, '') AS api_key_id, NULLIF(model, '') AS model,
         NULLIF(channel_id, '') AS channel_id
       FROM request_logs INDEXED BY idx_request_logs_started WHERE started_at < ?
       GROUP BY 1, 2, 3`,
    ).all(recentStartedAt) as Array<Record<string, string | null>>;
    for (const row of distinct) {
      if (row.api_key_id) all.apiKeys.add(row.api_key_id);
      if (row.model) all.models.add(row.model);
      if (row.channel_id) all.channels.add(row.channel_id);
    }
  }
  const sum = (field: typeof bucketFields[number]) => all.counts[field] + numberValue(older[field]);
  const requestCount = sum("request_count");
  const promptTokens = sum("prompt_tokens");
  const totalTokens = sum("total_tokens");
  const cachedTokens = sum("cached_tokens");
  const totalLatency = sum("total_latency_ms");
  const latencyStats = latencySampleStats(window.samples.get(latencySampleKey("all")));
  return {
    requestCount,
    successCount: sum("success_count"),
    errorCount: sum("error_count"),
    streamCount: sum("stream_count"),
    promptTokens,
    completionTokens: sum("completion_tokens"),
    totalTokens,
    cachedTokens,
    cacheHitRate: cacheHitRate(cachedTokens, promptTokens),
    avgLatencyMs: requestCount ? Math.round(totalLatency / requestCount) : 0,
    ...latencyStats,
    avgTokensPerRequest: average(totalTokens, requestCount),
    tokensPerSecond: throughput(totalTokens, totalLatency),
    distinctApiKeyCount: all.apiKeys.size,
    distinctModelCount: all.models.size,
    distinctChannelCount: all.channels.size,
    firstRequestAt: nullableString(older.first_request_at) ?? all.firstRequestAt,
    lastRequestAt: all.lastRequestAt,
  };
}

function getApiKeyUsageStats(window: OverviewWindow): ApiKeyUsageStatsRow[] {
  const { samples } = window;
  const rows = topUsageRows(window, "api_key_id");
  const keysById = apiKeysById();
  const stats = rows.map((row) => {
    const apiKeyId = nullableString(row.group_key);
    const keyRecord = apiKeyId ? keysById.get(apiKeyId) : undefined;
    const base = toUsageStatsRow(row, {
      label:
        keyRecord?.name ||
        nullableString(row.api_key_name) ||
        nullableString(row.group_label) ||
        "未知 Key",
      subLabel: keyRecord?.prefix || nullableString(row.group_label),
      emptyLabel: "未知 Key",
      sample: samples.get(latencySampleKey("api_key_id", row.group_key)),
    });
    const tokenLimitDaily = keyRecord?.token_limit_daily ?? null;
    return {
      ...base,
      apiKeyId,
      apiKeyPrefix: keyRecord?.prefix || nullableString(row.group_label),
      apiKeyName:
        keyRecord?.name || nullableString(row.api_key_name) || base.label,
      enabled:
        typeof keyRecord?.enabled === "number" ? keyRecord.enabled === 1 : null,
      tokenLimitDaily,
      todayTokens: 0,
      tokenLimitUtilization: null,
    };
  });

  const seenKeyIds = new Set(stats.map((row) => row.apiKeyId).filter(Boolean));
  for (const keyRecord of keysById.values()) {
    if (seenKeyIds.has(keyRecord.id)) {
      continue;
    }
    const tokenLimitDaily = keyRecord.token_limit_daily;
    stats.push({
      ...emptyUsageStatsRow({
        key: keyRecord.id,
        label: keyRecord.name,
        subLabel: keyRecord.prefix,
      }),
      apiKeyId: keyRecord.id,
      apiKeyPrefix: keyRecord.prefix,
      apiKeyName: keyRecord.name,
      enabled: keyRecord.enabled === 1,
      tokenLimitDaily,
      todayTokens: 0,
      tokenLimitUtilization: null,
    });
  }

  return stats;
}

function getApiKeyModelUsageStats(
  window: OverviewWindow,
): ApiKeyModelUsageStatsRow[] {
  const { samples } = window;
  const rows = topUsageRows(window, "api_key_model");
  const keysById = apiKeysById();
  return rows.map((row) => {
    const apiKeyId = nullableString(row.api_key_id);
    const keyRecord = apiKeyId ? keysById.get(apiKeyId) : undefined;
    const model = nullableString(row.model) || "未知模型";
    const base = toUsageStatsRow(
      {
        ...row,
        group_key: `${apiKeyId || "unknown"}:${model}`,
        group_label: model,
      },
      {
        label: model,
        subLabel:
          keyRecord?.name ||
          nullableString(row.api_key_name) ||
          nullableString(row.api_key_prefix),
        emptyLabel: "未知模型",
        sample: samples.get(
          latencySampleKey("api_key_id+model", row.api_key_id, row.model),
        ),
      },
    );
    return {
      ...base,
      apiKeyId,
      apiKeyPrefix: keyRecord?.prefix || nullableString(row.api_key_prefix),
      apiKeyName:
        keyRecord?.name ||
        nullableString(row.api_key_name) ||
        nullableString(row.api_key_prefix) ||
        "未知 Key",
      model,
    };
  });
}

function getGroupedUsageStats(
  window: OverviewWindow,
  grouping: "model" | "channel_id" | "credential_id" | "request_type",
): UsageStatsRow[] {
  return topUsageRows(window, grouping).map((row) =>
    toUsageStatsRow(row, {
      emptyLabel: "未记录",
      sample: window.samples.get(latencySampleKey(grouping, row.group_key)),
    }),
  );
}

// Keep one neutral scan for startup and all concurrent visitors. Only the last
// projection is memoized, so arbitrary zone names cannot grow the cache.
function localOverview(common: Omit<AdminOverviewStats, "byDay">, quarters: OverviewWindow["quarters"]) {
  let last: { zone: string; today: string; stats: AdminOverviewStats } | undefined;
  return {
    expiresAt: Date.now() + ADMIN_OVERVIEW_CACHE_TTL_MS,
    localize(zone: string, now: number) {
      const dateAt = calendarDate(zone);
      const today = dateAt(now);
      if (last?.zone === zone && last.today === today) return last.stats;
      const days = new Map<string, DayBucket>();
      // Newest first: missing timings still consume one of the 500 slots.
      for (const [at, part] of quarters) {
        const date = dateAt(at);
        if (date > today) continue;
        if (!days.has(date) && days.size === OVERVIEW_DAILY_WINDOW_DAYS) break;
        const day = days.get(date) ?? emptyBucket();
        days.set(date, day);
        for (const field of bucketFields) day[field] += part[field];
        day.latencies.push(...part.latencies.slice(0, LATENCY_SAMPLE_LIMIT - day.latencies.length));
        day.firstTokens.push(...part.firstTokens.slice(0, FIRST_TOKEN_SAMPLE_LIMIT - day.firstTokens.length));
        if (date === today) {
          for (const [id, tokens] of part.keys) day.keys.set(id, (day.keys.get(id) ?? 0) + tokens);
        }
      }
      const keys = days.get(today)?.keys;
      const byApiKey = common.byApiKey.map((row) => {
        const todayTokens = keys?.get(row.apiKeyId ?? "") ?? 0;
        const tokenLimitUtilization = row.tokenLimitDaily
          ? Math.round(todayTokens / row.tokenLimitDaily * 100) : null;
        return { ...row, todayTokens, tokenLimitUtilization };
      });
      const stats = { ...common, byApiKey, byDay: getDailyUsageStats(days) };
      last = { zone, today, stats };
      return stats;
    },
  };
}

const bucketFields = ["request_count", "success_count", "error_count", "stream_count", "prompt_tokens",
  "completion_tokens", "total_tokens", "cached_tokens", "total_latency_ms"] as const;
type DayBucket = Record<typeof bucketFields[number], number> & {
  latencies: number[]; firstTokens: (number | null)[]; keys: Map<string, number>;
};

function emptyBucket(): DayBucket {
  return { request_count: 0, success_count: 0, error_count: 0, stream_count: 0, prompt_tokens: 0,
    completion_tokens: 0, total_tokens: 0, cached_tokens: 0, total_latency_ms: 0,
    latencies: [], firstTokens: [], keys: new Map() };
}

function getDailyUsageStats(days: Map<string, DayBucket>): DailyUsageStatsRow[] {
  return [...days].map(([date, row]) => {
    const requestCount = numberValue(row.request_count);
    const totalTokens = numberValue(row.total_tokens);
    const cachedTokens = numberValue(row.cached_tokens);
    const latencyStats = latencySampleStats({ latencies: row.latencies,
      firstTokens: row.firstTokens.filter((value) => value !== null), seen: requestCount });
    return {
      date,
      requestCount,
      successCount: numberValue(row.success_count),
      errorCount: numberValue(row.error_count),
      streamCount: numberValue(row.stream_count),
      promptTokens: numberValue(row.prompt_tokens),
      completionTokens: numberValue(row.completion_tokens),
      totalTokens,
      cachedTokens,
      cacheHitRate: cacheHitRate(cachedTokens, numberValue(row.prompt_tokens)),
      avgLatencyMs: Math.round(row.total_latency_ms / requestCount),
      ...latencyStats,
      avgTokensPerRequest: average(totalTokens, requestCount),
      tokensPerSecond: throughput(totalTokens, row.total_latency_ms),
    };
  });
}

function emptyUsageStatsRow(input: {
  key: string;
  label: string;
  subLabel?: string | null;
}): UsageStatsRow {
  return {
    key: input.key,
    label: input.label,
    subLabel: input.subLabel ?? null,
    requestCount: 0,
    successCount: 0,
    errorCount: 0,
    streamCount: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    cacheHitRate: 0,
    avgLatencyMs: 0,
    p95LatencyMs: 0,
    avgFirstTokenLatencyMs: 0,
    p95FirstTokenLatencyMs: 0,
    avgTokensPerRequest: 0,
    tokensPerSecond: 0,
    firstRequestAt: null,
    lastRequestAt: null,
  };
}

function toUsageStatsRow(
  row: Record<string, unknown>,
  options: {
    label?: string;
    subLabel?: string | null;
    emptyLabel: string;
    sample: LatencySample | undefined;
  },
): UsageStatsRow {
  const requestCount = numberValue(row.request_count);
  const promptTokens = numberValue(row.prompt_tokens);
  const totalTokens = numberValue(row.total_tokens);
  const cachedTokens = numberValue(row.cached_tokens);
  const firstRequestAt = nullableString(row.first_request_at);
  const lastRequestAt = nullableString(row.last_request_at);
  return {
    key: nullableString(row.group_key) || options.emptyLabel,
    label:
      options.label || nullableString(row.group_label) || options.emptyLabel,
    subLabel:
      options.subLabel === undefined
        ? nullableString(row.group_key)
        : options.subLabel,
    requestCount,
    successCount: numberValue(row.success_count),
    errorCount: numberValue(row.error_count),
    streamCount: numberValue(row.stream_count),
    promptTokens,
    completionTokens: numberValue(row.completion_tokens),
    totalTokens,
    cachedTokens,
    cacheHitRate: cacheHitRate(cachedTokens, promptTokens),
    avgLatencyMs: Math.round(numberValue(row.avg_latency_ms)),
    ...latencySampleStats(options.sample),
    avgTokensPerRequest: average(totalTokens, requestCount),
    tokensPerSecond: throughput(totalTokens, row.total_latency_ms),
    firstRequestAt,
    lastRequestAt,
  };
}

// The overview groups the requests of its window seven ways, and each group
// row reports p95 latency over its newest LATENCY_SAMPLE_LIMIT requests and
// first-token latency over its newest FIRST_TOKEN_SAMPLE_LIMIT requests.
// One newest-first scan of the window builds every group and its samples, in
// chunks that yield to the event loop, so relay requests keep being served
// while the overview is computed.
type LatencySample = { latencies: number[]; firstTokens: number[]; seen: number };
type LatencySamples = Map<string, LatencySample>;

type UsageAggregateRow = {
  [column: string]: unknown;
  api_key_name: string | null;
  request_count: number;
  success_count: number;
  error_count: number;
  stream_count: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cached_tokens: number;
  avg_latency_ms: number;
  total_latency_ms: number;
  first_request_at: string;
  last_request_at: string;
};

type LogRow = Record<string, unknown>;

const textValue = (value: unknown) => nullableString(value) ?? "";

// Same groupings and output columns as the former per-group GROUP BY queries.
const OVERVIEW_GROUPINGS = {
  api_key_id: (row: LogRow) => ({
    group_key: textValue(row.api_key_id),
    group_label: textValue(row.api_key_prefix),
  }),
  api_key_model: (row: LogRow) => ({
    api_key_id: textValue(row.api_key_id),
    api_key_prefix: textValue(row.api_key_prefix),
    model: textValue(row.model),
  }),
  model: (row: LogRow) => ({
    group_key: textValue(row.model),
    group_label: textValue(row.model),
  }),
  channel_id: (row: LogRow) => ({
    group_key: textValue(row.channel_id),
    group_label: textValue(row.channel_name),
  }),
  credential_id: (row: LogRow) => ({
    group_key: textValue(row.credential_id),
    group_label: textValue(row.credential_email),
  }),
  request_type: (row: LogRow) => ({
    group_key: textValue(row.request_type),
    group_label: textValue(row.request_type),
  }),
};

type OverviewGrouping = keyof typeof OVERVIEW_GROUPINGS;

interface OverviewWindow {
  // Totals over every scanned row, for the overview header.
  all: {
    counts: Record<typeof bucketFields[number], number>;
    apiKeys: Set<string>; models: Set<string>; channels: Set<string>;
    firstRequestAt: string | null; lastRequestAt: string | null;
  };
  quarters: Map<number, DayBucket>;
  samples: LatencySamples;
  groups: Record<OverviewGrouping, Map<string, UsageAggregateRow>>;
}

// About 5 ms of reading and aggregating per chunk on production data, so a
// relayed request or quota read waits at most that long behind the scan.
const OVERVIEW_SCAN_CHUNK_SIZE = 500;

function latencySampleKey(dimension: string, ...values: unknown[]) {
  return [dimension, ...values.map(textValue)].join("\u0000");
}

async function scanOverviewWindow(
  recentStartedAt: string,
): Promise<OverviewWindow> {
  const window: OverviewWindow = {
    all: { counts: emptyBucket(), apiKeys: new Set(), models: new Set(), channels: new Set(),
      firstRequestAt: null, lastRequestAt: null },
    quarters: new Map(),
    samples: new Map(),
    groups: Object.fromEntries(
      Object.keys(OVERVIEW_GROUPINGS).map((grouping) => [grouping, new Map()]),
    ) as OverviewWindow["groups"],
  };
  // Keyset pages walk idx_request_logs_started newest first without sorting.
  const statement = getLogDb().prepare(
    `SELECT
      request_logs.rowid AS row_id,
      request_logs.started_at, request_logs.status_code, request_logs.stream,
      request_logs.latency_ms, request_logs.prompt_tokens,
      request_logs.completion_tokens, request_logs.total_tokens,
      request_logs.cached_tokens, request_logs.api_key_id,
      request_logs.api_key_prefix, request_logs.api_key_name,
      request_logs.model, request_logs.channel_id, request_logs.channel_name,
      request_logs.credential_id, request_logs.credential_email,
      request_logs.request_type,
      request_log_details.stage_timings_json
    FROM request_logs
    LEFT JOIN request_log_details
      ON request_log_details.request_log_id = request_logs.id
    WHERE request_logs.started_at >= ?
      AND (request_logs.started_at, request_logs.rowid) < (?, ?)
    ORDER BY request_logs.started_at DESC, request_logs.rowid DESC
    LIMIT ?`,
  );
  let cursorStartedAt = "\uffff";
  let cursorRowId = Number.MAX_SAFE_INTEGER;
  for (;;) {
    const rows = statement.all(
      recentStartedAt,
      cursorStartedAt,
      cursorRowId,
      OVERVIEW_SCAN_CHUNK_SIZE,
    ) as LogRow[];
    for (const row of rows) {
      addOverviewRow(window, row);
    }
    if (rows.length < OVERVIEW_SCAN_CHUNK_SIZE) {
      return window;
    }
    const last = rows[rows.length - 1];
    cursorStartedAt = String(last.started_at);
    cursorRowId = Number(last.row_id);
    await yieldToEventLoop();
  }
}

function addOverviewRow(window: OverviewWindow, row: LogRow) {
  const { all } = window;
  addCounts(all.counts, row);
  if (row.api_key_id) all.apiKeys.add(String(row.api_key_id));
  if (row.model) all.models.add(String(row.model));
  if (row.channel_id) all.channels.add(String(row.channel_id));
  // Newest first: the first row is the latest and every row may be the earliest.
  all.lastRequestAt ??= String(row.started_at);
  all.firstRequestAt = String(row.started_at);
  for (const [grouping, fieldsOf] of Object.entries(OVERVIEW_GROUPINGS)) {
    addUsage(window.groups[grouping as OverviewGrouping], fieldsOf(row), row);
  }

  const rowSamples = [
    latencySampleKey("all"),
    latencySampleKey("api_key_id", row.api_key_id),
    latencySampleKey("model", row.model),
    latencySampleKey("channel_id", row.channel_id),
    latencySampleKey("credential_id", row.credential_id),
    latencySampleKey("request_type", row.request_type),
    latencySampleKey("api_key_id+model", row.api_key_id, row.model),
  ].map((key) => {
    let sample = window.samples.get(key);
    if (!sample) {
      sample = { latencies: [], firstTokens: [], seen: 0 };
      window.samples.set(key, sample);
    }
    return sample;
  });
  const latency = numberValue(row.latency_ms);
  const at = Math.floor(Date.parse(String(row.started_at)) / 900_000) * 900_000;
  const part = window.quarters.get(at) ?? emptyBucket();
  window.quarters.set(at, part);
  addCounts(part, row);
  const id = textValue(row.api_key_id);
  part.keys.set(id, (part.keys.get(id) ?? 0) + numberValue(row.total_tokens));
  if (part.latencies.length < LATENCY_SAMPLE_LIMIT) part.latencies.push(latency);
  // Parsing timings dominates the scan, so parse only while a group still
  // needs first-token samples.
  const firstToken = part.firstTokens.length < FIRST_TOKEN_SAMPLE_LIMIT || rowSamples.some(
    (sample) => sample.seen < FIRST_TOKEN_SAMPLE_LIMIT,
  )
    ? firstTokenLatencyFromTimings(row.stage_timings_json)
    : null;
  if (part.firstTokens.length < FIRST_TOKEN_SAMPLE_LIMIT) part.firstTokens.push(firstToken);
  for (const sample of rowSamples) {
    if (sample.seen < LATENCY_SAMPLE_LIMIT) {
      sample.latencies.push(latency);
    }
    if (sample.seen < FIRST_TOKEN_SAMPLE_LIMIT && firstToken !== null) {
      sample.firstTokens.push(firstToken);
    }
    sample.seen += 1;
  }
}

function addUsage(
  aggregates: Map<string, UsageAggregateRow>,
  fields: Record<string, string>,
  row: LogRow,
) {
  const key = Object.values(fields).join("\u0000");
  const startedAt = String(row.started_at);
  let aggregate = aggregates.get(key);
  if (!aggregate) {
    aggregate = {
      ...fields,
      api_key_name: null,
      request_count: 0,
      success_count: 0,
      error_count: 0,
      stream_count: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      cached_tokens: 0,
      avg_latency_ms: 0,
      total_latency_ms: 0,
      first_request_at: startedAt,
      last_request_at: startedAt,
    };
    aggregates.set(key, aggregate);
  }
  addCounts(aggregate, row);
  aggregate.avg_latency_ms = aggregate.total_latency_ms / aggregate.request_count;
  const apiKeyName = nullableString(row.api_key_name);
  if (
    apiKeyName &&
    (aggregate.api_key_name === null || apiKeyName > aggregate.api_key_name)
  ) {
    aggregate.api_key_name = apiKeyName;
  }
  if (startedAt < aggregate.first_request_at) {
    aggregate.first_request_at = startedAt;
  }
  if (startedAt > aggregate.last_request_at) {
    aggregate.last_request_at = startedAt;
  }
}

function addCounts(aggregate: Record<typeof bucketFields[number], number>, row: LogRow) {
  const statusCode = numberValue(row.status_code);
  aggregate.request_count += 1;
  aggregate.success_count += statusCode >= 200 && statusCode < 400 ? 1 : 0;
  aggregate.error_count += statusCode >= 400 ? 1 : 0;
  aggregate.stream_count += numberValue(row.stream);
  aggregate.prompt_tokens += numberValue(row.prompt_tokens);
  aggregate.completion_tokens += numberValue(row.completion_tokens);
  aggregate.total_tokens += numberValue(row.total_tokens);
  aggregate.cached_tokens += numberValue(row.cached_tokens);
  aggregate.total_latency_ms += numberValue(row.latency_ms);
}

// ORDER BY total_tokens DESC, request_count DESC LIMIT OVERVIEW_GROUP_LIMIT.
function topUsageRows(window: OverviewWindow, grouping: OverviewGrouping) {
  return [...window.groups[grouping].values()]
    .sort(
      (left, right) =>
        right.total_tokens - left.total_tokens ||
        right.request_count - left.request_count,
    )
    .slice(0, OVERVIEW_GROUP_LIMIT);
}

// Same rule as firstTokenLatencySelect: the stream_first_token stage start,
// else the stream_first_chunk stage start.
function firstTokenLatencyFromTimings(value: unknown) {
  if (typeof value !== "string") {
    return null;
  }
  let stages: unknown;
  try {
    stages = JSON.parse(value);
  } catch {
    return null;
  }
  if (!stages || typeof stages !== "object") {
    return null;
  }
  let firstTokenAt: number | null = null;
  let firstChunkAt: number | null = null;
  for (const stage of Object.values(stages)) {
    const startedAtMs = (stage as { startedAtMs?: unknown } | null)
      ?.startedAtMs;
    if (typeof startedAtMs !== "number") {
      continue;
    }
    const name = (stage as { name?: unknown }).name;
    if (name === "stream_first_token") {
      firstTokenAt = Math.max(firstTokenAt ?? startedAtMs, startedAtMs);
    } else if (name === "stream_first_chunk") {
      firstChunkAt = Math.max(firstChunkAt ?? startedAtMs, startedAtMs);
    }
  }
  return firstTokenAt ?? firstChunkAt;
}

function latencySampleStats(sample: LatencySample | undefined) {
  const latencies = [...(sample?.latencies || [])].sort(
    (left, right) => left - right,
  );
  const firstTokens = [...(sample?.firstTokens || [])].sort(
    (left, right) => left - right,
  );
  return {
    p95LatencyMs: percentile95(latencies),
    avgFirstTokenLatencyMs:
      firstTokens.length > 0
        ? Math.round(
            firstTokens.reduce((total, value) => total + value, 0) /
              firstTokens.length,
          )
        : 0,
    p95FirstTokenLatencyMs: percentile95(firstTokens),
  };
}

function percentile95(sortedValues: number[]) {
  if (sortedValues.length === 0) {
    return 0;
  }
  const index = Math.min(
    sortedValues.length - 1,
    Math.ceil(sortedValues.length * 0.95) - 1,
  );
  return sortedValues[index] || 0;
}

function safeLatencyColumnName(name: string) {
  if (!/^[a-z_]+$/i.test(name)) {
    throw new Error("Invalid latency column name");
  }
  return name;
}

function apiKeysById() {
  const rows = getMainDb()
    .prepare(
      "SELECT id, name, prefix, enabled, token_limit_daily FROM api_keys",
    )
    .all() as Array<{
    id: string;
    name: string;
    prefix: string;
    enabled: number;
    token_limit_daily: number | null;
  }>;
  return new Map(rows.map((row) => [String(row.id), row]));
}

function changedRows(result: { changes: number | bigint }) {
  return Number(result.changes || 0);
}

function normalizeRetentionDays(days: number) {
  if (!Number.isFinite(days)) {
    throw new Error("Retention days must be finite");
  }
  return Math.max(1, Math.floor(days));
}

function retentionCutoff(days: number) {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function overviewRecentStartedAt() {
  return new Date(Date.now() - OVERVIEW_DAILY_WINDOW_DAYS * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
}

function average(total: number, count: number) {
  return count > 0 ? Math.round((total / count) * 100) / 100 : 0;
}

function throughput(totalTokens: number, totalLatencyMs: unknown) {
  const latencySeconds = numberValue(totalLatencyMs) / 1000;
  if (latencySeconds <= 0) {
    return 0;
  }
  return Math.round((totalTokens / latencySeconds) * 100) / 100;
}

function cacheHitRate(cachedTokens: number, promptTokens: number) {
  return promptTokens > 0
    ? Math.round((cachedTokens / promptTokens) * 10_000) / 100
    : 0;
}

function normalizeUsageSnapshot(usage?: UsageSnapshot): UsageSnapshot {
  return {
    promptTokens: Math.max(0, Math.floor(numberValue(usage?.promptTokens))),
    completionTokens: Math.max(
      0,
      Math.floor(numberValue(usage?.completionTokens)),
    ),
    totalTokens: Math.max(0, Math.floor(numberValue(usage?.totalTokens))),
    cachedTokens: Math.max(0, Math.floor(numberValue(usage?.cachedTokens))),
    cacheWriteTokens: usage?.cacheWriteTokens === undefined ? undefined
      : Math.max(0, Math.floor(numberValue(usage.cacheWriteTokens))),
    cacheWrite1hTokens: usage?.cacheWrite1hTokens === undefined ? undefined
      : Math.max(0, Math.floor(numberValue(usage.cacheWrite1hTokens))),
  };
}

function numberValue(value: unknown) {
  const number = Number(value || 0);
  return Number.isFinite(number) ? number : 0;
}

function nullableNumber(value: unknown) {
  if (value === null || value === undefined) {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function firstTokenLatencySelect(tableAlias: string) {
  const alias = safeLatencyColumnName(tableAlias);
  return `(
    SELECT COALESCE(
      MAX(CASE WHEN json_extract(value, '$.name') = 'stream_first_token' THEN json_extract(value, '$.startedAtMs') END),
      MAX(CASE WHEN json_extract(value, '$.name') = 'stream_first_chunk' THEN json_extract(value, '$.startedAtMs') END)
    )
    FROM request_log_details,
      json_each(request_log_details.stage_timings_json)
    WHERE request_log_details.request_log_id = ${alias}.id
  ) AS first_token_latency_ms`;
}

function toPublicRequestLogDetailRow(row: Record<string, unknown>) {
  return {
    request_headers: parseJsonObject(row.request_headers_json),
    forwarded_headers: parseJsonObject(row.forwarded_headers_json),
    request_body_text: nullableString(row.request_body_text),
    request_body_truncated: Boolean(row.request_body_truncated),
    request_body_bytes: numberValue(row.request_body_bytes),
    forwarded_body_text: nullableString(row.forwarded_body_text),
    forwarded_body_truncated: Boolean(row.forwarded_body_truncated),
    forwarded_body_bytes: numberValue(row.forwarded_body_bytes),
    upstream_status_code: numberValue(row.upstream_status_code) || null,
    upstream_headers: parseJsonObject(row.upstream_headers_json),
    upstream_body_text: nullableString(row.upstream_body_text),
    upstream_body_truncated: Boolean(row.upstream_body_truncated),
    upstream_body_bytes: numberValue(row.upstream_body_bytes),
    error_name: nullableString(row.error_name),
    error_message: nullableString(row.error_message),
    error_stack: nullableString(row.error_stack),
    error_cause: parseJsonValue(row.error_cause_json),
    detail: parseJsonValue(row.detail_json),
    stage_timings: parseStageTimings(row.stage_timings_json),
    created_at: nullableString(row.created_at),
    updated_at: nullableString(row.updated_at),
  };
}

function toPublicRequestLogRow(
  row: Record<string, unknown>,
): PublicRequestLogRow {
  return {
    id: String(row.id || ""),
    started_at: String(row.started_at || ""),
    method: String(row.method || ""),
    path: String(row.path || ""),
    request_type: String(row.request_type || ""),
    stream: Number(row.stream || 0),
    model: String(row.model || ""),
    status_code: Number(row.status_code || 0),
    latency_ms: Number(row.latency_ms || 0),
    first_token_latency_ms: nullableNumber(row.first_token_latency_ms),
    api_key_prefix: nullableString(row.api_key_prefix),
    api_key_name: nullableString(row.api_key_name),
    channel_name: nullableString(row.channel_name),
    credential_email: nullableString(row.credential_email),
    prompt_tokens: Number(row.prompt_tokens || 0),
    completion_tokens: Number(row.completion_tokens || 0),
    total_tokens: Number(row.total_tokens || 0),
    cached_tokens: Number(row.cached_tokens || 0),
    cache_hit_rate: cacheHitRate(
      Number(row.cached_tokens || 0),
      Number(row.prompt_tokens || 0),
    ),
    error_code: nullableString(row.error_code),
    requested_model: nullableString(row.requested_model),
    actual_model: nullableString(row.actual_model),
    model_match_status: String(row.model_match_status || "unknown"),
    model_evidence: parseJsonValue(row.model_evidence_json),
  };
}

function attachApiKeyNames(rows: Array<Record<string, unknown>>) {
  const apiKeyIds = [
    ...new Set(
      rows.map((row) => nullableString(row.api_key_id)).filter(Boolean),
    ),
  ];
  if (apiKeyIds.length === 0) {
    return rows;
  }

  const placeholders = apiKeyIds.map(() => "?").join(", ");
  const apiKeyRows = getMainDb()
    .prepare(`SELECT id, name FROM api_keys WHERE id IN (${placeholders})`)
    .all(...apiKeyIds) as Array<{ id: string; name: string }>;
  const namesById = new Map(
    apiKeyRows.map((row) => [String(row.id), String(row.name || "")]),
  );

  return rows.map((row) => {
    const apiKeyId = nullableString(row.api_key_id);
    return {
      ...row,
      api_key_name: apiKeyId
        ? namesById.get(apiKeyId) || nullableString(row.api_key_name)
        : nullableString(row.api_key_name),
    };
  });
}

function nullableString(value: unknown) {
  return value === null || value === undefined ? null : String(value);
}

function hasAnthropicUnifiedHeaders(headers: Record<string, string>) {
  return Object.keys(headers).some((name) =>
    name.toLowerCase().startsWith("anthropic-ratelimit-unified-"),
  );
}

function safeDetailJson(value: unknown) {
  try {
    return jsonStringify(value);
  } catch {
    return jsonStringify(String(value));
  }
}

function parseJsonObject(value: unknown): Record<string, string> | null {
  const parsed = parseJsonValue(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return Object.fromEntries(
    Object.entries(parsed as Record<string, unknown>).map(([key, item]) => [
      key,
      String(item ?? ""),
    ]),
  );
}

function parseStageTimings(value: unknown): StageTimingEntry[] {
  const parsed = parseJsonValue(value);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed
    .map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return null;
      }
      const row = item as Record<string, unknown>;
      return {
        name: String(row.name || ""),
        label: String(row.label || row.name || ""),
        startedAtMs: numberValue(row.startedAtMs),
        endedAtMs: numberValue(row.endedAtMs),
        durationMs: numberValue(row.durationMs),
      };
    })
    .filter((item): item is StageTimingEntry => Boolean(item?.name));
}

function parseJsonValue(value: unknown) {
  if (typeof value !== "string" || !value) {
    return null;
  }
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}
