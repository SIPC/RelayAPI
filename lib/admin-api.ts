import type {
  AdminOverviewStats,
  AntigravityCredentialRecord,
  AntigravityQuotaReport,
  ApiUpstreamProvider,
  ChannelRecord,
  ClaudeCredentialRecord,
  ClaudeQuotaReport as SharedClaudeQuotaReport,
  CodexUpstreamTransport,
  CreatedApiKey,
  PublicApiKey,
  CodexCredentialRecord,
  CredentialQuotaFloorState,
  CredentialProxyType,
  GlobalSettingsRecord,
  JsonValue,
  ProxyPoolRecord,
  QuotaBurnReport,
  UpstreamCredentialRecord,
  UpstreamOperation,
  UsageRankingReport,
} from "@/src/shared/types/entities";

export type ClaudeQuotaReport = SharedClaudeQuotaReport;
export type { AntigravityQuotaReport, QuotaBurnReport };

export type AdminListResponse<T> = {
  object: "list";
  data: T[];
};

export type AdminDeleteResponse = {
  id: string;
  deleted: true;
};

export type AdminApiErrorBody = {
  error?: {
    code?: string;
    message?: string;
    details?: unknown;
  };
  message?: string;
};

export class AdminApiError extends Error {
  status: number;
  code: string;
  details: unknown;

  constructor(input: {
    status: number;
    code: string;
    message: string;
    details?: unknown;
  }) {
    super(input.message);
    this.name = "AdminApiError";
    this.status = input.status;
    this.code = input.code;
    this.details = input.details;
  }
}

export type AdminDashboardRequestLogRow = {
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
};

export type RequestLogDetail = {
  diagnostics?: import("@/src/server/repositories/logs").PublicRequestLogDetail["diagnostics"];
  log: AdminDashboardRequestLogRow & {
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
    stage_timings: Array<{
      name: string;
      label: string;
      startedAtMs: number;
      endedAtMs: number;
      durationMs: number;
    }>;
    created_at: string | null;
    updated_at: string | null;
  } | null;
};

export type RequestLogStatusFilter = "all" | "success" | "error" | "stream";

export type RequestLogsPage = {
  object: "list";
  data: AdminDashboardRequestLogRow[];
  limit: number;
  page: number;
  offset: number;
  total: number;
  totalPages: number;
  summary: {
    errorCount: number;
    totalTokens: number;
    cachedTokens: number;
    cacheHitRate: number;
    avgLatencyMs: number;
  };
};

export type ApiKeyPayload = {
  name?: string;
  scopes?: string[];
  modelAllowlist?: string[];
  channelAllowlist?: string[];
  enabled?: boolean;
  tokenLimitDaily?: number | null;
  rateLimitPerMinute?: number | null;
  expiresAt?: string | null;
};

export type CredentialProxyPayload =
  | null
  | string
  | {
      enabled?: boolean;
      type?: CredentialProxyType;
      url?: string;
      host?: string;
      port?: number;
      username?: string;
      password?: string;
    };

export type ProxyPoolPayload = {
  name?: string;
  enabled?: boolean;
  type?: CredentialProxyType;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  notes?: string;
};

export type UpstreamCredentialPayload = {
  name?: string;
  provider?: ApiUpstreamProvider;
  apiKey?: string;
  enabled?: boolean;
  priority?: number;
  weight?: number;
  useGlobalProxy?: boolean;
  proxyPoolId?: string | null;
  proxy?: CredentialProxyPayload;
};

export type ChannelPayload = {
  provider?: ChannelRecord["provider"];
  name?: string;
  baseUrl?: string;
  credentialId?: string;
  credentialIds?: string[];
  enabled?: boolean;
  priority?: number;
  weight?: number;
  quotaWeighted?: boolean;
  modelAllowlist?: string[];
  capabilities?: UpstreamOperation[];
  status?: ChannelRecord["status"];
  healthScore?: number;
  cooldownUntil?: string | null;
};

export type OAuthStartResponse = {
  state: string;
  redirectUri: string;
  authUrl: string;
  proxyCheckMs?: number;
};

export type CodexQuotaStatus =
  | "unknown"
  | "exhausted"
  | "low"
  | "medium"
  | "high"
  | "full"
  | "not_cached";

export type CodexQuotaWindow = {
  id: string;
  label: string;
  used_percent: number | null;
  remaining_percent: number | null;
  reset_label: string;
  reset_at?: string | null;
  exhausted: boolean;
};

export type CodexQuotaReport = {
  provider: "codex";
  credential_id: string;
  account_id: string;
  email: string;
  plan_type: string;
  status: CodexQuotaStatus;
  windows: CodexQuotaWindow[];
  additional_windows: CodexQuotaWindow[];
  retrieved_at: string;
  cached: boolean;
  cache_state: "cached" | "fresh" | "missing";
  message?: string;
  raw?: unknown;
  quota_floor?: CredentialQuotaFloorState;
};

export type PruneRequestLogsResponse = {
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
};

export type AdminDashboardSnapshot = {
  apiKeys: PublicApiKey[];
  channels: ChannelRecord[];
  credentials: CodexCredentialRecord[];
  claudeCredentials: ClaudeCredentialRecord[];
  antigravityCredentials: AntigravityCredentialRecord[];
  upstreamCredentials: UpstreamCredentialRecord[];
  proxyPool: ProxyPoolRecord[];
  globalSettings: GlobalSettingsRecord;
  requestLogs: AdminDashboardRequestLogRow[];
  generatedAt: number;
};

export const WEB_AUTH_EXPIRED_EVENT = "relayapi:web-auth-expired";

let webAuthExpiredNotified = false;

type RequestJson = JsonValue | Record<string, unknown> | unknown[];

type AdminRequestInit = Omit<RequestInit, "body"> & {
  body?: RequestJson;
};

export async function adminRequest<T>(
  url: string,
  init: AdminRequestInit = {},
): Promise<T> {
  const { body, headers, ...rest } = init;
  const response = await fetch(url, {
    ...rest,
    credentials: rest.credentials ?? "same-origin",
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const parsed = await parseResponseBody(response);
  if (!response.ok) {
    const error = toAdminApiError(response, parsed);
    notifyWebAuthExpired(error);
    throw error;
  }
  return parsed as T;
}

export async function listApiKeys() {
  const result = await adminRequest<AdminListResponse<PublicApiKey>>(
    "/api/admin/api-keys",
  );
  return result.data;
}

export function createApiKey(payload: ApiKeyPayload = {}) {
  return adminRequest<CreatedApiKey>("/api/admin/api-keys", {
    method: "POST",
    body: payload,
  });
}

export function updateApiKey(id: string, payload: ApiKeyPayload) {
  return adminRequest<PublicApiKey>(`/api/admin/api-keys/${encodePath(id)}`, {
    method: "PATCH",
    body: payload,
  });
}

export function deleteApiKey(id: string) {
  return adminRequest<AdminDeleteResponse>(
    `/api/admin/api-keys/${encodePath(id)}`,
    { method: "DELETE" },
  );
}

export function listChannels() {
  return adminRequest<ChannelRecord[]>("/api/admin/channels");
}

export function createChannel(payload: ChannelPayload) {
  return adminRequest<ChannelRecord>("/api/admin/channels", {
    method: "POST",
    body: payload,
  });
}

export function updateChannel(id: string, payload: ChannelPayload) {
  return adminRequest<ChannelRecord>(`/api/admin/channels/${encodePath(id)}`, {
    method: "PATCH",
    body: payload,
  });
}

export function deleteChannel(id: string) {
  return adminRequest<AdminDeleteResponse>(
    `/api/admin/channels/${encodePath(id)}`,
    { method: "DELETE" },
  );
}

export function listCredentials() {
  return adminRequest<CodexCredentialRecord[]>("/api/admin/codex/credentials");
}

export function importCredentialJson(
  credential: Record<string, unknown>,
  filename?: string,
) {
  return adminRequest<CodexCredentialRecord>(
    "/api/admin/codex/credentials/import",
    {
      method: "POST",
      body: { credential, filename },
    },
  );
}

export function updateCredentialRouting(
  id: string,
  payload: {
    enabled?: boolean;
    priority?: number;
    weight?: number;
    fastEnabled?: boolean;
    useSiwc?: boolean;
    upstreamTransport?: CodexUpstreamTransport;
    userAgent?: string | null;
    useGlobalProxy?: boolean;
    proxyPoolId?: string | null;
    proxy?: CredentialProxyPayload;
  },
) {
  return adminRequest<CodexCredentialRecord>(
    `/api/admin/codex/credentials/${encodePath(id)}`,
    { method: "PATCH", body: payload },
  );
}

export function deleteCredential(id: string) {
  return adminRequest<AdminDeleteResponse>(
    `/api/admin/codex/credentials/${encodePath(id)}`,
    { method: "DELETE" },
  );
}

export function refreshCredential(id: string) {
  return adminRequest<CodexCredentialRecord>(
    `/api/admin/codex/credentials/${encodePath(id)}/refresh`,
    { method: "POST" },
  );
}

export function resetCredentialHealth(id: string) {
  return adminRequest<CodexCredentialRecord>(
    `/api/admin/codex/credentials/${encodePath(id)}/health`,
    { method: "POST" },
  );
}

export function downloadCredentialsExport(id?: string) {
  const path = id
    ? `/api/admin/codex/credentials/${encodePath(id)}/export`
    : "/api/admin/codex/credentials/export";
  return downloadAdminFile(path);
}

export function listUpstreamCredentials() {
  return adminRequest<AdminListResponse<UpstreamCredentialRecord>>(
    "/api/admin/upstream-credentials",
  ).then((result) => result.data);
}

export function createUpstreamCredential(
  payload: UpstreamCredentialPayload & { provider: ApiUpstreamProvider; apiKey: string },
) {
  return adminRequest<UpstreamCredentialRecord>("/api/admin/upstream-credentials", {
    method: "POST",
    body: payload,
  });
}

export function updateUpstreamCredential(id: string, payload: UpstreamCredentialPayload) {
  return adminRequest<UpstreamCredentialRecord>(
    `/api/admin/upstream-credentials/${encodePath(id)}`,
    { method: "PATCH", body: payload },
  );
}

export function deleteUpstreamCredential(id: string) {
  return adminRequest<AdminDeleteResponse>(
    `/api/admin/upstream-credentials/${encodePath(id)}`,
    { method: "DELETE" },
  );
}

export function listClaudeCredentials() {
  return adminRequest<ClaudeCredentialRecord[]>(
    "/api/admin/claude/credentials",
  );
}

export function importClaudeCredentialJson(
  credential: Record<string, unknown>,
  filename?: string,
) {
  return adminRequest<ClaudeCredentialRecord>(
    "/api/admin/claude/credentials/import",
    {
      method: "POST",
      body: { credential, filename },
    },
  );
}

export function updateClaudeCredentialRouting(
  id: string,
  payload: {
    enabled?: boolean;
    priority?: number;
    weight?: number;
    userAgent?: string | null;
    useGlobalProxy?: boolean;
    proxyPoolId?: string | null;
    proxy?: CredentialProxyPayload;
  },
) {
  return adminRequest<ClaudeCredentialRecord>(
    `/api/admin/claude/credentials/${encodePath(id)}`,
    { method: "PATCH", body: payload },
  );
}

export function deleteClaudeCredential(id: string) {
  return adminRequest<AdminDeleteResponse>(
    `/api/admin/claude/credentials/${encodePath(id)}`,
    { method: "DELETE" },
  );
}

export function refreshClaudeCredential(id: string) {
  return adminRequest<ClaudeCredentialRecord>(
    `/api/admin/claude/credentials/${encodePath(id)}/refresh`,
    { method: "POST" },
  );
}

export function resetClaudeCredentialHealth(id: string) {
  return adminRequest<ClaudeCredentialRecord>(
    `/api/admin/claude/credentials/${encodePath(id)}/health`,
    { method: "POST" },
  );
}

export function downloadClaudeCredentialsExport(id?: string) {
  const path = id
    ? `/api/admin/claude/credentials/${encodePath(id)}/export`
    : "/api/admin/claude/credentials/export";
  return downloadAdminFile(path);
}

export function getClaudeCredentialQuota(id: string) {
  return adminRequest<ClaudeQuotaReport>(
    `/api/admin/claude/credentials/${encodePath(id)}/quota`,
  );
}

export function getQuotaBurn(provider: "claude" | "codex", id: string) {
  return adminRequest<QuotaBurnReport>(
    `/api/admin/${provider}/credentials/${encodePath(id)}/quota-burn`,
  );
}

export function startClaudeOAuth(input: { proxyPoolId?: string } = {}) {
  return adminRequest<OAuthStartResponse>(
    "/api/admin/claude/credentials/oauth/start",
    { method: "POST", body: input },
  );
}

export function finishClaudeOAuth(callbackUrl: string, expectedState?: string) {
  return adminRequest<ClaudeCredentialRecord>(
    "/api/admin/claude/credentials/oauth/callback",
    {
      method: "POST",
      body: { callbackUrl, expectedState },
    },
  );
}

export function listAntigravityCredentials() {
  return adminRequest<AntigravityCredentialRecord[]>("/api/admin/antigravity/credentials");
}

export function startAntigravityOAuth() {
  return adminRequest<OAuthStartResponse>("/api/admin/antigravity/credentials/oauth/start", { method: "POST" });
}

export function finishAntigravityOAuth(callbackUrl: string) {
  return adminRequest<AntigravityCredentialRecord>("/api/admin/antigravity/credentials/oauth/callback", {
    method: "POST", body: { callbackUrl },
  });
}

export function updateAntigravityCredential(id: string, payload: { enabled?: boolean; priority?: number; weight?: number }) {
  return adminRequest<AntigravityCredentialRecord>(
    `/api/admin/antigravity/credentials/${encodePath(id)}`, { method: "PATCH", body: payload },
  );
}

export function deleteAntigravityCredential(id: string) {
  return adminRequest<AdminDeleteResponse>(
    `/api/admin/antigravity/credentials/${encodePath(id)}`, { method: "DELETE" },
  );
}

export function resetAntigravityCredentialHealth(id: string) {
  return adminRequest<AntigravityCredentialRecord>(
    `/api/admin/antigravity/credentials/${encodePath(id)}/health`, { method: "POST" },
  );
}

export function getAntigravityCredentialQuota(id: string) {
  return adminRequest<AntigravityQuotaReport>(
    `/api/admin/antigravity/credentials/${encodePath(id)}/quota`,
  );
}

export function refreshAntigravityCredential(id: string) {
  return adminRequest<AntigravityCredentialRecord>(
    `/api/admin/antigravity/credentials/${encodePath(id)}`, { method: "POST" },
  );
}

export function getCredentialQuota(
  id: string,
  options: { refresh?: boolean; raw?: boolean } = {},
) {
  const params = new URLSearchParams();
  if (options.refresh) {
    params.set("refresh", "1");
  }
  if (options.raw) {
    params.set("raw", "1");
  }
  const suffix = params.size ? `?${params.toString()}` : "";
  return adminRequest<CodexQuotaReport>(
    `/api/admin/codex/credentials/${encodePath(id)}/quota${suffix}`,
  );
}

export function startCodexOAuth(input: { mode?: "codex" | "siwc"; credentialId?: string; proxyPoolId?: string } = {}) {
  return adminRequest<OAuthStartResponse>(
    "/api/admin/codex/credentials/oauth/start",
    { method: "POST", body: input },
  );
}

export function finishCodexOAuth(callbackUrl: string, expectedState?: string) {
  return adminRequest<CodexCredentialRecord>(
    "/api/admin/codex/credentials/oauth/callback",
    {
      method: "POST",
      body: { callbackUrl, expectedState },
    },
  );
}

export function listProxyPoolItems() {
  return adminRequest<AdminListResponse<ProxyPoolRecord>>(
    "/api/admin/proxy-pool",
  ).then((result) => result.data);
}

export function createProxyPoolItem(payload: ProxyPoolPayload) {
  return adminRequest<ProxyPoolRecord>("/api/admin/proxy-pool", {
    method: "POST",
    body: payload,
  });
}

export function updateProxyPoolItem(id: string, payload: ProxyPoolPayload) {
  return adminRequest<ProxyPoolRecord>(
    `/api/admin/proxy-pool/${encodePath(id)}`,
    {
      method: "PATCH",
      body: payload,
    },
  );
}

export function probeProxyPoolItem(id: string) {
  return adminRequest<{
    exitIp: string | null;
    averageMs: number | null;
    failures: number;
    samples: number;
  }>(`/api/admin/proxy-pool/${encodePath(id)}`, { method: "POST" });
}

export function deleteProxyPoolItem(id: string) {
  return adminRequest<AdminDeleteResponse>(
    `/api/admin/proxy-pool/${encodePath(id)}`,
    { method: "DELETE" },
  );
}

export function logoutWebSession() {
  return adminRequest<{ authenticated: false }>("/api/auth/web-logout", {
    method: "POST",
  });
}

// fresh waits for a new computation instead of taking the server's last result.
export function getOverview(options: { fresh?: boolean } = {}) {
  const params = new URLSearchParams({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone });
  if (options.fresh) params.set("fresh", "1");
  return adminRequest<AdminOverviewStats>(`/api/admin/overview?${params}`);
}

export function getUsageRanking(input: { date: string; days: 1 | 7; timeZone: string }) {
  const params = new URLSearchParams({ date: input.date, days: String(input.days), tz: input.timeZone });
  return adminRequest<UsageRankingReport>(`/api/admin/usage-ranking?${params}`);
}

export function getGlobalSettings() {
  return adminRequest<GlobalSettingsRecord>("/api/admin/settings");
}

export function updateGlobalSettings(payload: {
  proxy?: CredentialProxyPayload;
  userAgent?: string | null;
  fullRequestLoggingEnabled?: boolean;
  codexAutoDisableRefreshExhausted?: boolean;
  requestLogRetentionDays?: number;
  requestLogDetailRetentionDays?: number;
  credentialQuotaFloorPercent?: number;
}) {
  return adminRequest<GlobalSettingsRecord>("/api/admin/settings", {
    method: "PATCH",
    body: payload,
  });
}

export function getRequestLogDetail(id: string) {
  return adminRequest<RequestLogDetail>(
    `/api/admin/request-logs/${encodePath(id)}`,
  );
}

export function pruneRequestLogs(payload: {
  summaryRetentionDays: number;
  detailRetentionDays: number;
  vacuum?: boolean;
}) {
  return adminRequest<PruneRequestLogsResponse>(
    "/api/admin/request-logs/prune",
    {
      method: "POST",
      body: payload,
    },
  );
}

export function getRequestLogsPage(
  options: {
    limit?: number;
    page?: number;
    query?: string;
    status?: RequestLogStatusFilter;
  } = {},
) {
  const params = new URLSearchParams({
    limit: String(options.limit ?? 50),
    page: String(options.page ?? 1),
  });
  if (options.query?.trim()) {
    params.set("query", options.query.trim());
  }
  if (options.status && options.status !== "all") {
    params.set("status", options.status);
  }
  return adminRequest<RequestLogsPage>(
    `/api/admin/request-logs?${params.toString()}`,
  );
}

export async function getRequestLogs(limit = 100) {
  const result = await getRequestLogsPage({ limit, page: 1 });
  return result.data;
}

export async function getDashboardSnapshot(
  options: { requestLogLimit?: number } = {},
): Promise<AdminDashboardSnapshot> {
  const requestLogLimit = options.requestLogLimit ?? 100;
  const [
    apiKeys,
    channels,
    credentials,
    claudeCredentials,
    antigravityCredentials,
    upstreamCredentials,
    proxyPool,
    globalSettings,
    requestLogs,
  ] = await Promise.all([
    listApiKeys(),
    listChannels(),
    listCredentials(),
    listClaudeCredentials(),
    listAntigravityCredentials(),
    listUpstreamCredentials(),
    listProxyPoolItems(),
    getGlobalSettings(),
    getRequestLogs(requestLogLimit),
  ]);

  return {
    apiKeys,
    channels,
    credentials,
    claudeCredentials,
    antigravityCredentials,
    upstreamCredentials,
    proxyPool,
    globalSettings,
    requestLogs,
    generatedAt: Date.now(),
  };
}

export function adminErrorMessage(error: unknown) {
  if (isWebAuthError(error)) {
    return "管理台会话已过期，请重新登录";
  }
  if (error instanceof AdminApiError) {
    return error.message;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export function isWebAuthError(error: unknown) {
  return error instanceof AdminApiError && error.code === "web_auth_required";
}

function notifyWebAuthExpired(error: unknown) {
  if (
    !isWebAuthError(error) ||
    webAuthExpiredNotified ||
    typeof window === "undefined"
  ) {
    return;
  }

  webAuthExpiredNotified = true;
  window.dispatchEvent(
    new CustomEvent(WEB_AUTH_EXPIRED_EVENT, {
      detail: { message: adminErrorMessage(error) },
    }),
  );
}

async function parseResponseBody(response: Response) {
  const text = await response.text();
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    if (response.ok) {
      return text;
    }
    return { message: text } satisfies AdminApiErrorBody;
  }
}

function toAdminApiError(response: Response, parsed: unknown) {
  const body = isObject(parsed) ? (parsed as AdminApiErrorBody) : null;
  const error = isObject(body?.error) ? body.error : null;
  const fallbackCode =
    response.status === 401
      ? "web_auth_required"
      : response.status || "request_failed";

  return new AdminApiError({
    status: response.status,
    code: String(error?.code || fallbackCode),
    message: String(
      error?.message ||
        body?.message ||
        response.statusText ||
        "Request failed",
    ),
    details: error?.details,
  });
}

async function downloadAdminFile(url: string) {
  const response = await fetch(url, { credentials: "same-origin" });
  if (!response.ok) {
    const parsed = await parseResponseBody(response);
    const error = toAdminApiError(response, parsed);
    notifyWebAuthExpired(error);
    throw error;
  }

  const blob = await response.blob();
  const filename = responseFilename(response) || "relayapi-export.json";
  const href = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = href;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(href);
  }
}

function responseFilename(response: Response) {
  const disposition = response.headers.get("Content-Disposition") || "";
  const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      return encoded;
    }
  }
  const quoted = disposition.match(/filename="([^\"]+)"/i)?.[1];
  if (quoted) {
    return quoted;
  }
  return disposition.match(/filename=([^;]+)/i)?.[1]?.trim();
}

function encodePath(value: string) {
  return encodeURIComponent(value);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
