import "server-only";

import { isFastServiceTierPlan } from "@/src/shared/codexPlan";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { serverConfig } from "@/src/server/config/env";
import { getMainDb } from "@/src/server/db/sqlite";
import { HttpError, logServerError } from "@/src/server/http/errors";
import { proxiedFetch } from "@/src/server/net/proxy";
import {
  deleteCodexCredential,
  getCodexCredentialWithTokens,
  listCodexCredentials,
  listCodexCredentialsWithTokens,
  updateCodexCredential,
  upsertCodexCredential,
} from "@/src/server/repositories/codexCredentials";
import { credentialUsageHealth } from "@/src/server/repositories/logs";
import { detachCredentialFromChannels } from "@/src/server/repositories/channels";
import { getProxyPoolItemById } from "@/src/server/repositories/proxyPool";
import {
  saveOAuthPendingState,
  takeOAuthPendingState,
} from "@/src/server/repositories/oauthPendingStates";
import { randomId, sha256 } from "@/src/server/services/crypto";
import { claimCodexRefresh, completeCodexRefresh, readCodexRefresh, releaseCodexRefresh } from "@/src/server/repositories/codexRefreshJournal";
import {
  getEffectiveCodexUserAgent,
  getGlobalProxySetting,
  normalizeCodexUserAgentInput,
} from "@/src/server/services/settings";
import { checkOAuthProxy, getProxyPoolCredentialProxy, oauthProxy, oauthProxyError, oauthProxyPoolId } from "@/src/server/services/proxyPool";
import type {
  CodexCredentialRecord,
  CodexCredentialWithTokens,
  CodexSiwcTokens,
  CodexTokenBundle,
  CodexUpstreamTransport,
  CredentialProxyConfig,
  CredentialProxyType,
} from "@/src/shared/types/entities";

const AUTH_URL = "https://auth.openai.com/oauth/authorize";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const OAUTH_SCOPE = "openid email profile offline_access";
const SIWC_AUTH_URL = "https://auth.openai.com/api/accounts/authorize";
const SIWC_TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const SIWC_RESOURCE = "https://api.openai.com/v1";
const SIWC_DIRECT_SCOPE = "chatgpt.tokens.use.direct";
const refreshFlights = new Map<string, Promise<Record<string, unknown>>>();

const OAUTH_STATE_TTL_MS = 15 * 60 * 1000;
const TOKEN_REFRESH_ERROR_PREFIX = "Codex token 自动刷新失败";
const TOKEN_REFRESH_METADATA_KEYS = [
  "token_refresh_attempt_count",
  "token_refresh_next_attempt_at",
  "token_refresh_last_attempt_at",
  "token_refresh_last_failed_at",
  "token_refresh_last_error",
  "token_refresh_exhausted",
  "token_refresh_exhausted_at",
  "token_refresh_auto_disabled",
] as const;
const USAGE_HEALTH_RESET_METADATA_KEY = "usage_health_reset_at";
let legacyImportAttempted = false;

export async function startOAuthLoginSession(input: { mode?: "codex" | "siwc"; credentialId?: string; proxyPoolId?: string } = {}) {
  if (input.mode !== undefined && input.mode !== "codex" && input.mode !== "siwc") {
    throw new HttpError(400, "invalid_oauth_mode", "OAuth mode must be codex or siwc");
  }
  const siwc = input.mode === "siwc";
  const credential = siwc ? getCodexCredentialWithTokens(input.credentialId || "") : null;
  if (siwc && (!credential?.tokens.access_token || !credential.tokens.refresh_token)) {
    throw new HttpError(400, "siwc_target_required", "SIWC must bind to an existing Codex OAuth credential");
  }
  if (siwc && input.proxyPoolId != null) {
    throw new HttpError(400, "siwc_proxy_inherited", "SIWC 沿用当前 Codex 凭据的代理，请在凭据设置中修改");
  }
  const proxyPoolId = oauthProxyPoolId(credential ? (credential.proxy?.enabled ? null : credential.proxyPoolId) : input.proxyPoolId);
  const proxy = proxyPoolId ? oauthProxy(proxyPoolId) : credential ? resolveCredentialProxy(credential) : getGlobalProxySetting();
  const proxyCheckMs = await checkOAuthProxy(siwc ? SIWC_TOKEN_URL : TOKEN_URL, proxy);
  if (proxyPoolId) oauthProxyPoolId(proxyPoolId);
  if (credential && getCodexCredentialWithTokens(credential.id)?.updatedAt !== credential.updatedAt) {
    throw new HttpError(409, "siwc_target_changed", "检测期间账号设置已变更，请重新生成链接");
  }
  const state = generateRandomState();
  const { codeVerifier, codeChallenge } = generatePkce();
  const redirectUri = siwc ? "http://127.0.0.1:1455/auth/callback" : serverConfig.codexRedirectUri;
  const createdAt = Date.now();
  const expiresAt = createdAt + (siwc ? 5 * 60_000 : OAUTH_STATE_TTL_MS);
  const deviceId = credential?.tokens.siwc?.device_id || crypto.randomUUID();
  const savedClientId = credential?.tokens.siwc?.client_id || "";
  const epoch = crypto.randomUUID();
  const context = siwc && credential ? {
    mode: "siwc", credentialId: credential.id, accountId: credential.accountId,
    createdAt: credential.createdAt, epoch, deviceId, savedClientId,
  } : {};
  if (credential) updateCodexCredential(credential.id, { metadata: { ...credential.metadata, siwc_binding_epoch: epoch } });
  // Persist pending PKCE state because Next route handlers may run in a
  // different worker/module instance between URL generation and callback paste.
  saveOAuthPendingState({
    state,
    provider: "codex",
    codeVerifier,
    codeChallenge,
    redirectUri,
    createdAt: new Date(createdAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    context: { ...context, proxyPoolId },
  });
  const params = new URLSearchParams({
    client_id: savedClientId || "dynamic_agent_client", response_type: "code", redirect_uri: redirectUri,
    resource: SIWC_RESOURCE, scope: `openid profile email offline_access resource.invoke ${SIWC_DIRECT_SCOPE}`,
    state, code_challenge: codeChallenge, code_challenge_method: "S256", nonce: crypto.randomBytes(32).toString("base64url"),
    ext_agent_host_id: `urn:uuid:${deviceId.toLowerCase()}`,
  });
  if (!savedClientId) params.set("agent_name_hint", "CLIProxyAPI");
  return {
    state,
    redirectUri,
    proxyCheckMs,
    authUrl: siwc ? `${SIWC_AUTH_URL}?${params}` : createAuthUrl({ state, codeChallenge, redirectUri }),
  };
}

function createAuthUrl(input: {
  state: string;
  codeChallenge: string;
  redirectUri?: string;
}) {
  // Keep this parameter set and encoding aligned with CLIProxyAPI's
  // internal/auth/codex/openai_auth.go GenerateAuthURL implementation.
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: input.redirectUri || serverConfig.codexRedirectUri,
    scope: OAUTH_SCOPE,
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: "S256",
    prompt: "login",
    id_token_add_organizations: "true",
    codex_cli_simplified_flow: "true",
  });
  return `${AUTH_URL}?${params.toString()}`;
}

export async function finishOAuthCallback(searchParams: URLSearchParams) {
  for (const key of ["state", "code", "client_id", "error"]) {
    if (searchParams.getAll(key).length > 1) throw new HttpError(400, "invalid_oauth_callback", "Duplicate OAuth callback parameters");
  }
  const error =
    searchParams.get("error") || searchParams.get("error_description");
  if (error) {
    throw new HttpError(400, "codex_oauth_error", "OAuth authorization was denied or failed");
  }

  const code = searchParams.get("code");
  const state = searchParams.get("state");
  if (!code || !state) {
    throw new HttpError(
      400,
      "invalid_oauth_callback",
      "OAuth callback must include code and state",
    );
  }
  const pending = takePendingOAuthState(state);
  if (!pending) {
    throw new HttpError(
      400,
      "expired_oauth_state",
      "Unknown or expired OAuth state. Start OAuth again.",
    );
  }
  if (pending.context?.mode === "siwc") {
    return finishSiwcCallback(code, searchParams.get("client_id") || "", pending);
  }
  return exchangeCodeForTokens({
    code,
    codeVerifier: pending.codeVerifier,
    redirectUri: pending.redirectUri,
    proxyPoolId: oauthProxyPoolId(pending.context?.proxyPoolId),
  });
}

export function parseOAuthCallbackInput(input: unknown) {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw) {
    throw new HttpError(
      400,
      "missing_callback_url",
      "Paste the localhost callback URL or query string returned by Codex OAuth",
    );
  }

  // Match CLIProxyAPI's misc.ParseOAuthCallback tolerance: accept full URLs,
  // ?query strings, host/path snippets, and raw code=...&state=... pairs.
  let candidate = raw;
  if (!candidate.includes("://")) {
    if (candidate.startsWith("?")) {
      candidate = `http://localhost${candidate}`;
    } else if (
      /[/?#]/.test(candidate) ||
      (candidate.includes(":") && !candidate.includes("="))
    ) {
      candidate = `http://${candidate}`;
    } else if (candidate.includes("=")) {
      candidate = `http://localhost/?${candidate.replace(/^&+/, "")}`;
    } else {
      throw new HttpError(400, "invalid_callback_url", "Invalid callback URL");
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new HttpError(400, "invalid_callback_url", "Invalid callback URL");
  }

  const params = new URLSearchParams(parsed.searchParams);
  if (parsed.hash) {
    const fragment = parsed.hash.replace(/^#/, "");
    const fragmentParams = new URLSearchParams(fragment);
    for (const key of ["code", "state", "client_id", "error", "error_description"]) {
      if (!params.get(key) && fragmentParams.get(key)) {
        params.set(key, fragmentParams.get(key) || "");
      }
    }
  }

  const code = params.get("code") || "";
  if (code.includes("#") && !params.get("state")) {
    const [cleanCode, state] = code.split("#", 2);
    params.set("code", cleanCode);
    params.set("state", state || "");
  }

  if (
    !params.get("code") &&
    !params.get("error") &&
    !params.get("error_description")
  ) {
    throw new HttpError(
      400,
      "callback_missing_code",
      "Callback URL missing code",
    );
  }

  return params;
}

export async function listPublicCodexCredentials() {
  await importLegacyCredentialsOnce();
  const credentials = listCodexCredentials();
  const healthByCredentialId = credentialUsageHealth(
    credentials.map((credential) => credential.id),
    { resetSinceById: credentialUsageHealthResetMap(credentials) },
  );
  return credentials.map((credential) => ({
    ...credential,
    usageHealth: healthByCredentialId[credential.id],
  }));
}

export function patchCodexCredentialRouting(
  id: string,
  input: {
    enabled?: boolean;
    priority?: number;
    weight?: number;
    fastEnabled?: boolean;
    useSiwc?: boolean;
    httpToWebsockets?: boolean;
    upstreamTransport?: CodexUpstreamTransport;
    userAgent?: string | null;
    useGlobalProxy?: boolean;
    proxyPoolId?: string | null;
    proxy?: unknown;
  },
) {
  const existing = getCodexCredentialWithTokens(id);
  if (!existing) {
    throw new HttpError(
      404,
      "codex_credential_not_found",
      "Codex credential not found",
    );
  }
  if (input.useSiwc === true && !existing.tokens.siwc?.access_token) {
    throw new HttpError(400, "siwc_credentials_missing", "Bind SIWC before enabling it");
  }
  const fastEnabled = validateFastSetting(existing.planType, input.fastEnabled);
  const upstreamTransport = Object.hasOwn(input, "upstreamTransport")
    ? normalizeCodexUpstreamTransport(input.upstreamTransport)
    : undefined;
  const proxyPatch = Object.hasOwn(input, "proxy")
    ? { proxy: normalizeCredentialProxyPatch(input.proxy, existing.proxy) }
    : {};
  const userAgentPatch = Object.hasOwn(input, "userAgent")
    ? { userAgent: normalizeCodexUserAgentInput(input.userAgent) }
    : {};
  const proxyPoolPatch = Object.hasOwn(input, "proxyPoolId")
    ? { proxyPoolId: normalizeProxyPoolId(input.proxyPoolId) }
    : {};
  const updated = updateCodexCredential(id, {
    ...(input.enabled !== undefined ? { enabled: Boolean(input.enabled) } : {}),
    ...(input.priority !== undefined
      ? { priority: normalizeInteger(input.priority, 100) }
      : {}),
    ...(input.weight !== undefined
      ? { weight: Math.max(1, normalizeInteger(input.weight, 1)) }
      : {}),
    ...(fastEnabled !== undefined ? { fastEnabled } : {}),
    ...(input.useSiwc !== undefined || input.httpToWebsockets !== undefined ? { metadata: {
      ...existing.metadata,
      ...(input.useSiwc !== undefined ? { use_siwc: Boolean(input.useSiwc) } : {}),
      ...(input.httpToWebsockets !== undefined ? { http_to_websockets: Boolean(input.httpToWebsockets) } : {}),
    } } : {}),
    ...(upstreamTransport !== undefined ? { upstreamTransport } : {}),
    ...userAgentPatch,
    ...(input.useGlobalProxy !== undefined
      ? { useGlobalProxy: Boolean(input.useGlobalProxy) }
      : {}),
    ...proxyPoolPatch,
    ...proxyPatch,
  });
  if (!updated) {
    throw new HttpError(
      404,
      "codex_credential_not_found",
      "Codex credential not found",
    );
  }
  return publicCredential(updated);
}

export function resolveCredentialProxy(input: {
  proxy: CredentialProxyConfig | null;
  proxyPoolId: string | null;
  useGlobalProxy: boolean;
}) {
  if (input.proxy?.enabled) {
    return input.proxy;
  }
  const pooledProxy = getProxyPoolCredentialProxy(input.proxyPoolId);
  if (pooledProxy?.enabled) {
    return pooledProxy;
  }
  return input.useGlobalProxy ? getGlobalProxySetting() : null;
}

export async function removeCodexCredential(id: string) {
  detachCredentialFromChannels(id, "codex");
  if (!deleteCodexCredential(id)) {
    throw new HttpError(
      404,
      "codex_credential_not_found",
      "Codex credential not found",
    );
  }
}

export async function refreshCodexCredential(id: string) {
  // Admin callers receive only public credential metadata; token plaintext stays server-side.
  return publicCredential(await refreshCodexCredentialWithTokens(id));
}

export async function resetCodexCredentialHealth(id: string) {
  await importLegacyCredentialsOnce();
  const credential = getCodexCredentialWithTokens(id);
  if (!credential) {
    throw new HttpError(
      404,
      "codex_credential_not_found",
      "Codex credential not found",
    );
  }
  const updated = updateCodexCredential(id, {
    cooldownUntil: null,
    lastError: isCodexTokenRefreshError(credential)
      ? credential.lastError
      : null,
    metadata: {
      ...credential.metadata,
      [USAGE_HEALTH_RESET_METADATA_KEY]: new Date().toISOString(),
    },
  });
  if (!updated) {
    throw new HttpError(
      404,
      "codex_credential_not_found",
      "Codex credential not found",
    );
  }
  return publicCredential(updated);
}

export async function refreshCodexCredentialForScheduler(id: string) {
  return refreshCodexCredentialWithTokens(id, true);
}

export async function exportCodexCredentials() {
  await importLegacyCredentialsOnce();
  return {
    type: "relayapi_codex_credentials_export",
    version: 1,
    exported_at: new Date().toISOString(),
    credentials: listCodexCredentialsWithTokens().map(
      exportCodexCredentialJson,
    ),
  };
}

export async function exportCodexCredential(id: string) {
  await importLegacyCredentialsOnce();
  const credential = getCodexCredentialWithTokens(id);
  if (!credential) {
    throw new HttpError(
      404,
      "codex_credential_not_found",
      "Codex credential not found",
    );
  }
  return exportCodexCredentialJson(credential);
}

export function importCodexCredentialFromJson(
  input: unknown,
  options: { filename?: string } = {},
) {
  const raw = objectValue(input);
  if (!raw) {
    throw new HttpError(
      400,
      "invalid_codex_credential_json",
      "Uploaded Codex credential must be a JSON object",
    );
  }

  const { parsed, sourceFormat } = normalizeImportedCodexCredential(raw);
  const type = stringValue(parsed.type);

  const tokens: CodexTokenBundle = {
    access_token: stringValue(parsed.access_token),
    refresh_token: stringValue(parsed.refresh_token),
    id_token: stringValue(parsed.id_token),
    expired: stringValue(parsed.expired || parsed.expire),
    last_refresh: stringValue(parsed.last_refresh),
    siwc: importedSiwcTokens(parsed),
  };
  if (!tokens.refresh_token && !tokens.access_token) {
    throw new HttpError(
      400,
      "missing_codex_tokens",
      "Uploaded Codex credential must include access_token or refresh_token",
    );
  }

  const accessClaims = decodeJwtPayload(tokens.access_token);
  const idClaims = decodeJwtPayload(tokens.id_token);
  const accessAuth = objectValue(accessClaims?.["https://api.openai.com/auth"]);
  const idAuth = objectValue(idClaims?.["https://api.openai.com/auth"]);
  const profile = objectValue(accessClaims?.["https://api.openai.com/profile"]);
  const auth = idAuth || accessAuth;
  const email =
    stringValue(parsed.email) ||
    stringValue(idClaims?.email) ||
    stringValue(profile?.email);
  const accountId =
    stringValue(parsed.account_id) ||
    stringValue(parsed.accountId) ||
    stringValue(auth?.chatgpt_account_id) ||
    stringValue(auth?.chatgpt_user_id);
  const planType =
    stringValue(parsed.plan_type) ||
    stringValue(parsed.planType) ||
    stringValue(auth?.chatgpt_plan_type) ||
    (type === "codex" ? planTypeFromCredentialName(stringValue(parsed.name)) : "") ||
    planTypeFromImportedType(type) ||
    planTypeFromCredentialName(stringValue(parsed.name));
  const id =
    stringValue(parsed.id) || createCredentialId({ email, accountId, tokens });

  const proxy = Object.hasOwn(parsed, "proxy")
    ? normalizeCredentialProxyPatch(parsed.proxy, null)
    : undefined;
  const enabled = booleanValue(parsed.enabled);
  const disabled = booleanValue(parsed.disabled);
  const metadata = objectValue(parsed.metadata);
  const fastEnabled = validateFastSetting(planType, parsed.fast_enabled ?? parsed.fastEnabled ?? metadata?.fast_service_tier);
  const upstreamTransport =
    parsed.upstream_transport ?? parsed.upstreamTransport;
  const httpToWebsockets = booleanValue(parsed.http_to_websockets ?? parsed.httpToWebsockets);
  const useGlobalProxy = booleanValue(
    parsed.use_global_proxy ?? parsed.useGlobalProxy,
  );
  const userAgent = Object.hasOwn(parsed, "user_agent")
    ? normalizeCodexUserAgentInput(parsed.user_agent)
    : Object.hasOwn(parsed, "userAgent")
      ? normalizeCodexUserAgentInput(parsed.userAgent)
      : undefined;
  const saved = upsertCodexCredential({
    id,
    email,
    accountId,
    planType,
    tokens,
    proxy,
    ...(enabled !== undefined
      ? { enabled }
      : disabled !== undefined
        ? { enabled: !disabled }
        : {}),
    ...(parsed.priority !== undefined
      ? { priority: normalizeInteger(parsed.priority, 100) }
      : {}),
    ...(parsed.weight !== undefined
      ? { weight: Math.max(1, normalizeInteger(parsed.weight, 1)) }
      : {}),
    metadata: {
      ...(metadata || {}),
      siwc: undefined,
      ...(tokens.siwc ? { use_siwc: booleanValue(parsed.use_siwc ?? metadata?.use_siwc) ?? false,
        siwc_connected: true, siwc_expires_at: tokens.siwc.expires_at } : {}),
      imported_from: "web_upload",
      import_format: sourceFormat,
      import_filename: options.filename,
      imported_at: new Date().toISOString(),
      source_disabled: parsed.disabled,
      ...(fastEnabled !== undefined ? { fast_service_tier: fastEnabled } : {}),
      ...(httpToWebsockets !== undefined ? { http_to_websockets: httpToWebsockets } : {}),
      ...(upstreamTransport !== undefined
        ? {
            upstream_transport:
              normalizeCodexUpstreamTransport(upstreamTransport),
          }
        : {}),
      ...(useGlobalProxy !== undefined
        ? { use_global_proxy: useGlobalProxy }
        : {}),
      ...(userAgent !== undefined ? { user_agent: userAgent } : {}),
    },
  });
  if (!saved) {
    throw new Error("Failed to import Codex credential");
  }
  return publicCredential(saved);
}

async function refreshCodexCredentialWithTokens(id: string, scheduled = false) {
  const credential = getCodexCredentialWithTokens(id);
  if (!credential) {
    throw new HttpError(
      404,
      "codex_credential_not_found",
      "Codex credential not found",
    );
  }
  if (!credential.tokens.refresh_token && !credential.tokens.siwc?.refresh_token) {
    throw new HttpError(
      400,
      "missing_refresh_token",
      "Saved Codex credential does not contain a refresh token",
    );
  }
  let failure: unknown;
  // Partitions rotate independently: persist one success even if the other fails.
  for (const siwc of [false, true]) {
    const current = getCodexCredentialWithTokens(id);
    if (!current) throw new HttpError(404, "codex_credential_not_found", "Codex credential not found");
    const refreshToken = siwc ? current.tokens.siwc?.refresh_token : current.tokens.refresh_token;
    if (!refreshToken) continue;
    const due = siwc ? codexSiwcRefreshDueAt(current) : codexOuterRefreshDueAt(current);
    if (scheduled && (!Number.isFinite(due) || due > Date.now())) continue;
    try {
      await refreshCodexPartition(current, siwc);
    } catch (error) {
      failure ||= error;
    }
  }
  if (failure) {
    logServerError(failure, { operation: "codex.refresh_token", metadata: codexCredentialLogMetadata(credential) });
    throw failure;
  }
  return clearCodexTokenRefreshState(getCodexCredentialWithTokens(id)!);
}

export function codexOuterRefreshDueAt(credential: CodexCredentialWithTokens) {
  const last = Date.parse(credential.tokens.last_refresh);
  return Math.max(Date.parse(credential.tokens.expired) - 4 * 86_400_000, Number.isFinite(last) ? last + 3_600_000 : 0);
}

export function codexSiwcRefreshDueAt(credential: CodexCredentialWithTokens) {
  const siwc = credential.tokens.siwc;
  if (!siwc?.refresh_token) return NaN;
  const rawWindow = siwc.earliest_refresh_at;
  const numeric = typeof rawWindow === "number" || (typeof rawWindow === "string" && /^\d+(?:\.\d+)?$/.test(rawWindow));
  const window = numeric ? Number(rawWindow) * 1000 : Date.parse(String(rawWindow || ""));
  const expiry = Date.parse(siwc.expires_at || siwc.expired);
  return Math.max(Number.isFinite(expiry) ? expiry - 300_000 : 0, Number.isFinite(window) ? window : 0);
}

async function refreshCodexPartition(credential: CodexCredentialWithTokens, siwc: boolean) {
  const section = credential.tokens.siwc;
  const clientId = siwc ? section?.client_id || "" : CLIENT_ID;
  const refreshToken = siwc ? section?.refresh_token || "" : credential.tokens.refresh_token;
  if (!clientId || clientId === "dynamic_agent_client") throw new HttpError(400, "siwc_registration_missing", "Reconnect SIWC to obtain an issued client ID");
  if (siwc && section?.earliest_refresh_at) {
    const earliest = typeof section.earliest_refresh_at === "number" || /^\d+(?:\.\d+)?$/.test(section.earliest_refresh_at)
      ? Number(section.earliest_refresh_at) * 1000 : Date.parse(section.earliest_refresh_at);
    if (earliest > Date.now()) throw new HttpError(409, "siwc_refresh_deferred", "SIWC renewal is deferred until the provider's refresh window");
  }
  const body = new URLSearchParams({ client_id: clientId, grant_type: "refresh_token", refresh_token: refreshToken,
    ...(siwc ? { resource: SIWC_RESOURCE } : { scope: "openid profile email" }) });
  const key = sha256(JSON.stringify([siwc ? "siwc" : "codex", clientId, refreshToken]));
  let flight = refreshFlights.get(key);
  if (!flight) {
    flight = rotateCodexGrant(key, () => tokenRequest(body, resolveCredentialProxy(credential),
      getEffectiveCodexUserAgent(credential), siwc));
    refreshFlights.set(key, flight);
    void flight.then(() => refreshFlights.delete(key), () => refreshFlights.delete(key));
  }
  const response = await flight;
  withCodexCredentialWrite(() => {
    for (const holder of listCodexCredentialsWithTokens()) {
      if (siwc) {
        if (holder.tokens.siwc?.refresh_token !== refreshToken || holder.tokens.siwc.client_id !== clientId) continue;
        saveSiwcResponse(holder, response, clientId, holder.tokens.siwc.device_id);
      } else if (holder.tokens.refresh_token === refreshToken) {
        saveTokenResponse(response, holder);
      }
    }
  });
}

function withCodexCredentialWrite<T>(write: () => T): T {
  const db = getMainDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

async function rotateCodexGrant(key: string, request: () => Promise<Record<string, unknown>>) {
  if (!claimCodexRefresh(key)) {
    const receipt = readCodexRefresh<Record<string, unknown>>(key);
    if (receipt?.error === "codex_refresh_rejected") throw new HttpError(401, "codex_refresh_rejected", "OAuth refresh grant was rejected; sign in again");
    const expires = Number(receipt?.received_at_ms) + Number(receipt?.expires_in) * 1000;
    if (receipt && expires > Date.now()) return receipt;
    throw new HttpError(409, "codex_refresh_outcome_unknown", "Refresh outcome is unknown or its receipt expired. Import fresh tokens or sign in again; the old grant will not be replayed.");
  }
  try {
    const response = await request();
    completeCodexRefresh(key, response);
    return response;
  } catch (error) {
    if (error instanceof HttpError && error.code === "codex_refresh_rejected") {
      completeCodexRefresh(key, { error: "codex_refresh_rejected" });
      throw error;
    }
    let cause = error;
    for (let depth = 0; cause && typeof cause === "object" && depth < 6; depth++) {
      const detail = cause as { code?: string; cause?: unknown };
      if (["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"].includes(detail.code || "")) {
        releaseCodexRefresh(key);
        throw new HttpError(502, "codex_refresh_presend_failed", "OAuth refresh failed before connecting to the provider; retry is safe");
      }
      cause = detail.cause;
    }
    throw new HttpError(409, "codex_refresh_outcome_unknown", "OAuth refresh outcome is unknown. Import fresh tokens or sign in again; the old grant will not be replayed.");
  }
}

export async function ensureFreshCredential(id: string, options: { useSiwc?: boolean } = {}) {
  if (!id) {
    throw new HttpError(
      503,
      "missing_channel_credential",
      "Selected channel has no bound Codex credential",
    );
  }
  let credential = getCodexCredentialWithTokens(id);
  if (!credential) {
    throw new HttpError(
      503,
      "codex_credential_not_found",
      "Selected channel credential was not found",
    );
  }
  if (options.useSiwc ?? credential.metadata.use_siwc === true) {
    if (!credential.tokens.siwc?.access_token) throw new HttpError(401, "siwc_credentials_missing", "Reconnect Sign in with ChatGPT");
    if (codexSiwcRefreshDueAt(credential) <= Date.now()) {
      await refreshCodexPartition(credential, true);
      credential = getCodexCredentialWithTokens(id)!;
    }
    if (Date.parse(credential.tokens.siwc!.expired) <= Date.now()) throw new HttpError(503, "siwc_token_expired", "SIWC token is expired and waiting for renewal");
    return credential;
  }
  const expiresAt = Date.parse(
    credential.expiresAt || credential.tokens.expired || "",
  );
  if (!Number.isFinite(expiresAt) || expiresAt > Date.now()) {
    return credential;
  }
  throw new HttpError(
    503,
    credential.metadata.token_refresh_exhausted === true
      ? "codex_token_refresh_exhausted"
      : "codex_token_expired",
    credential.metadata.token_refresh_exhausted === true
      ? "Codex credential token refresh has exhausted its retry budget"
      : "Codex credential token is expired and waiting for scheduled refresh",
  );
}

async function exchangeCodeForTokens(input: {
  code: string;
  codeVerifier: string;
  redirectUri: string;
  proxyPoolId: string | null;
}) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: CLIENT_ID,
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
  });
  let response;
  try {
    response = await tokenRequest(body, oauthProxy(input.proxyPoolId) ?? getGlobalProxySetting());
  } catch (error) {
    if (input.proxyPoolId) oauthProxyError(error);
    logServerError(error, {
      operation: "codex.oauth.exchange_token",
      metadata: {
        redirectUri: input.redirectUri,
        useGlobalProxyFallback: true,
      },
    });
    throw error;
  }
  return publicCredential(saveTokenResponse(response, null, oauthProxyPoolId(input.proxyPoolId)));
}

async function tokenRequest(
  body: URLSearchParams,
  proxy: CredentialProxyConfig | null,
  userAgent = getEffectiveCodexUserAgent(),
  siwc = false,
) {
  const response = await proxiedFetch(
    siwc ? SIWC_TOKEN_URL : TOKEN_URL,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
        "User-Agent": userAgent,
      },
      body,
      signal: AbortSignal.timeout(Math.min(serverConfig.requestTimeoutMs, 30_000)),
    },
    proxy,
    { retry: false },
  );
  const text = await response.text();
  const parsed = objectValue(parseMaybeJson<unknown>(text));
  if (!response.ok) {
    const detail = objectValue(parsed?.error);
    const code = stringValue(detail?.code || detail?.type || parsed?.error);
    const rejected = body.get("grant_type") === "refresh_token" &&
      ["invalid_grant", "invalid_client", "refresh_token_reused", "refresh_token_expired", "refresh_token_invalidated"].includes(code);
    throw new HttpError(
      response.status,
      rejected ? "codex_refresh_rejected" : "codex_token_request_failed",
      `Token request failed with HTTP ${response.status}`,
    );
  }
  const expiresIn = Number(parsed?.expires_in);
  const refresh = body.get("grant_type") === "refresh_token";
  if (!parsed || !stringValue(parsed.access_token).trim() ||
    ((refresh || siwc) && !stringValue(parsed.refresh_token).trim()) ||
    !Number.isInteger(expiresIn) || expiresIn <= 0 || expiresIn > 9_000_000_000 ||
    (!siwc && typeof parsed.expires_in !== "number") ||
    (parsed.id_token !== undefined && typeof parsed.id_token !== "string") ||
    (siwc && !refresh && !stringValue(parsed.id_token).trim()) ||
    (siwc && (!refresh || Object.hasOwn(parsed, "scope")) &&
      !stringValue(parsed.scope).split(/\s+/).includes(SIWC_DIRECT_SCOPE))) {
    throw new HttpError(502, "codex_token_response_invalid", "OAuth token response is invalid");
  }
  return { ...parsed, expires_in: expiresIn, received_at_ms: Date.now() };
}

function saveTokenResponse(
  tokenResponse: Record<string, unknown>,
  previous: CodexCredentialWithTokens | null,
  proxyPoolId: string | null = null,
) {
  const claims = decodeJwtPayload(
    stringValue(tokenResponse.id_token) || previous?.tokens.id_token || "",
  );
  const codexAuth = objectValue(claims?.["https://api.openai.com/auth"]);
  const now = new Date(Number(tokenResponse.received_at_ms) || Date.now());
  const expiresIn = numberValue(tokenResponse.expires_in) || 3600;
  const tokens: CodexTokenBundle = {
    access_token:
      stringValue(tokenResponse.access_token) ||
      previous?.tokens.access_token ||
      "",
    refresh_token:
      stringValue(tokenResponse.refresh_token) ||
      previous?.tokens.refresh_token ||
      "",
    id_token:
      stringValue(tokenResponse.id_token) || previous?.tokens.id_token || "",
    expired: new Date(now.getTime() + expiresIn * 1000).toISOString(),
    last_refresh: now.toISOString(),
    ...(previous?.tokens.siwc ? { siwc: previous.tokens.siwc } : {}),
  };
  const email = stringValue(claims?.email) || previous?.email || "";
  const accountId =
    stringValue(codexAuth?.chatgpt_account_id) || previous?.accountId || "";
  const planType =
    stringValue(codexAuth?.chatgpt_plan_type) || previous?.planType || "";
  const id = previous?.id || createCredentialId({ email, accountId, tokens });
  const existing = proxyPoolId ? getCodexCredentialWithTokens(id) : null;
  const saved = upsertCodexCredential({
    id,
    email,
    accountId,
    planType,
    tokens,
    metadata: {
      imported_from: previous?.metadata?.imported_from || undefined,
      ...(proxyPoolId && !existing?.proxyPoolId && !existing?.proxy?.enabled ? { proxy_pool_id: proxyPoolId } : {}),
    },
  });
  if (!saved) {
    throw new Error("Failed to save Codex credential");
  }
  return saved;
}

async function finishSiwcCallback(code: string, callbackClientId: string, pending: NonNullable<ReturnType<typeof takeOAuthPendingState>>) {
  const context = pending.context!;
  const savedClientId = stringValue(context.savedClientId);
  const clientId = savedClientId || callbackClientId.trim();
  if (!clientId || clientId === "dynamic_agent_client" || (savedClientId && callbackClientId && callbackClientId !== savedClientId)) {
    throw new HttpError(400, "siwc_invalid_client_id", "SIWC callback requires the issued client ID from this registration");
  }
  const target = () => {
    const current = getCodexCredentialWithTokens(stringValue(context.credentialId));
    if (!current || current.createdAt !== context.createdAt || current.accountId !== context.accountId ||
      current.metadata.siwc_binding_epoch !== context.epoch) {
      throw new HttpError(409, "siwc_target_changed", "SIWC binding target changed; start again");
    }
    return current;
  };
  const credential = target();
  const poolId = credential.proxy?.enabled ? null : credential.proxyPoolId;
  if (context.proxyPoolId && poolId !== context.proxyPoolId) {
    throw new HttpError(409, "siwc_target_changed", "账号代理已变更，请重新生成授权链接");
  }
  const proxy = poolId ? oauthProxy(poolId) : resolveCredentialProxy(credential);
  const response = await tokenRequest(new URLSearchParams({ grant_type: "authorization_code", client_id: clientId,
    code, code_verifier: pending.codeVerifier, redirect_uri: pending.redirectUri, resource: SIWC_RESOURCE }),
  proxy, getEffectiveCodexUserAgent(credential), true).catch(error => {
    if (proxy?.enabled) oauthProxyError(error);
    throw error;
  });
  const saved = withCodexCredentialWrite(() => saveSiwcResponse(target(), response, clientId, stringValue(context.deviceId), true));
  return publicCredential(saved);
}

function saveSiwcResponse(credential: CodexCredentialWithTokens, response: Record<string, unknown>, clientId: string, deviceId: string, activate = false) {
  const now = Number(response.received_at_ms) || Date.now();
  const ttl = Number(response.expires_in) * 1000;
  const previous = credential.tokens.siwc;
  const siwc: CodexSiwcTokens = {
    access_token: stringValue(response.access_token), refresh_token: stringValue(response.refresh_token),
    id_token: stringValue(response.id_token) || previous?.id_token || "", client_id: clientId, device_id: deviceId,
    scope: stringValue(response.scope) || previous?.scope || "",
    expires_at: new Date(now + ttl).toISOString(),
    expired: new Date(now + (ttl > 180_000 ? ttl - 180_000 : ttl)).toISOString(),
    last_refresh: new Date(now).toISOString(),
    ...(typeof response.earliest_refresh_at === "string" || typeof response.earliest_refresh_at === "number"
      ? { earliest_refresh_at: response.earliest_refresh_at } : {}),
  };
  return upsertCodexCredential({ ...credential, tokens: { ...credential.tokens, siwc }, metadata: {
    use_siwc: activate || credential.metadata.use_siwc === true, siwc_connected: true, siwc_expires_at: siwc.expires_at,
  } })!;
}

function importedSiwcTokens(parsed: Record<string, unknown>): CodexSiwcTokens | undefined {
  const raw = objectValue(parsed.siwc) || objectValue(objectValue(parsed.metadata)?.siwc);
  if (!raw) return undefined;
  return {
    access_token: stringValue(raw.access_token || raw.access), refresh_token: stringValue(raw.refresh_token),
    id_token: stringValue(raw.id_token), client_id: stringValue(raw.client_id), device_id: stringValue(raw.device_id),
    scope: stringValue(raw.scope) || (Array.isArray(raw.scopes) ? raw.scopes.map(stringValue).join(" ") : ""),
    expired: stringValue(raw.expired || raw.expires_at), expires_at: stringValue(raw.expires_at || raw.expired),
    last_refresh: stringValue(raw.last_refresh),
    ...(typeof raw.earliest_refresh_at === "string" || typeof raw.earliest_refresh_at === "number"
      ? { earliest_refresh_at: raw.earliest_refresh_at } : {}),
  };
}

async function importLegacyCredentialsOnce() {
  if (legacyImportAttempted || !serverConfig.autoImportLegacyCredentials) {
    return;
  }
  legacyImportAttempted = true;
  for (const dir of serverConfig.legacyCredentialDirs) {
    if (!fs.existsSync(dir)) {
      continue;
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".json")) {
        continue;
      }
      const filePath = path.join(dir, entry.name);
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<
          string,
          unknown
        >;
        if (parsed.type !== "codex") {
          continue;
        }
        const tokens: CodexTokenBundle = {
          access_token: stringValue(parsed.access_token),
          refresh_token: stringValue(parsed.refresh_token),
          id_token: stringValue(parsed.id_token),
          expired: stringValue(parsed.expired || parsed.expire),
          last_refresh: stringValue(parsed.last_refresh),
          siwc: importedSiwcTokens(parsed),
        };
        if (!tokens.refresh_token && !tokens.access_token) {
          continue;
        }
        const id =
          stringValue(parsed.id) ||
          createCredentialId({
            email: stringValue(parsed.email),
            accountId: stringValue(parsed.account_id),
            tokens,
          });
        if (getCodexCredentialWithTokens(id)) {
          continue;
        }
        const planType = stringValue(parsed.plan_type) || stringValue(parsed.planType);
        const saved = upsertCodexCredential({
          id,
          email: stringValue(parsed.email),
          accountId: stringValue(parsed.account_id),
          planType,
          tokens,
          metadata: { imported_from: filePath, use_siwc: booleanValue(parsed.use_siwc) ?? false,
            fast_service_tier: booleanValue(parsed.fast_enabled ?? parsed.fastEnabled) === true && isFastServiceTierPlan(planType),
            ...(tokens.siwc ? { siwc_connected: true, siwc_expires_at: tokens.siwc.expires_at } : {}) },
        });
        void saved;
      } catch {
        // Ignore malformed legacy credential files. They are never returned to UI.
      }
    }
  }
}

function exportCodexCredentialJson(credential: CodexCredentialWithTokens) {
  return {
    type: "codex",
    id: credential.id,
    email: credential.email,
    account_id: credential.accountId,
    accountId: credential.accountId,
    plan_type: credential.planType,
    planType: credential.planType,
    access_token: credential.tokens.access_token,
    refresh_token: credential.tokens.refresh_token,
    id_token: credential.tokens.id_token,
    expired: credential.tokens.expired,
    last_refresh: credential.tokens.last_refresh,
    siwc: credential.tokens.siwc,
    use_siwc: credential.metadata.use_siwc === true,
    enabled: credential.enabled,
    disabled: !credential.enabled,
    priority: credential.priority,
    weight: credential.weight,
    fast_enabled: credential.fastEnabled,
    fastEnabled: credential.fastEnabled,
    upstream_transport: credential.upstreamTransport,
    upstreamTransport: credential.upstreamTransport,
    http_to_websockets: credential.metadata.http_to_websockets === true,
    use_global_proxy: credential.useGlobalProxy,
    useGlobalProxy: credential.useGlobalProxy,
    user_agent: credential.userAgent,
    userAgent: credential.userAgent,
    proxy: credential.proxy,
    metadata: credential.metadata,
    created_at: credential.createdAt,
    updated_at: credential.updatedAt,
  };
}

function publicCredential(
  credential: CodexCredentialWithTokens,
): CodexCredentialRecord {
  return {
    id: credential.id,
    provider: credential.provider,
    email: credential.email,
    accountId: credential.accountId,
    planType: credential.planType,
    enabled: credential.enabled,
    priority: credential.priority,
    weight: credential.weight,
    fastEnabled: credential.fastEnabled,
    upstreamTransport: credential.upstreamTransport,
    userAgent: credential.userAgent,
    useGlobalProxy: credential.useGlobalProxy,
    proxyPoolId: credential.proxyPoolId,
    proxy: credential.proxy
      ? {
          enabled: credential.proxy.enabled,
          type: credential.proxy.type,
          host: credential.proxy.host,
          port: credential.proxy.port,
          username: credential.proxy.username,
          passwordSet: Boolean(credential.proxy.password),
        }
      : null,
    usageHealth: credentialUsageHealth([credential.id], {
      resetSinceById: credentialUsageHealthResetMap([credential]),
    })[credential.id],
    expiresAt: credential.expiresAt,
    lastRefreshAt: credential.lastRefreshAt,
    lastUsedAt: credential.lastUsedAt,
    cooldownUntil: credential.cooldownUntil,
    lastError: credential.lastError,
    createdAt: credential.createdAt,
    updatedAt: credential.updatedAt,
    metadata: credential.metadata,
  };
}

function credentialUsageHealthResetMap(
  credentials: Array<Pick<CodexCredentialRecord, "id" | "metadata">>,
) {
  return Object.fromEntries(
    credentials.map((credential) => [
      credential.id,
      stringValue(credential.metadata[USAGE_HEALTH_RESET_METADATA_KEY]) || null,
    ]),
  );
}

function clearCodexTokenRefreshState(
  credential: CodexCredentialWithTokens,
): CodexCredentialWithTokens {
  if (
    !hasCodexTokenRefreshState(credential.metadata) &&
    !isCodexTokenRefreshError(credential)
  ) {
    return credential;
  }
  const metadata = { ...credential.metadata };
  for (const key of TOKEN_REFRESH_METADATA_KEYS) {
    metadata[key] = undefined;
  }
  const updated = updateCodexCredential(credential.id, {
    enabled:
      credential.metadata.token_refresh_auto_disabled === true
        ? true
        : credential.enabled,
    lastError: stringValue(credential.lastError).startsWith(
      TOKEN_REFRESH_ERROR_PREFIX,
    )
      ? null
      : credential.lastError,
    metadata,
  });
  return updated || credential;
}

function hasCodexTokenRefreshState(metadata: Record<string, unknown>) {
  return TOKEN_REFRESH_METADATA_KEYS.some((key) => metadata[key] !== undefined);
}

function isCodexTokenRefreshError(credential: CodexCredentialRecord) {
  return (
    credential.metadata.token_refresh_exhausted === true ||
    stringValue(credential.lastError).startsWith(TOKEN_REFRESH_ERROR_PREFIX)
  );
}

function codexCredentialLogMetadata(credential: CodexCredentialWithTokens) {
  return {
    credentialId: credential.id,
    email: credential.email,
    accountId: credential.accountId,
    planType: credential.planType,
    upstreamTransport: credential.upstreamTransport,
    useGlobalProxy: credential.useGlobalProxy,
    proxy: credential.proxy?.enabled
      ? {
          type: credential.proxy.type,
          host: credential.proxy.host,
          port: credential.proxy.port,
        }
      : null,
  };
}

function generatePkce() {
  const codeVerifier = randomBase64Url(96);
  const codeChallenge = Buffer.from(
    crypto.createHash("sha256").update(codeVerifier).digest(),
  ).toString("base64url");
  return { codeVerifier, codeChallenge };
}

function randomBase64Url(bytes: number) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function generateRandomState() {
  // CLIProxyAPI uses 16 random bytes encoded as hex for OAuth state.
  return crypto.randomBytes(16).toString("hex");
}

function takePendingOAuthState(state: string) {
  // The database is authoritative across workers, including callback replay.
  return takeOAuthPendingState(state, "codex");
}

function createCredentialId(input: {
  email: string;
  accountId: string;
  tokens: CodexTokenBundle;
}) {
  const basis =
    input.email ||
    input.accountId ||
    input.tokens.refresh_token ||
    randomId("seed");
  return `codex_${sha256(basis).slice(0, 24)}`;
}

function decodeJwtPayload(token: string) {
  if (!token) {
    return null;
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }
  try {
    return JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8"),
    ) as Record<string, unknown> | null;
  } catch {
    return null;
  }
}

function parseMaybeJson<T>(text: string) {
  try {
    return text ? (JSON.parse(text) as T) : null;
  } catch {
    return null;
  }
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function validateFastSetting(plan: string, value: unknown) {
  if (value === undefined) return undefined;
  const enabled = booleanValue(value);
  if (enabled && !isFastServiceTierPlan(plan)) {
    throw new HttpError(400, "fast_service_tier_not_available", "Fast service tier is only available for Pro 5x / Pro 20x credentials");
  }
  return enabled;
}

function booleanValue(value: unknown) {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return value !== 0;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "on", "enabled"].includes(normalized)) {
      return true;
    }
    if (["false", "0", "no", "off", "disabled"].includes(normalized)) {
      return false;
    }
  }
  return undefined;
}

function numberValue(value: unknown) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function normalizeInteger(value: unknown, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.floor(parsed) : fallback;
}

function normalizeImportedCodexCredential(input: Record<string, unknown>) {
  const sub2apiCredentials = objectValue(input.credentials);
  if (sub2apiCredentials) {
    return {
      sourceFormat: "sub2api",
      parsed: {
        ...input,
        ...sub2apiCredentials,
        type:
          planTypeFromCredentialName(stringValue(input.name)) ||
          stringValue(sub2apiCredentials.plan_type) ||
          stringValue(input.plan_type) ||
          "codex",
        account_id:
          sub2apiCredentials.chatgpt_account_id ||
          sub2apiCredentials.account_id ||
          sub2apiCredentials.chatgpt_user_id,
        accountId:
          sub2apiCredentials.chatgpt_account_id ||
          sub2apiCredentials.accountId ||
          sub2apiCredentials.chatgpt_user_id,
        expired:
          isoStringFromUnixSeconds(sub2apiCredentials.expires_at) ||
          stringValue(sub2apiCredentials.expired),
        last_refresh:
          stringValue(sub2apiCredentials.last_refresh) ||
          stringValue(input.updated_at),
        disabled:
          input.enabled !== undefined
            ? !Boolean(input.enabled)
            : input.disabled,
        metadata: {
          ...(objectValue(input.metadata) || {}),
          sub2api_name: stringValue(input.name),
          sub2api_platform: stringValue(input.platform),
          sub2api_organization_id: stringValue(
            sub2apiCredentials.organization_id,
          ),
        },
      },
    };
  }

  const type = stringValue(input.type);
  return {
    sourceFormat: type === "codex" ? "relayapi" : "cpa",
    parsed: input,
  };
}

function isoStringFromUnixSeconds(value: unknown) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "";
  }
  return new Date(seconds * 1000).toISOString();
}

function planTypeFromImportedType(type: string) {
  const normalized = type.trim().toLowerCase();
  if (
    ["free", "plus", "pro", "prolite", "pro-lite", "pro_lite", "team", "enterprise", "codex"].includes(normalized)
  ) {
    return normalized;
  }
  return "";
}

function planTypeFromCredentialName(name: string) {
  if (/^pro[-_]?lite(?:-|$)/i.test(name.trim())) return "prolite";
  const firstPart = name.split("-", 1)[0]?.trim().toLowerCase() || "";
  return planTypeFromImportedType(firstPart);
}

function normalizeCodexUpstreamTransport(
  value: unknown,
): CodexUpstreamTransport {
  const normalized = stringValue(value)
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
  if (normalized === "websocket" || normalized === "ws") {
    return "websocket";
  }
  if (normalized === "http" || normalized === "https") {
    return "http";
  }
  throw new HttpError(
    400,
    "unsupported_codex_upstream_transport",
    "Codex upstream transport must be http or websocket",
  );
}

function normalizeProxyPoolId(input: unknown) {
  const id = stringValue(input).trim();
  if (!id) {
    return null;
  }
  if (!getProxyPoolItemById(id)) {
    throw new HttpError(
      400,
      "proxy_pool_not_found",
      "Selected proxy pool item does not exist",
    );
  }
  return id;
}

function normalizeCredentialProxyPatch(
  input: unknown,
  existingProxy: CredentialProxyConfig | null,
): CredentialProxyConfig | null {
  if (input === null || input === false) {
    return null;
  }
  if (typeof input === "string") {
    return parseProxyUrl(input, existingProxy?.enabled ?? true);
  }
  const object = objectValue(input);
  if (!object) {
    throw new HttpError(
      400,
      "invalid_credential_proxy",
      "Credential proxy must be a SOCKS5 URL, object, or null",
    );
  }

  const url = stringValue(object.url);
  if (url) {
    const parsed = parseProxyUrl(url, existingProxy?.enabled ?? true);
    return {
      ...parsed,
      enabled:
        object.enabled !== undefined ? Boolean(object.enabled) : parsed.enabled,
    };
  }

  const type = normalizeProxyType(
    object.type,
    existingProxy?.type || "socks5h",
  );
  const host = stringValue(object.host) || existingProxy?.host || "";
  const port = normalizePort(object.port ?? existingProxy?.port);
  const username =
    object.username !== undefined
      ? stringValue(object.username)
      : existingProxy?.username || "";
  const password =
    object.password !== undefined
      ? stringValue(object.password)
      : existingProxy?.password || "";
  const enabled =
    object.enabled !== undefined
      ? Boolean(object.enabled)
      : (existingProxy?.enabled ?? true);

  assertProxyEndpoint({ type, host, port });
  return {
    enabled,
    type,
    host,
    port,
    username,
    password,
  };
}

function parseProxyUrl(input: string, enabled: boolean): CredentialProxyConfig {
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new HttpError(
      400,
      "invalid_credential_proxy_url",
      "Invalid proxy URL",
    );
  }
  const type = normalizeProxyType(parsed.protocol.replace(/:$/, ""), "socks5h");
  const host = parsed.hostname;
  const port = normalizePort(parsed.port);
  const username = decodeURIComponent(parsed.username || "");
  const password = decodeURIComponent(parsed.password || "");
  assertProxyEndpoint({ type, host, port });
  return {
    enabled,
    type,
    host,
    port,
    username,
    password,
  };
}

function normalizeProxyType(
  value: unknown,
  fallback: CredentialProxyType,
): CredentialProxyType {
  const type = stringValue(value).toLowerCase();
  if (type === "socks5" || type === "socks5h") {
    return type;
  }
  if (!type) {
    return fallback;
  }
  throw new HttpError(
    400,
    "unsupported_credential_proxy_type",
    "Only socks5 and socks5h credential proxies are supported",
  );
}

function normalizePort(value: unknown) {
  const port =
    typeof value === "number"
      ? value
      : Number.parseInt(String(value || ""), 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HttpError(
      400,
      "invalid_credential_proxy_port",
      "Credential proxy port must be between 1 and 65535",
    );
  }
  return port;
}

function assertProxyEndpoint(input: {
  type: CredentialProxyType;
  host: string;
  port: number;
}) {
  if (!input.host.trim()) {
    throw new HttpError(
      400,
      "missing_credential_proxy_host",
      "Credential proxy host is required",
    );
  }
}

function objectValue(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
