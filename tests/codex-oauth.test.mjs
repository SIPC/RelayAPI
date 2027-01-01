import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { registerHooks } from "node:module";
import { after, afterEach, beforeEach, test } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-codex-oauth-"));
process.env.DATA_DIR = dataDir;
process.env.RELAY_MAIN_DB_PATH = path.join(dataDir, "main.sqlite");
process.env.RELAY_LOG_DB_PATH = path.join(dataDir, "logs.sqlite");
process.env.RELAY_ENCRYPTION_KEY = "synthetic-codex-oauth-encryption";
process.env.RELAY_WEB_ACCESS_KEY = "synthetic-codex-oauth-web-key";
process.env.RELAY_IMPORT_LEGACY_CREDENTIALS = "0";
for (const key of ["RELAY_GLOBAL_SOCKS_PROXY", "RELAY_GLOBAL_PROXY", "CODEX_PROXY"]) delete process.env[key];
const root = new URL("../", import.meta.url);
const hooks = { resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
  if (specifier === "node-fetch") return {
    url: "data:text/javascript,export default (...args) => globalThis.__codexProxyFetch(...args);", shortCircuit: true,
  };
  if (specifier.startsWith("@/")) return nextResolve(new URL(specifier.slice(2) + ".ts", root).href, context);
  return nextResolve(specifier, context);
} };
registerHooks(hooks);
const originalFetch = globalThis.fetch;
const originalError = console.error;
const service = await import("../src/server/services/codexCredentials.ts");
const repo = await import("../src/server/repositories/codexCredentials.ts");
const { getMainDb, getLogDb } = await import("../src/server/db/sqlite.ts");
const { refreshExpiringCodexCredentials } = await import("../src/server/services/codexCredentialRefreshScheduler.ts");
const { decryptJson } = await import("../src/server/services/crypto.ts");
const db = getMainDb();
beforeEach(() => {
  db.exec("DELETE FROM codex_credentials; DELETE FROM codex_refresh_journal; DELETE FROM oauth_pending_states");
  globalThis.fetch = () => { throw new Error("Unexpected network call"); };
  console.error = () => {};
});
afterEach(() => { delete globalThis.__codexProxyFetch; globalThis.fetch = originalFetch; console.error = originalError; });
after(() => { db.close(); getLogDb().close(); fs.rmSync(dataDir, { recursive: true, force: true }); });
function imported(id = "one", extra = {}) {
  return service.importCodexCredentialFromJson({ id, access_token: `outer-access-${id}`, refresh_token: `outer-refresh-${id}`,
    expired: "2099-01-01T00:00:00Z", account_id: "account-one", metadata: { sentinel: "keep" }, ...extra });
}
function token(extra = {}) {
  return { access_token: "rotated-access", refresh_token: "rotated-refresh", expires_in: 3600, ...extra };
}
function siwc(extra = {}) {
  return { access_token: "siwc-access", refresh_token: "siwc-refresh", id_token: "siwc-id",
    client_id: "oaiapp_issued", device_id: "10000000-0000-4000-8000-000000000001", scope: "openid chatgpt.tokens.use.direct",
    expired: "2099-01-01T00:00:00Z", expires_at: "2099-01-01T00:03:00Z", last_refresh: "", ...extra };
}
function child(script) {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { registerHooks } from "node:module";
    const root = new URL(${JSON.stringify(root.href)});
    registerHooks({${hooks.resolve.toString()}});
    console.error = () => {};
    const service = await import(new URL('src/server/services/codexCredentials.ts', root));
    const repo = await import(new URL('src/server/repositories/codexCredentials.ts', root));
    ${script}
  `], { cwd: process.cwd(), encoding: "utf8", timeout: 10_000, env: process.env });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  return JSON.parse(result.stdout);
}

test("concurrent duplicate refreshes consume one grant and store encrypted durable receipts", async () => {
  imported("a", { refresh_token: "shared-old-grant" });
  imported("b", { refresh_token: "shared-old-grant" });
  let calls = 0;
  let release;
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(url, "https://auth.openai.com/oauth/token");
    assert.equal(init.body.get("scope"), "openid profile email");
    assert.equal(init.body.get("refresh_token"), "shared-old-grant");
    assert.equal(db.prepare("SELECT count(*) AS n FROM codex_refresh_journal").get().n, 1);
    await new Promise(resolve => { release = resolve; });
    return Response.json(token());
  };
  const first = service.refreshCodexCredential("a");
  const second = service.refreshCodexCredential("b");
  await new Promise(resolve => setImmediate(resolve));
  const busy = child(`
    let calls = 0; globalThis.fetch = () => { calls++; throw new Error('no network'); };
    let code; try { await service.refreshCodexCredential('b'); } catch (error) { code = error.code; }
    console.log(JSON.stringify({calls, code}));
  `);
  assert.deepEqual(busy, { calls: 0, code: "codex_refresh_outcome_unknown" });
  release();
  const results = await Promise.all([first, second]);
  assert.equal(calls, 1);
  for (const id of ["a", "b"]) assert.equal(repo.getCodexCredentialWithTokens(id).tokens.refresh_token, "rotated-refresh");
  assert.ok(results.every(result => !JSON.stringify(result).includes("rotated-refresh")));
  const row = db.prepare("SELECT * FROM codex_refresh_journal").get();
  assert.ok(!JSON.stringify(row).includes("rotated-refresh"));
  assert.equal(decryptJson(row.receipt_envelope).refresh_token, "rotated-refresh");
  assert.equal(row.token_key.length, 64);

  // A stale import in a fresh process reconciles from the receipt, without networking.
  imported("late", { refresh_token: "shared-old-grant" });
  const recovered = child(`
    let calls = 0; globalThis.fetch = () => { calls++; throw new Error('no network'); };
    await service.refreshCodexCredential('late');
    console.log(JSON.stringify({calls, tokens: repo.getCodexCredentialWithTokens('late').tokens}));
  `);
  assert.equal(recovered.calls, 0);
  assert.equal(recovered.tokens.refresh_token, "rotated-refresh");
  assert.equal(recovered.tokens.expired, repo.getCodexCredentialWithTokens("a").tokens.expired);
});

for (const scenario of ["socket", "body", "malformed", "missing-rotation", "transient-status"]) {
  test(`refresh ${scenario} remains blocked after restart and never exposes provider data`, async () => {
    imported();
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      if (scenario === "socket") throw new Error("SENSITIVE_PROVIDER_BODY", { cause: { code: "ECONNRESET" } });
      if (scenario === "body") return new Response(new ReadableStream({ start(controller) { controller.error(new Error("SENSITIVE_PROVIDER_BODY")); } }));
      if (scenario === "malformed") return new Response("SENSITIVE_PROVIDER_BODY");
      if (scenario === "missing-rotation") return Response.json({ access_token: "new-access", expires_in: 3600 });
      return new Response("SENSITIVE_PROVIDER_BODY", { status: 503 });
    };
    await assert.rejects(service.refreshCodexCredential("one"), error => error.code === "codex_refresh_outcome_unknown" && !error.message.includes("SENSITIVE"));
    assert.equal(calls, 1);
    const result = child(`
      let calls = 0; globalThis.fetch = () => { calls++; throw new Error('no network'); };
      let code; try { await service.refreshCodexCredential('one'); } catch (error) { code = error.code; }
      console.log(JSON.stringify({calls, code}));
    `);
    assert.deepEqual(result, { calls: 0, code: "codex_refresh_outcome_unknown" });
    assert.equal(repo.getCodexCredentialWithTokens("one").tokens.access_token, "outer-access-one");
  });
}

test("provably pre-connect failure can retry, terminal rejection cannot", async () => {
  imported();
  let calls = 0;
  globalThis.fetch = async () => { calls++; throw new Error("DNS unavailable", { cause: { code: "EAI_AGAIN" } }); };
  await assert.rejects(service.refreshCodexCredential("one"), { code: "codex_refresh_presend_failed" });
  assert.equal(calls, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM codex_refresh_journal").get().n, 0);
  globalThis.fetch = async () => Response.json(token());
  await service.refreshCodexCredential("one");
  globalThis.fetch = async () => { calls++; return Response.json({ error: { code: "refresh_token_reused", message: "SECRET" } }, { status: 400 }); };
  await assert.rejects(service.refreshCodexCredential("one"), { code: "codex_refresh_rejected" });
  await assert.rejects(service.refreshCodexCredential("one"), { code: "codex_refresh_rejected" });
  assert.equal(calls, 2);
});

test("Codex and SIWC refuse disabled OAuth proxies without a direct token exchange", async () => {
  const { createPublicProxyPoolItem, patchPublicProxyPoolItem } = await import("../src/server/services/proxyPool.ts");
  const pool = createPublicProxyPoolItem({ name: "synthetic", host: "127.0.0.1", port: 1081 });
  imported();
  service.patchCodexCredentialRouting("one", { proxyPoolId: pool.id });
  const calls = [];
  globalThis.__codexProxyFetch = async (url, init) => {
    calls.push([url, init.method, init.agent.proxy.port, init.body, new Headers(init.headers).get("authorization")]);
    return { status: 204, headers: new Headers() };
  };
  const sessions = [await service.startOAuthLoginSession({ proxyPoolId: pool.id }),
    await service.startOAuthLoginSession({ mode: "siwc", credentialId: "one" })];
  assert.deepEqual(calls, ["https://auth.openai.com/oauth/token", "https://auth.openai.com/api/accounts/oauth/token"]
    .map(url => [url, "HEAD", pool.port, undefined, null]));
  patchPublicProxyPoolItem(pool.id, { enabled: false });
  let direct = 0;
  globalThis.fetch = async () => { direct++; return Response.json(token()); };
  await assert.rejects(service.startOAuthLoginSession({ proxyPoolId: pool.id }), { code: "oauth_proxy_unavailable" });
  for (const { state } of sessions) {
    await assert.rejects(service.finishOAuthCallback(new URLSearchParams({ code: "test", state, client_id: "issued" })),
      { code: "oauth_proxy_unavailable" });
  }
  assert.equal(direct, 0);
});

test("failed OAuth proxy checks create no session and never fall back to direct", async () => {
  const { createPublicProxyPoolItem } = await import("../src/server/services/proxyPool.ts");
  const pool = createPublicProxyPoolItem({ name: "synthetic", host: "127.0.0.1", port: 1082 });
  let direct = 0;
  globalThis.fetch = async () => { direct++; return new Response(); };
  for (const status of [0, 407, 503]) {
    globalThis.__codexProxyFetch = async () => {
      if (!status) throw new Error("connection refused");
      return { status, headers: new Headers() };
    };
    await assert.rejects(service.startOAuthLoginSession({ proxyPoolId: pool.id }), { code: "oauth_proxy_check_failed" });
  }
  assert.equal(direct, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM oauth_pending_states").get().n, 0);
});

test("SIWC binding persists PKCE across workers, preserves outer tokens and reuses registration", async () => {
  imported();
  const started = await service.startOAuthLoginSession({ mode: "siwc", credentialId: "one" });
  const url = new URL(started.authUrl);
  assert.equal(url.origin + url.pathname, "https://auth.openai.com/api/accounts/authorize");
  assert.equal(url.searchParams.get("client_id"), "dynamic_agent_client");
  assert.equal(url.searchParams.get("resource"), "https://api.openai.com/v1");
  assert.equal(url.searchParams.get("scope"), "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct");
  assert.match(url.searchParams.get("ext_agent_host_id"), /^urn:uuid:[0-9a-f-]{36}$/);
  assert.ok(url.searchParams.get("nonce"));
  assert.equal(url.searchParams.get("redirect_uri"), "http://127.0.0.1:1455/auth/callback");
  const result = child(`
    globalThis.fetch = async (url, init) => {
      if (url !== 'https://auth.openai.com/api/accounts/oauth/token' || init.body.get('client_id') !== 'oaiapp_new') throw new Error('wrong endpoint/client');
      if (!init.body.get('code_verifier') || init.body.get('resource') !== 'https://api.openai.com/v1') throw new Error('missing verifier/resource');
      return Response.json(${JSON.stringify(token({ id_token: "id", scope: "openid chatgpt.tokens.use.direct", expires_in: "3600" }))});
    };
    const result = await service.finishOAuthCallback(new URLSearchParams({code:'test', state:${JSON.stringify(started.state)}, client_id:'oaiapp_new'}));
    console.log(JSON.stringify(result));
  `);
  assert.equal(result.id, "one");
  assert.equal(result.metadata.sentinel, "keep");
  assert.equal(result.metadata.use_siwc, true);
  assert.ok(!JSON.stringify(result).includes("rotated-access"));
  const saved = repo.getCodexCredentialWithTokens("one");
  assert.equal(saved.tokens.access_token, "outer-access-one");
  assert.equal(saved.tokens.siwc.client_id, "oaiapp_new");
  assert.equal(Date.parse(saved.tokens.siwc.expires_at) - Date.parse(saved.tokens.siwc.expired), 180_000);
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM codex_credentials").get()).includes("rotated-access"));
  await assert.rejects(service.finishOAuthCallback(new URLSearchParams({ code: "test", state: started.state })), { code: "expired_oauth_state" });
  const again = await service.startOAuthLoginSession({ mode: "siwc", credentialId: "one" });
  const reauth = new URL(again.authUrl);
  assert.equal(reauth.searchParams.get("client_id"), "oaiapp_new");
  assert.equal(reauth.searchParams.has("agent_name_hint"), false);
  assert.equal(reauth.searchParams.get("ext_agent_host_id"), url.searchParams.get("ext_agent_host_id"));
  service.patchCodexCredentialRouting("one", { useSiwc: false });
  assert.equal(repo.getCodexCredentialWithTokens("one").metadata.siwc_connected, true);
});

test("SIWC binding rejects superseded, deleted and replaced targets and mismatched registrations", async () => {
  for (const kind of ["superseded", "deleted", "replaced", "client-id"]) {
    imported("target", kind === "client-id" ? { siwc: siwc() } : {});
    const session = await service.startOAuthLoginSession({ mode: "siwc", credentialId: "target" });
    if (kind === "superseded") await service.startOAuthLoginSession({ mode: "siwc", credentialId: "target" });
    if (kind === "deleted") repo.deleteCodexCredential("target");
    if (kind === "replaced") imported("target", { account_id: "different-account" });
    await assert.rejects(service.finishOAuthCallback(new URLSearchParams({ code: "test", state: session.state, client_id: "oaiapp_other" })),
      { code: kind === "client-id" ? "siwc_invalid_client_id" : "siwc_target_changed" });
  }
});

test("SIWC refresh validates permissions, preserves omitted scopes and isolates partitions", async () => {
  imported("one", { siwc: siwc(), use_siwc: false });
  let calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(url);
    if (url.endsWith("/api/accounts/oauth/token")) {
      assert.equal(init.body.get("client_id"), "oaiapp_issued");
      assert.equal(init.body.get("resource"), "https://api.openai.com/v1");
      assert.equal(init.body.get("scope"), null);
      return Response.json(token({ access_token: "siwc-new", refresh_token: "siwc-rotated" }));
    }
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  };
  await assert.rejects(service.refreshCodexCredential("one"), { code: "codex_refresh_rejected" });
  let saved = repo.getCodexCredentialWithTokens("one");
  assert.equal(saved.tokens.access_token, "outer-access-one");
  assert.equal(saved.tokens.siwc.access_token, "siwc-new");
  assert.equal(saved.tokens.siwc.scope, "openid chatgpt.tokens.use.direct");
  assert.equal(saved.metadata.use_siwc, false, "renewal must not silently enable SIWC");
  assert.equal(calls.length, 2);
  imported("invalid-scope", { siwc: siwc({ refresh_token: "invalid-scope-grant", expires_at: new Date(Date.now() + 60_000).toISOString() }) });
  globalThis.fetch = async () => Response.json(token({ scope: "openid profile" }));
  await assert.rejects(service.ensureFreshCredential("invalid-scope", { useSiwc: true }), { code: "codex_refresh_outcome_unknown" });
  saved = repo.getCodexCredentialWithTokens("one");
  assert.equal(saved.tokens.siwc.refresh_token, "siwc-rotated");
});

test("scheduler renews SIWC at the server window without accelerating outer rotations", async () => {
  const now = Date.now();
  imported("due", { siwc: siwc({ expires_at: new Date(now + 240_000).toISOString(), expired: new Date(now + 60_000).toISOString() }) });
  imported("deferred", { siwc: siwc({ refresh_token: "deferred-grant", expires_at: new Date(now + 240_000).toISOString(), earliest_refresh_at: (now + 60_000) / 1000 }) });
  imported("outer", { expired: new Date(now + 60_000).toISOString(), last_refresh: new Date(now - 3_600_000).toISOString() });
  const calls = [];
  globalThis.fetch = async (url, init) => { calls.push([url, init.body.get("refresh_token")]); return Response.json(token({ expires_in: 7200 })); };
  await refreshExpiringCodexCredentials();
  await refreshExpiringCodexCredentials();
  assert.deepEqual(calls.map(call => call[1]).sort(), ["outer-refresh-outer", "siwc-refresh"]);
  assert.equal(repo.getCodexCredentialWithTokens("due").tokens.access_token, "outer-access-due");
  assert.equal(repo.getCodexCredentialWithTokens("deferred").tokens.siwc.access_token, "siwc-access");
});

test("SIWC import/export roundtrips without exposing credentials in public metadata", async () => {
  const result = imported("one", { siwc: siwc(), use_siwc: true });
  assert.equal(result.metadata.use_siwc, true);
  assert.ok(!JSON.stringify(result).includes("siwc-refresh"));
  const exported = await service.exportCodexCredential("one");
  assert.deepEqual(exported.siwc, siwc());
  assert.equal(exported.use_siwc, true);
  imported("metadata", { metadata: { siwc: siwc(), use_siwc: true } });
  assert.ok(!JSON.stringify(repo.listCodexCredentials()).includes("siwc-refresh"));
  assert.equal(repo.getCodexCredentialWithTokens("metadata").tokens.siwc.refresh_token, "siwc-refresh");
});

test("admin SIWC endpoints require a web session and return public metadata only", async () => {
  imported();
  const start = await import("../app/api/admin/codex/credentials/oauth/start/route.ts");
  const callback = await import("../app/api/admin/codex/credentials/oauth/callback/route.ts");
  const web = await import("../src/server/services/webAccess.ts");
  const request = (body, authenticated = true) => new Request("http://relay.invalid/api/admin/codex/credentials/oauth", {
    method: "POST", headers: { "content-type": "application/json", ...(authenticated ? { cookie: `${web.WEB_SESSION_COOKIE}=${web.createWebSessionToken()}` } : {}) }, body: JSON.stringify(body),
  });
  assert.equal((await start.POST(request({ mode: "siwc", credentialId: "one" }, false))).status, 401);
  const session = await (await start.POST(request({ mode: "siwc", credentialId: "one" }))).json();
  globalThis.fetch = async () => Response.json(token({ id_token: "id", scope: "chatgpt.tokens.use.direct" }));
  const response = await callback.POST(request({ callbackUrl: `http://127.0.0.1:1455/auth/callback?code=test&state=${session.state}&client_id=oaiapp_admin` }));
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.ok(!text.includes("rotated-access") && !text.includes("rotated-refresh"));
  assert.equal(JSON.parse(text).metadata.use_siwc, true);
});
