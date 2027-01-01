import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { Readable } from "node:stream";
import { after, afterEach, beforeEach, test } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-claude-oauth-"));
process.env.DATA_DIR = dataDir;
process.env.RELAY_MAIN_DB_PATH = path.join(dataDir, "main.sqlite");
process.env.RELAY_LOG_DB_PATH = path.join(dataDir, "logs.sqlite");
process.env.RELAY_ENCRYPTION_KEY = "synthetic-claude-oauth-encryption";
process.env.RELAY_WEB_ACCESS_KEY = "synthetic-claude-oauth-web-access";
process.env.RELAY_IMPORT_LEGACY_CREDENTIALS = "0";
for (const key of ["RELAY_GLOBAL_SOCKS_PROXY", "RELAY_GLOBAL_PROXY", "CODEX_PROXY"]) delete process.env[key];

const root = new URL("../", import.meta.url);
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
  if (specifier === "node-fetch") return {
    url: "data:text/javascript,export default (...args) => globalThis.__claudeOAuthProxyFetch(...args);",
    shortCircuit: true,
  };
  if (specifier.startsWith("@/")) return nextResolve(new URL(specifier.slice(2) + ".ts", root).href, context);
  return nextResolve(specifier, context);
} });

const originalFetch = globalThis.fetch;
const originalWarn = console.warn;
const originalError = console.error;
let warnings = [];
const unexpectedNetwork = () => { throw new Error("Unexpected synthetic test request"); };
globalThis.fetch = unexpectedNetwork;
globalThis.__claudeOAuthProxyFetch = unexpectedNetwork;
const service = await import("../src/server/services/claudeCredentials.ts");
const { getClaudeCredentialWithTokens, updateClaudeCredential } = await import("../src/server/repositories/claudeCredentials.ts");
const { refreshExpiringClaudeCredentials } = await import("../src/server/services/claudeCredentialRefreshScheduler.ts");
const { proxiedFetch } = await import("../src/server/net/proxy.ts");
const { getMainDb, getLogDb } = await import("../src/server/db/sqlite.ts");
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile";
const ROLES_URL = "https://api.anthropic.com/api/oauth/claude_cli/roles";
const scope = "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";
const device = "ab".repeat(32);
const profile = {
  account: { uuid: "profile-account", email: "profile@example.invalid" },
  organization: { uuid: "profile-org", name: "Profile Org", organization_type: "claude_max", rate_limit_tier: "tier-20" },
};

beforeEach(() => {
  getMainDb().exec("DELETE FROM claude_credentials");
  warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  console.error = () => {};
  globalThis.fetch = unexpectedNetwork;
  globalThis.__claudeOAuthProxyFetch = unexpectedNetwork;
});
afterEach(() => {
  console.warn = originalWarn;
  console.error = originalError;
});
after(() => {
  globalThis.fetch = originalFetch;
  delete globalThis.__claudeOAuthProxyFetch;
  getMainDb().close();
  getLogDb().close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function imported(id, extra = {}) {
  return service.importClaudeCredentialFromJson({
    id, access_token: `access-${id}`, refresh_token: `refresh-${id}`,
    expired: "2099-01-01T00:00:00.000Z", account_uuid: "import-account",
    ...extra,
  });
}
function assertAxios(init, accessToken) {
  const headers = new Headers(init.headers);
  assert.equal(headers.get("accept"), "application/json, text/plain, */*");
  assert.equal(headers.get("content-type"), "application/json");
  assert.equal(headers.get("user-agent"), "axios/1.15.2");
  assert.equal(headers.get("accept-encoding"), "gzip, compress, deflate, br");
  assert.equal(headers.get("connection"), "close");
  assert.equal(headers.get("anthropic-beta"), null);
  assert.equal(headers.get("x-app"), null);
  assert.equal(headers.get("authorization"), accessToken ? `Bearer ${accessToken}` : null);
  if (accessToken) {
    assert.equal(init.method, "GET");
    assert.equal(headers.get("cache-control"), "no-cache");
  } else assert.equal(init.method, "POST");
}
async function login() {
  const session = await service.startClaudeOAuthLoginSession();
  return service.finishClaudeOAuthCallback(service.parseClaudeOAuthCallbackInput(
    `http://localhost:54545/callback?code=synthetic-code&state=${session.state}`,
  ));
}

test("Claude login pins token, profile and roles to the selected pool and preserves an existing binding", async () => {
  const { createPublicProxyPoolItem } = await import("../src/server/services/proxyPool.ts");
  const create = port => createPublicProxyPoolItem({ name: "synthetic", host: "127.0.0.1", port });
  const first = create(1081), second = create(1082);
  const calls = [];
  globalThis.__claudeOAuthProxyFetch = async (url, init) => {
    calls.push([init.method, url, init.agent.proxy.port]);
    if (init.method === "HEAD") return { status: 405, headers: new Headers() };
    const body = url === TOKEN_URL ? { access_token: "synthetic", refresh_token: "synthetic" } : profile;
    return { status: 200, headers: new Headers(), body: Readable.from([JSON.stringify(body)]) };
  };
  for (const pool of [first, second]) {
    const { state, authUrl } = await service.startClaudeOAuthLoginSession({ proxyPoolId: pool.id });
    assert.ok(!authUrl.includes(pool.id));
    assert.deepEqual(calls.splice(0), [["HEAD", TOKEN_URL, pool.port]]);
    const saved = await service.finishClaudeOAuthCallback(new URLSearchParams({ code: "synthetic", state }));
    assert.deepEqual(calls.splice(0), [["POST", TOKEN_URL, pool.port], ["GET", PROFILE_URL, pool.port], ["GET", ROLES_URL, pool.port]]);
    assert.equal(getClaudeCredentialWithTokens(saved.id).proxyPoolId, first.id);
  }
});

test("login uses CPA authorize scope, ordered code exchange, Axios calls and profile-before-roles", async () => {
  const session = await service.startClaudeOAuthLoginSession();
  const auth = new URL(session.authUrl);
  assert.equal(auth.origin + auth.pathname, "https://claude.ai/oauth/authorize");
  assert.equal(auth.searchParams.get("scope"), `org:create_api_key ${scope}`);
  assert.equal(auth.searchParams.get("state"), session.state);
  assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(url);
    assertAxios(init, url === TOKEN_URL ? undefined : "login-access");
    if (url === TOKEN_URL) {
      const body = JSON.parse(init.body);
      assert.deepEqual(Object.keys(body), ["grant_type", "code", "redirect_uri", "client_id", "code_verifier", "state"]);
      assert.equal(body.grant_type, "authorization_code");
      assert.equal(body.code, "synthetic-code");
      assert.equal(body.state, session.state);
      assert.equal(body.redirect_uri, session.redirectUri);
      assert.equal(createHash("sha256").update(body.code_verifier).digest("base64url"), auth.searchParams.get("code_challenge"));
      return Response.json({ access_token: "login-access", refresh_token: "login-refresh", expires_in: 7200,
        account: { uuid: "token-account", email_address: "token@example.invalid" },
        organization: { uuid: "token-org", organization_type: "stale-plan", rate_limit_tier: "stale-tier" } });
    }
    if (url === PROFILE_URL) return Response.json(profile);
    if (url === ROLES_URL) return Response.json({ opaque: ["roles"] });
    return unexpectedNetwork();
  };
  const saved = await service.finishClaudeOAuthCallback(new URLSearchParams({ code: `synthetic-code#${session.state}` }));
  assert.deepEqual(calls, [TOKEN_URL, PROFILE_URL, ROLES_URL]);
  assert.equal(saved.accountId, "profile-account");
  assert.equal(saved.metadata.account_uuid, "profile-account");
  assert.equal(saved.metadata.organization_uuid, "profile-org");
  assert.equal(saved.metadata.organization_name, "Profile Org");
  assert.equal(saved.metadata.organization_type, "claude_max");
  assert.equal(saved.metadata.rate_limit_tier, "tier-20");
  assert.equal(saved.email, "profile@example.invalid");
  assert.match(saved.metadata.claude_device_ids[0], /^[a-f0-9]{64}$/);
  assert.equal(saved.tokens, undefined);
  assert.deepEqual(warnings, []);
  await assert.rejects(service.finishClaudeOAuthCallback(new URLSearchParams({ code: "synthetic-code", state: session.state })), { code: "expired_claude_oauth_state" });
});

test("advisory login failures retain tokens and token identity and do not log provider bodies", async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(url);
    assertAxios(init, url === TOKEN_URL ? undefined : "advisory-access");
    if (url === TOKEN_URL) return Response.json({ access_token: "advisory-access", refresh_token: "advisory-refresh",
      account: { uuid: "token-account", email_address: "token@example.invalid" },
      organization: { uuid: "different-organization", name: "Org", organization_type: "claude_pro", rate_limit_tier: "tier-5" } });
    if (url === PROFILE_URL) return new Response("PROVIDER_SECRET_SENTINEL", { status: 403 });
    if (url === ROLES_URL) throw new Error("PROVIDER_SECRET_SENTINEL");
    return unexpectedNetwork();
  };
  const saved = await login();
  assert.deepEqual(calls, [TOKEN_URL, PROFILE_URL, ROLES_URL]);
  assert.equal(saved.accountId, "token-account");
  assert.equal(saved.metadata.organization_uuid, "different-organization");
  assert.equal(saved.metadata.organization_type, "claude_pro");
  assert.equal(getClaudeCredentialWithTokens(saved.id).tokens.refresh_token, "advisory-refresh");
  assert.equal(warnings.length, 2);
  assert.ok(warnings.every((warning) => !warning.includes("PROVIDER_SECRET_SENTINEL") && !warning.includes("advisory-access")));
});

test("organization UUID is not used as an account UUID when token/profile have no account", async () => {
  globalThis.fetch = async (url) => url === TOKEN_URL
    ? Response.json({ access_token: "org-only-access", refresh_token: "org-only-refresh", organization: { uuid: "org-only" } })
    : Response.json(url === PROFILE_URL ? { organization: { uuid: "org-only" } } : {});
  const saved = await login();
  assert.equal(saved.accountId, "");
  assert.equal(saved.metadata.account_uuid, undefined);
  assert.equal(saved.metadata.organization_uuid, "org-only");
});

test("refresh coalesces concurrent callers across duplicate imports and rotates every holder", async () => {
  imported("shared-a", { refresh_token: "shared-refresh", claude_device_ids: [device], metadata: { keep: "a", token_refresh_attempt_count: 1 } });
  imported("shared-b", { refresh_token: "shared-refresh", claude_device_ids: ["cd".repeat(32)], metadata: { keep: "b" } });
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(url);
    assertAxios(init, url === TOKEN_URL ? undefined : "rotated-access");
    if (url === TOKEN_URL) {
      assert.deepEqual(JSON.parse(init.body), {
        client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e", grant_type: "refresh_token", refresh_token: "shared-refresh", scope,
      });
      entered.resolve();
      await release.promise;
      return Response.json({ access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600 });
    }
    assert.equal(url, PROFILE_URL);
    return Response.json(profile);
  };
  const pending = Array.from({ length: 20 }, (_, index) => index % 2
    ? service.refreshClaudeCredential("shared-a") : service.refreshClaudeCredentialForScheduler("shared-b"));
  await entered.promise;
  release.resolve();
  const results = await Promise.all(pending);
  assert.deepEqual(calls, [TOKEN_URL, PROFILE_URL]);
  for (const id of ["shared-a", "shared-b"]) {
    const saved = getClaudeCredentialWithTokens(id);
    assert.equal(saved.tokens.access_token, "rotated-access");
    assert.equal(saved.tokens.refresh_token, "rotated-refresh");
    assert.equal(saved.metadata.account_uuid, "profile-account");
    assert.equal(saved.metadata.organization_uuid, "profile-org");
    assert.equal(saved.metadata.keep, id === "shared-a" ? "a" : "b");
    assert.deepEqual(saved.metadata.claude_device_ids, [id === "shared-a" ? device : "cd".repeat(32)]);
    assert.equal(saved.metadata.token_refresh_attempt_count, undefined);
  }
  assert.equal(results[1].tokens, undefined);
});

test("refresh profile failure is advisory, preserves omitted refresh token and prior identity", async () => {
  imported("profile-failure", { organization_uuid: "old-org", organization_type: "claude_pro", rate_limit_tier: "tier-old", claude_device_ids: [device] });
  globalThis.fetch = async (url) => {
    if (url === TOKEN_URL) return Response.json({ access_token: "fresh-without-rotation" });
    assert.equal(url, PROFILE_URL);
    return new Response("not JSON: PROVIDER_SECRET_SENTINEL");
  };
  const result = await service.refreshClaudeCredential("profile-failure");
  const saved = getClaudeCredentialWithTokens(result.id);
  assert.equal(saved.tokens.access_token, "fresh-without-rotation");
  assert.equal(saved.tokens.refresh_token, "refresh-profile-failure");
  assert.equal(saved.accountId, "import-account");
  assert.equal(saved.metadata.organization_uuid, "old-org");
  assert.equal(saved.metadata.organization_type, "claude_pro");
  assert.equal(saved.metadata.rate_limit_tier, "tier-old");
  assert.deepEqual(saved.metadata.claude_device_ids, [device]);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes("PROVIDER_SECRET_SENTINEL"));
});

test("successful profile authoritatively clears omitted plan fields on login and refresh", async () => {
  globalThis.fetch = async (url) => {
    if (url === TOKEN_URL) return Response.json({ access_token: "plan-access", refresh_token: "plan-refresh",
      organization: { uuid: "token-org", organization_type: "stale-token-plan", rate_limit_tier: "stale-token-tier" } });
    if (url === PROFILE_URL) return Response.json({ account: { uuid: "account-with-no-plan" }, organization: { uuid: "new-org" } });
    assert.equal(url, ROLES_URL);
    return Response.json({});
  };
  const loginResult = await login();
  assert.equal(loginResult.metadata.organization_type, undefined);
  assert.equal(loginResult.metadata.rate_limit_tier, undefined);
  imported("plan-clear", { organization_type: "old-plan", rate_limit_tier: "old-tier" });
  const refreshed = await service.refreshClaudeCredential("plan-clear");
  assert.equal(refreshed.metadata.organization_uuid, "new-org");
  assert.equal(refreshed.metadata.organization_type, undefined);
  assert.equal(refreshed.metadata.rate_limit_tier, undefined);
});

test("CPA and legacy imported device pools normalize first valid hex and persist one identity", async () => {
  for (const [index, identity] of [
    { claude_device_ids: [42, "invalid", ` ${device.toUpperCase()} `, "cd".repeat(32)], device_ids: ["ef".repeat(32)] },
    { metadata: { device_ids: ["invalid", device.toUpperCase(), "cd".repeat(32)] } },
    { metadata: { device_id: device.toUpperCase() } },
  ].entries()) {
    const saved = imported(`identity-${index}`, { ...identity, organization_uuid: "separate-org", organization_name: "Separate Org", organization_type: "claude_max", rate_limit_tier: "tier-20" });
    assert.deepEqual(saved.metadata.claude_device_ids, [device]);
    assert.deepEqual(saved.metadata.device_ids, [device]);
    const stored = getClaudeCredentialWithTokens(saved.id);
    assert.deepEqual(service.ensureClaudeRequestIdentity(stored), { deviceId: device, accountId: "import-account" });
    const exported = await service.exportClaudeCredential(saved.id);
    assert.equal(exported.account_uuid, "import-account");
    assert.equal(exported.organization_uuid, "separate-org");
    assert.deepEqual(exported.claude_device_ids, [device]);
    const roundtrip = service.importClaudeCredentialFromJson({ ...exported, id: `roundtrip-${index}` });
    assert.deepEqual(roundtrip.metadata.claude_device_ids, [device]);
    assert.equal(roundtrip.metadata.rate_limit_tier, "tier-20");
  }
});

test("stale request snapshots reuse the persisted generated identity", () => {
  const saved = imported("generated-device");
  assert.match(saved.metadata.claude_device_ids[0], /^[a-f0-9]{64}$/);
  const staleA = { ...getClaudeCredentialWithTokens(saved.id), metadata: {} };
  const staleB = { ...staleA, metadata: {} };
  const first = service.ensureClaudeRequestIdentity(staleA);
  assert.deepEqual(service.ensureClaudeRequestIdentity(staleB), first);
  assert.equal(first.deviceId, saved.metadata.claude_device_ids[0]);
});

for (const [name, failure] of [
  ["transport timeout", () => { throw Object.assign(new Error("synthetic timeout"), { code: "ETIMEDOUT" }); }],
  ["malformed JSON", () => new Response("{")],
  ["missing access token", () => Response.json({ refresh_token: "lost-rotation" })],
  ["response body interruption", () => new Response(new ReadableStream({ start(controller) { controller.error(new Error("synthetic body interruption")); } }))],
]) {
  test(`${name} does not replay a possibly consumed refresh token, including after module restart`, async () => {
    const id = `uncertain-${name}`;
    imported(id);
    let attempts = 0;
    globalThis.fetch = async () => { attempts++; return failure(); };
    await assert.rejects(service.refreshClaudeCredential(id));
    assert.equal(attempts, 1);
    const marker = getClaudeCredentialWithTokens(id).metadata.claude_refresh_uncertain_token;
    assert.match(marker, /^[a-f0-9]{64}$/);
    await assert.rejects(service.refreshClaudeCredential(id), { code: "claude_refresh_outcome_unknown" });
    imported(`${id}-duplicate`, { refresh_token: `refresh-${id}` });
    const restarted = await import(`../src/server/services/claudeCredentials.ts?restart=${encodeURIComponent(name)}`);
    await assert.rejects(restarted.refreshClaudeCredential(`${id}-duplicate`), { code: "claude_refresh_outcome_unknown" });
    assert.equal(attempts, 1);
    // Fresh credentials, not a replay of the ambiguous token, recover normally.
    imported(id, { refresh_token: `fresh-refresh-${id}` });
    globalThis.fetch = async (url) => url === TOKEN_URL
      ? Response.json({ access_token: "recovered-access", refresh_token: "recovered-refresh" }) : Response.json(profile);
    await service.refreshClaudeCredential(id);
    assert.equal(getClaudeCredentialWithTokens(id).tokens.refresh_token, "recovered-refresh");
  });
}

test("explicit HTTP refresh failures retain tokens and remain retryable without exposing response bodies", async () => {
  imported("http-failure");
  let attempts = 0;
  globalThis.fetch = async () => { attempts++; return new Response("PROVIDER_SECRET_SENTINEL", { status: 503 }); };
  for (let index = 0; index < 2; index++) {
    await assert.rejects(service.refreshClaudeCredential("http-failure"), (error) => {
      assert.equal(error.code, "claude_token_request_failed");
      assert.equal(error.status, 503);
      assert.ok(!JSON.stringify(error).includes("PROVIDER_SECRET_SENTINEL"));
      return true;
    });
  }
  assert.equal(attempts, 2);
  assert.equal(getClaudeCredentialWithTokens("http-failure").metadata.claude_refresh_uncertain_token, undefined);
  assert.equal(getClaudeCredentialWithTokens("http-failure").tokens.refresh_token, "refresh-http-failure");
});

test("scheduler preserves ambiguous-outcome guards and does not replay on subsequent runs", async () => {
  imported("scheduled-uncertain", { expired: "2020-01-01T00:00:00.000Z" });
  let attempts = 0;
  globalThis.fetch = async () => { attempts++; throw new Error("synthetic reset"); };
  await refreshExpiringClaudeCredentials();
  const saved = getClaudeCredentialWithTokens("scheduled-uncertain");
  assert.match(saved.metadata.claude_refresh_uncertain_token, /^[a-f0-9]{64}$/);
  assert.equal(saved.metadata.token_refresh_attempt_count, 1);
  updateClaudeCredential(saved.id, { metadata: { ...saved.metadata, token_refresh_next_attempt_at: "2020-01-01T00:00:00.000Z" } });
  await refreshExpiringClaudeCredentials();
  assert.equal(attempts, 1);
  assert.equal(getClaudeCredentialWithTokens(saved.id).metadata.token_refresh_attempt_count, 2);
});

test("scheduler does not rotate a shared token twice from stale duplicate snapshots", async () => {
  imported("scheduled-shared-a", { refresh_token: "scheduled-shared", expired: "2020-01-01T00:00:00.000Z" });
  imported("scheduled-shared-b", { refresh_token: "scheduled-shared", expired: "2020-01-01T00:00:00.000Z" });
  let attempts = 0;
  globalThis.fetch = async (url) => {
    if (url === TOKEN_URL) {
      attempts++;
      return Response.json({ access_token: "scheduled-access", refresh_token: "scheduled-rotated", expires_in: 3600 });
    }
    return Response.json(profile);
  };
  await refreshExpiringClaudeCredentials();
  assert.equal(attempts, 1);
  assert.equal(getClaudeCredentialWithTokens("scheduled-shared-b").tokens.refresh_token, "scheduled-rotated");
});

test("proxiedFetch never replays a reset of unknown origin, even with default retries", async () => {
  const proxy = { enabled: true, type: "socks5", host: "127.0.0.1", port: 9, username: "", password: "" };
  let attempts = 0;
  globalThis.__claudeOAuthProxyFetch = async () => {
    attempts++;
    throw Object.assign(new Error("synthetic reset"), { code: "ECONNRESET" });
  };
  await assert.rejects(proxiedFetch("https://synthetic.invalid", {}, proxy, { retry: false }));
  assert.equal(attempts, 1);
  await assert.rejects(proxiedFetch("https://synthetic.invalid", {}, proxy));
  assert.equal(attempts, 2);
});

test("OAuth refresh also opts out of proxy retries", async () => {
  imported("proxy-uncertain", { proxy: { enabled: true, type: "socks5", host: "127.0.0.1", port: 9, username: "", password: "" } });
  let attempts = 0;
  globalThis.__claudeOAuthProxyFetch = async () => {
    attempts++;
    throw Object.assign(new Error("synthetic reset"), { code: "ECONNRESET" });
  };
  await assert.rejects(service.refreshClaudeCredential("proxy-uncertain"));
  assert.equal(attempts, 1);
  await assert.rejects(service.refreshClaudeCredential("proxy-uncertain"), { code: "claude_refresh_outcome_unknown" });
  assert.equal(attempts, 1);
});

test("request preparation resolves missing OAuth account with the profile, without refreshing tokens", async () => {
  const saved = imported("missing-account", { account_uuid: "", access_token: "sk-ant-oat01-missing-account", organization_type: "stale-plan" });
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(url, PROFILE_URL);
    assertAxios(init, "sk-ant-oat01-missing-account");
    return Response.json(profile);
  };
  const prepared = await service.ensureFreshClaudeCredential(saved.id);
  assert.equal(prepared.accountId, "profile-account");
  assert.equal(prepared.metadata.account_uuid, "profile-account");
  assert.equal(prepared.metadata.organization_uuid, "profile-org");
  assert.equal(prepared.metadata.organization_type, "claude_max");
  assert.equal(prepared.tokens.expired, "2099-01-01T00:00:00.000Z");
  assert.equal(prepared.tokens.refresh_token, "refresh-missing-account");
  assert.deepEqual(prepared.metadata.claude_device_ids, saved.metadata.claude_device_ids);
  await service.ensureFreshClaudeCredential(saved.id);
  assert.equal(calls, 1);
});

test("setup tokens use CPA's stable credential UUIDv5 identity without any profile lookup", async () => {
  imported("setup-test", { account_uuid: "", access_token: "sk-ant-oat01-setup", setup_token: true });
  const prepared = await service.ensureFreshClaudeCredential("setup-test");
  // Independently calculated with Python uuid.uuid5(uuid.NAMESPACE_OID, CPA's seed).
  assert.equal(prepared.metadata.account_uuid, "ff5e9954-c15b-53a8-b108-b0490ddfd674");
  assert.equal(prepared.accountId, prepared.metadata.account_uuid);
  assert.ok(prepared.metadata.claude_account_profile_checked_at);
  getMainDb().prepare("DELETE FROM claude_credentials WHERE id = ?").run("setup-test");
  imported("setup-test", { account_uuid: "", access_token: "sk-ant-oat01-different-token", scope: "user:inference" });
  assert.equal((await service.ensureFreshClaudeCredential("setup-test")).accountId, prepared.accountId);
});

test("profile scope 403 falls back to stable identity; other preparation failures do not", async () => {
  imported("scope-fallback", { account_uuid: "", access_token: "sk-ant-oat01-scope-fallback" });
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new Response("PROVIDER_SECRET_SENTINEL", { status: 403 }); };
  const prepared = await service.ensureFreshClaudeCredential("scope-fallback");
  assert.match(prepared.accountId, /^[a-f0-9]{8}-[a-f0-9]{4}-5[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  await service.ensureFreshClaudeCredential("scope-fallback");
  assert.equal(calls, 1);
  imported("profile-503", { account_uuid: "", access_token: "sk-ant-oat01-profile-503" });
  globalThis.fetch = async () => new Response("PROVIDER_SECRET_SENTINEL", { status: 503 });
  await assert.rejects(service.ensureFreshClaudeCredential("profile-503"), (error) => {
    assert.equal(error.code, "claude_oauth_profile_failed");
    assert.ok(!JSON.stringify(error).includes("PROVIDER_SECRET_SENTINEL"));
    return true;
  });
  assert.equal(getClaudeCredentialWithTokens("profile-503").metadata.account_uuid, "");
});

test("a changed token-response plan clears an old tier when advisory profile fails", async () => {
  imported("changed-plan", { organization_type: "claude_pro", rate_limit_tier: "old-tier" });
  globalThis.fetch = async (url) => url === TOKEN_URL
    ? Response.json({ access_token: "new-plan-access", organization: { organization_type: "claude_max" } })
    : new Response("synthetic denied", { status: 403 });
  const saved = await service.refreshClaudeCredential("changed-plan");
  assert.equal(saved.metadata.organization_type, "claude_max");
  assert.equal(saved.metadata.rate_limit_tier, undefined);
});

test("429 cooldown honors CPA Retry-After formats and clamps to 5 seconds through 5 minutes", async () => {
  const originalNow = Date.now;
  const baseline = Date.now();
  let now = baseline;
  Date.now = () => now;
  try {
    for (const [index, headers, expectedDelay] of [
      [0, { "Retry-After": "45" }, 45_000],
      [1, { "Retry-After-Ms": "13000" }, 13_000],
      [2, { "Retry-After": "0" }, 5_000],
      [3, { "Retry-After": "9999" }, 300_000],
      [4, { "Retry-After": new Date(Math.floor(now / 1000) * 1000 + 60_000).toUTCString() }, Math.floor(now / 1000) * 1000 + 60_000 - now],
    ]) {
      now = baseline;
      const id = `rate-limit-${index}`;
      const refreshToken = `rate-limit-token-${index}`;
      imported(id, { refresh_token: refreshToken });
      imported(`${id}-alias`, { refresh_token: refreshToken });
      let calls = 0;
      globalThis.fetch = async () => { calls++; return new Response("synthetic rate limit", { status: 429, headers }); };
      const started = now;
      await assert.rejects(service.refreshClaudeCredential(id), { status: 429, code: "claude_token_request_failed" });
      await assert.rejects(service.refreshClaudeCredential(`${id}-alias`), (error) => {
        assert.equal(error.code, "claude_refresh_rate_limited");
        assert.equal(Date.parse(error.details.retryAt), started + expectedDelay);
        return true;
      });
      assert.equal(calls, 1);
      assert.equal(getClaudeCredentialWithTokens(id).metadata.claude_refresh_uncertain_token, undefined);
      now = started + expectedDelay + 1;
      globalThis.fetch = async (url) => url === TOKEN_URL
        ? Response.json({ access_token: "after-cooldown", refresh_token: "after-cooldown-refresh" }) : Response.json(profile);
      await service.refreshClaudeCredential(id);
    }
  } finally {
    Date.now = originalNow;
  }
});

test("authenticated HTTP login/callback/refresh/import APIs retain encrypted tokens and return only public records", async () => {
  const startRoute = await import("../app/api/admin/claude/credentials/oauth/start/route.ts");
  const callbackRoute = await import("../app/api/admin/claude/credentials/oauth/callback/route.ts");
  const refreshRoute = await import("../app/api/admin/claude/credentials/[id]/refresh/route.ts");
  const importRoute = await import("../app/api/admin/claude/credentials/import/route.ts");
  const web = await import("../src/server/services/webAccess.ts");
  const cookie = `${web.WEB_SESSION_COOKIE}=${web.createWebSessionToken()}`;
  const request = (body, authenticated = true) => new Request("http://relay.invalid/api/admin/claude/credentials", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "INCOMING_CLIENT_SENTINEL", ...(authenticated ? { cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const publicResponses = [];
  const importedResponse = await importRoute.POST(request({ filename: "synthetic.json", credential: {
    id: "http-import", access_token: "HTTP_IMPORT_ACCESS_SENTINEL", refresh_token: "HTTP_IMPORT_REFRESH_SENTINEL",
    account_uuid: "http-account", organization_uuid: "http-org", claude_device_ids: ["invalid", device.toUpperCase()],
  } }));
  assert.equal(importedResponse.status, 200);
  const importedBody = await importedResponse.json();
  publicResponses.push(importedBody);
  assert.deepEqual(importedBody.metadata.claude_device_ids, [device]);
  assert.equal(importedBody.metadata.import_filename, "synthetic.json");
  const startResponse = await startRoute.POST(request());
  assert.equal(startResponse.status, 200);
  const started = await startResponse.json();
  assert.equal(new URL(started.authUrl).searchParams.get("scope"), `org:create_api_key ${scope}`);
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(url);
    if (url === TOKEN_URL) {
      assertAxios(init);
      const body = JSON.parse(init.body);
      return Response.json({
        access_token: body.grant_type === "authorization_code" ? "HTTP_LOGIN_ACCESS_SENTINEL" : "HTTP_ROTATED_ACCESS_SENTINEL",
        refresh_token: body.grant_type === "authorization_code" ? "HTTP_LOGIN_REFRESH_SENTINEL" : "HTTP_ROTATED_REFRESH_SENTINEL",
        account: { uuid: "http-login-account" }, organization: { uuid: "http-login-org" },
      });
    }
    if (url === PROFILE_URL) return new Response("HTTP_PROVIDER_BODY_SENTINEL", { status: 403 });
    assert.equal(url, ROLES_URL);
    return Response.json({});
  };
  const callbackResponse = await callbackRoute.POST(request({ callbackUrl: `http://localhost:54545/callback?code=http-code&state=${started.state}` }));
  assert.equal(callbackResponse.status, 200);
  const loggedIn = await callbackResponse.json();
  publicResponses.push(loggedIn);
  const refreshedResponse = await refreshRoute.POST(request(), { params: Promise.resolve({ id: loggedIn.id }) });
  assert.equal(refreshedResponse.status, 200);
  publicResponses.push(await refreshedResponse.json());
  assert.deepEqual(calls, [TOKEN_URL, PROFILE_URL, ROLES_URL, TOKEN_URL, PROFILE_URL]);
  assert.equal(getClaudeCredentialWithTokens(loggedIn.id).tokens.refresh_token, "HTTP_ROTATED_REFRESH_SENTINEL");
  assert.equal(loggedIn.metadata.organization_uuid, "http-login-org");
  assert.equal(loggedIn.metadata.account_uuid, "http-login-account");
  const serialized = JSON.stringify(publicResponses);
  assert.ok(!/HTTP_(?:IMPORT|LOGIN|ROTATED)_(?:ACCESS|REFRESH)_SENTINEL|HTTP_PROVIDER_BODY_SENTINEL/.test(serialized));
  const envelopes = getMainDb().prepare("SELECT token_envelope FROM claude_credentials").all();
  assert.ok(envelopes.every((row) => !row.token_envelope.includes("SENTINEL")));
  for (const route of [startRoute, callbackRoute, refreshRoute, importRoute]) {
    const denied = await route.POST(request({}, false), { params: Promise.resolve({ id: loggedIn.id }) });
    assert.equal(denied.status, 401);
    assert.equal((await denied.json()).error.code, "web_auth_required");
  }
  assert.equal(calls.length, 5);
});
