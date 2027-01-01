import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-codex-transport-"));
Object.assign(process.env, { DATA_DIR: dataDir, RELAY_MAIN_DB_PATH: path.join(dataDir, "main.sqlite"),
  RELAY_LOG_DB_PATH: path.join(dataDir, "logs.sqlite"), RELAY_ENCRYPTION_KEY: "synthetic-transport-key",
  RELAY_IMPORT_LEGACY_CREDENTIALS: "0" });
for (const key of ["RELAY_GLOBAL_SOCKS_PROXY", "RELAY_GLOBAL_PROXY", "CODEX_PROXY"]) delete process.env[key];
const root = new URL("../", import.meta.url);
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
  if (specifier.startsWith("@/")) return nextResolve(new URL(specifier.slice(2) + ".ts", root).href, context);
  return nextResolve(specifier, context);
} });
const { codexFetch } = await import("../src/server/codex/client.ts");
const { codexSessionKey } = await import("../src/server/codex/session.ts");
const { CodexSocket } = await import("../src/server/codex/websocket.ts");
const { proxiedFetch } = await import("../src/server/net/proxy.ts");
const { upsertCodexCredential } = await import("../src/server/repositories/codexCredentials.ts");
const { patchCodexCredentialRouting, importCodexCredentialFromJson, exportCodexCredential } = await import("../src/server/services/codexCredentials.ts");
const { createChannel } = await import("../src/server/services/channels.ts");
const { createApiKey } = await import("../src/server/services/apiKeys.ts");
const { handleRawCodexResponses, handleOpenAIResponses, handleChatCompletions } = await import("../src/server/http/relay.ts");
const { startCodexUpgradeServer } = await import("../src/server/http/codexUpgrade.ts");
const { getMainDb, getLogDb } = await import("../src/server/db/sqlite.ts");
const calls = [];
let rejectUpgrade = 0;
let interrupt = false;
let hold = false;
let overload = false;
const overloaded = { type: "error", error: { code: "server_is_overloaded", message: "synthetic overload",
  headers: { "retry-after-ms": "17000" } } };
const terminal = payload => ({ type: "response.completed", response: { id: "resp-transport", object: "response", status: "completed", model: payload.model, output: [] } });
const upstream = http.createServer(async (req, res) => {
  const parts = [];
  for await (const part of req) parts.push(part);
  const payload = JSON.parse(Buffer.concat(parts).toString());
  calls.push({ transport: "http", path: req.url, payload, headers: req.headers, raw: req.rawHeaders });
  if (overload) {
    res.writeHead(503, { "content-type": "application/json", "retry-after": "23" });
    return res.end(JSON.stringify(overloaded));
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(`data: ${JSON.stringify(terminal(payload))}\n\n`);
});
const gateway = new WebSocketServer({ noServer: true });
gateway.on("headers", headers => headers.push("X-Codex-Test-Quota: retained", "Set-Cookie: private"));
upstream.on("upgrade", (req, socket, head) => {
  if (rejectUpgrade) {
    calls.push({ transport: "handshake", headers: req.headers });
    socket.end(`HTTP/1.1 ${rejectUpgrade} Rejected\r\nRetry-After: 7\r\nContent-Length: 0\r\n\r\n`);
    return;
  }
  gateway.handleUpgrade(req, socket, head, ws => {
    ws.on("message", data => {
      const payload = JSON.parse(data.toString());
      calls.push({ transport: "ws", path: req.url, payload, headers: req.headers, raw: req.rawHeaders });
      if (interrupt) return ws.terminate();
      if (!hold) ws.send(JSON.stringify(overload ? overloaded : terminal(payload)));
    });
  });
});
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
after(async () => {
  for (const ws of gateway.clients) ws.terminate();
  await new Promise(resolve => gateway.close(resolve));
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  getMainDb().close(); getLogDb().close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
function fixture(metadata = {}, planType = "plus") {
  const id = randomUUID();
  upsertCodexCredential({ id, email: "transport@example.invalid", accountId: "account-synthetic", planType,
    tokens: { access_token: "token-synthetic", expired: "2099-01-01T00:00:00Z" }, metadata });
  return createChannel({ provider: "codex", credentialId: id, baseUrl, modelAllowlist: ["gpt-5.4"] });
}
const payload = { model: "gpt-5.4", input: [{ role: "user", content: "synthetic" }] };
const send = (channel, options = {}, body = payload, endpoint = "/responses") => codexFetch(endpoint, body, {
  channel, stream: true, sourceHeaders: new Headers(), ...options,
});

test("Dubias pins the proxy, limits each round to three serial POSTs and requires consecutive evidence", async t => {
  const { claimProbe, runProbe, finishProbe, dubiasSnapshot } = await import("../src/server/services/dubias.ts");
  const model = "gpt-6.3-astra";
  const id = randomUUID();
  upsertCodexCredential({ id, email: "probe@example.invalid", accountId: "probe", planType: "pro",
    tokens: { access_token: "probe-synthetic", expired: "2099-01-01T00:00:00Z" }, metadata: {} });
  const channel = createChannel({ provider: "codex", credentialId: id, baseUrl, modelAllowlist: [model] });
  const target = { credential: id, model };
  const seen = [];
  let active = 0, peak = 0, fail = false;
  const mock = http.createServer(async (req,res) => {
    peak = Math.max(peak, ++active);
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push([req.headers.authorization, JSON.parse(body)]);
    if (seen.length === 5) patchCodexCredentialRouting(id, { proxy: null });
    await new Promise(resolve => setTimeout(resolve, 10));
    active--;
    if (fail) { res.writeHead(429); return res.end(); }
    const frame = terminal({ model });
    frame.response.usage = { input_tokens: 13, output_tokens: 29 };
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(frame)}\n\n`);
  });
  const socks = net.createServer(socket => socket.once("data", () => {
    socket.write(Buffer.from([5,0]));
    socket.once("data", () => {
      socket.write(Buffer.from([5,0,0,1,127,0,0,1,0,0]));
      mock.emit("connection",socket);
    });
  }));
  socks.listen(0,"127.0.0.1");
  await once(socks,"listening");
  t.after(() => { mock.closeAllConnections(); socks.close(); patchCodexCredentialRouting(id,{enabled:false}); });
  patchCodexCredentialRouting(id, { proxy:`socks5://127.0.0.1:${socks.address().port}`, fastEnabled:true, httpToWebsockets:true });
  const latest = () => dubiasSnapshot().rows.find(row => row.credential === id).runs[0];
  const start = Date.now(), period = 6 * 3600_000;
  const job = claimProbe(undefined,start);
  assert.equal(job.channel.id,channel.id);
  assert.equal(claimProbe(target,start),undefined);
  await runProbe(job);
  assert.equal(seen.length,3,JSON.stringify(latest()));
  assert.equal(peak,1);
  for (const [auth, body] of seen) {
    assert.equal(auth,"Bearer probe-synthetic");
    assert.equal(body.model,model);
    assert.equal(body.service_tier,undefined);
  }
  assert.equal(latest().tokens,126);
  assert.equal(latest().state,"insufficient");
  assert.equal(claimProbe(undefined,start+period-1),undefined);
  assert.equal(claimProbe(target,start+599999),undefined);
  fail = true;
  await runProbe(claimProbe(undefined,start+period));
  assert.equal(seen.length,4);
  assert.equal(latest().state,"failed");
  const score = { candidate:"gpt-6-luna", probability:.97, valid:true, replay:false };
  for (const [i, [change, expected]] of [[{},"watch"],[{replay:true},"insufficient"],[{},"watch"],[{},"alert"],[{candidate:model},"consistent"]].entries()) {
    finishProbe(claimProbe(target,start+(i+2)*period), "bank", { ...score, ...change });
    assert.equal(latest().state, expected);
  }
  fail = false;
  await runProbe(claimProbe(target,start+7*period));
  assert.equal(seen.length,5);
  assert.equal(latest().reason,"绑定代理不可用");
  assert.equal(getMainDb().prepare("SELECT count(*) n FROM credential_leases WHERE credential_id=?").get(id).n,0);
});

test("Pro 5x aliases enable Fast, persist the switch, and forward priority", async () => {
  for (const planType of ["prolite", "pro-lite", "pro_lite"]) {
    const channel = fixture({}, planType);
    const saved = patchCodexCredentialRouting(channel.credentialId, { fastEnabled: true });
    assert.equal(saved.fastEnabled, true);
    const exported = await exportCodexCredential(channel.credentialId);
    assert.equal(exported.fast_enabled, true);
    const imported = importCodexCredentialFromJson({ ...exported, id: randomUUID(), plan_type: planType });
    assert.equal(imported.fastEnabled, true);
    const importedByType = importCodexCredentialFromJson({ ...exported, id: randomUUID(), plan_type: undefined, planType: undefined, type: planType });
    assert.equal(importedByType.planType, planType);
    await (await send(channel)).response.text();
    assert.equal(calls.at(-1).payload.service_tier, "priority");
    patchCodexCredentialRouting(channel.credentialId, { fastEnabled: false });
    await (await send(channel)).response.text();
    assert.equal(calls.at(-1).payload.service_tier, undefined);
  }
  const named = importCodexCredentialFromJson({ type: "codex", name: "pro-lite-demo", access_token: "synthetic", id: randomUUID() });
  assert.equal(named.planType, "prolite");
  assert.equal(named.fastEnabled, false);
  const pro = fixture({}, "pro");
  patchCodexCredentialRouting(pro.credentialId, { fastEnabled: true });
  await (await send(pro)).response.text();
  assert.equal(calls.at(-1).payload.service_tier, "priority");
  const plus = fixture({ fast_service_tier: true }, "plus");
  await (await send(plus)).response.text();
  assert.equal(calls.at(-1).payload.service_tier, undefined);
  assert.throws(() => patchCodexCredentialRouting(plus.credentialId, { fastEnabled: true }), /Fast service tier/);
  const plusExport = await exportCodexCredential(plus.credentialId);
  assert.throws(() => importCodexCredentialFromJson({ ...plusExport, id: randomUUID(), fast_enabled: true }), /Fast service tier/);
});

test("HTTP-to-WebSocket opt-in is independent of native WS and keeps compact/images on HTTP", async () => {
  const channel = fixture({ upstream_transport: "http" });
  await (await send(channel)).response.text();
  assert.equal(calls.at(-1).transport, "http");
  patchCodexCredentialRouting(channel.credentialId, { httpToWebsockets: true });
  const exported = await exportCodexCredential(channel.credentialId);
  assert.equal(exported.http_to_websockets, true);
  const imported = importCodexCredentialFromJson({ ...exported, id: randomUUID() });
  assert.equal(imported.metadata.http_to_websockets, true);
  let result = await send(channel, {}, { ...payload, generate: false, stream_options: { include_usage: true } });
  assert.equal(result.response.headers.get("x-codex-test-quota"), "retained");
  assert.equal(result.response.headers.get("upgrade"), null);
  assert.match(await result.response.text(), /response.completed/);
  assert.equal(calls.at(-1).transport, "ws");
  assert.equal(calls.at(-1).payload.generate, undefined);
  assert.equal(calls.at(-1).payload.stream_options, undefined);
  await (await send(channel, {}, payload, "/responses/compact")).response.text();
  assert.equal(calls.at(-1).transport, "http");
  await (await send(channel, {}, { model: "gpt-image-2", prompt: "synthetic" }, "/images/generations")).response.text();
  assert.equal(calls.at(-1).transport, "http");
  patchCodexCredentialRouting(channel.credentialId, { httpToWebsockets: false });
  result = await send(channel);
  await result.response.text();
  assert.equal(calls.at(-1).transport, "http");
});

test("only eligible upgrade failures fall back; a started or interrupted generation never replays", async () => {
  const channel = fixture({ http_to_websockets: true });
  try {
    for (const status of [404, 405, 426, 501, 502, 503, 400, 401, 403, 429, 500]) {
      rejectUpgrade = status;
      const start = calls.length;
      const result = await send(channel);
      await result.response.text();
      const eligible = [404, 405, 426, 501, 502, 503].includes(status);
      assert.equal(result.response.status, eligible ? 200 : status);
      assert.deepEqual(calls.slice(start).map(c => c.transport), eligible ? ["handshake", "http"] : ["handshake"]);
    }
    rejectUpgrade = 0; interrupt = true;
    const start = calls.length;
    await assert.rejects(async () => (await send(channel)).response.text(), /closed before completion/);
    assert.deepEqual(calls.slice(start).map(c => c.transport), ["ws"]);
  } finally { rejectUpgrade = 0; interrupt = false; }
});

test("exclude lists leave as repeated nonblank fields on both transports and stay isolated from SIWC", async () => {
  for (const ws of [false, true]) {
    const channel = fixture({ http_to_websockets: ws });
    const sourceHeaders = new Headers();
    sourceHeaders.append("X-Codex-Exclude", "reasoning_encrypted");
    sourceHeaders.append("x-codex-exclude", " internal_meta ");
    sourceHeaders.set("X-Codex-Exclude-Stream-Fields", " , ");
    sourceHeaders.set("thread-id", "thread-37");
    await (await send(channel, { sourceHeaders })).response.text();
    const call = calls.at(-1);
    const values = call.raw.flatMap((name, i) => i % 2 === 0 && name.toLowerCase() === "x-codex-exclude" ? [call.raw[i + 1]] : []);
    assert.deepEqual(values, ["reasoning_encrypted", "internal_meta"]);
    assert.equal(call.headers["x-codex-exclude-stream-fields"], undefined);
    assert.equal(call.headers["thread-id"], "thread-37");
  }
});

test("session cache keys isolate generic sessions by caller while retaining explicit and Claude identities", () => {
  for (const header of ["x-session-id", "x-session-affinity"]) {
    const key = (caller, session) => codexSessionKey(caller, new Headers({ [header]: session }), {}, payload, "chat");
    assert.equal(key("caller-a", "s-1"), key("caller-a", "s-1"));
    assert.notEqual(key("caller-a", "s-1"), key("caller-b", "s-1"));
    assert.notEqual(key("caller-a", "s-1"), key("caller-a", "s-2"));
    assert.equal(codexSessionKey("a", new Headers({ [header]: "s-1" }), { prompt_cache_key: "explicit" }, payload, "chat"), "explicit");
  }
  const headers = new Headers({ "x-claude-code-session-id": "claude-37" });
  assert.equal(codexSessionKey("a", headers, {}, payload, "messages"), codexSessionKey("b", headers, {}, payload, "messages"));
});

test("request cancellation interrupts a handshake and active stream without leaking into a later completed turn", async () => {
  const pending = http.createServer();
  const sockets = new Set();
  pending.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  pending.listen(0, "127.0.0.1");
  await once(pending, "listening");
  const controller = new AbortController();
  const socket = new CodexSocket();
  const opening = socket.request({ httpUrl: `http://127.0.0.1:${pending.address().port}/responses`,
    headers: {}, payload, timeoutMs: 30000, channelId: "c", credentialId: "a", signal: controller.signal });
  try {
    await once(pending, "connection");
    controller.abort();
    await assert.rejects(opening, /Client disconnected/);
  } finally {
    socket.close();
    for (const connection of sockets) connection.destroy();
    await new Promise(resolve => pending.close(resolve));
  }
  const channel = fixture({ http_to_websockets: true });
  const active = new AbortController();
  hold = true;
  try {
    const result = await send(channel, { signal: active.signal });
    const reading = result.response.text();
    active.abort();
    await assert.rejects(reading, /canceled/);
  } finally { hold = false; }
  const reusable = new CodexSocket();
  const done = new AbortController();
  try {
    await (await reusable.request({ httpUrl: baseUrl + "/responses", headers: {}, payload, timeoutMs: 1000,
      channelId: "c", credentialId: "a", signal: done.signal })).text();
    done.abort();
    assert.match(await (await reusable.request({ httpUrl: baseUrl + "/responses", headers: {}, payload: { ...payload, previous_response_id: "resp-transport" },
      timeoutMs: 1000, channelId: "c", credentialId: "a" })).text(), /response.completed/);
  } finally { reusable.close(); }
});

test("HTTP and WS retry only SOCKS setup, never a sent POST or interrupted SSE", { timeout: 5000 }, async t => {
  const accepted = [];
  const posts = [];
  let drops = 1, mode = "ok", stream;
  const target = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    posts.push(body);
    if (req.url === "/reset") return req.socket.destroy();
    if (req.url === "/stream") {
      stream = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      return res.write("data: first\n\n");
    }
    res.end("ok");
  });
  const socks = net.createServer(socket => {
    accepted.push(socket);
    socket.once("data", () => {
      if (drops > 0) { drops--; return socket.destroy(); }
      if (mode === "stall") return;
      if (mode === "reject") return socket.end(Buffer.from([5, 255]));
      socket.write(Buffer.from([5, 0]));
      socket.once("data", request => {
        assert.equal(request.readUInt16BE(request.length - 2), upstream.address().port);
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
        (mode === "ws" ? upstream : target).emit("connection", socket);
      });
    });
  });
  socks.listen(0, "127.0.0.1");
  await once(socks, "listening");
  const ws = new CodexSocket();
  t.after(() => { ws.close(); for (const s of accepted) s.destroy(); socks.close(); });
  const proxy = { enabled: true, type: "socks5h", host: "127.0.0.1", port: socks.address().port, username: "", password: "" };
  const post = (path, options, signal) => proxiedFetch(baseUrl + path, { method: "POST", body: path, signal }, proxy, options);
  assert.equal(await (await post("/ok")).text(), "ok");
  assert.equal(accepted.length, 2);
  const reader = (await post("/stream")).body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "data: first\n\n");
  await assert.rejects(post("/reset"));
  assert.equal(accepted.length, 4);
  assert.equal(stream.destroyed, false);
  stream.destroy();
  await assert.rejects(reader.read());
  assert.deepEqual(posts, ["/ok", "/stream", "/reset"]);
  drops = 3;
  await assert.rejects(post("/disabled", { retry: false }));
  assert.equal(accepted.length, 5);
  await assert.rejects(post("/limit"));
  assert.equal(accepted.length, 7);
  mode = "reject";
  await assert.rejects(post("/auth"));
  assert.equal(accepted.length, 8);
  mode = "stall";
  const closed = once(socks, "connection").then(([socket]) => once(socket, "close"));
  await assert.rejects(post("/timeout", {}, AbortSignal.timeout(100)));
  await closed;
  assert.equal(accepted.length, 9);
  mode = "ws"; drops = 1;
  const before = calls.length;
  const response = await ws.request({ httpUrl: baseUrl + "/responses", headers: {}, payload, timeoutMs: 1000,
    channelId: "c", credentialId: "a", proxy });
  assert.match(await response.text(), /response.completed/);
  assert.equal(accepted.length, 11);
  assert.equal(calls.length, before + 1);
});

test("canceling a blocked SOCKS negotiation closes the proxy socket immediately", { timeout: 5000 }, async () => {
  const accepted = [];
  const proxy = net.createServer(socket => { accepted.push(socket); socket.resume(); });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const socket = new CodexSocket();
  const controller = new AbortController();
  const greeting = once(proxy, "connection").then(([s]) => once(s, "data"));
  const opening = socket.request({ httpUrl: baseUrl + "/responses", headers: {}, payload, timeoutMs: 30000,
    channelId: "c", credentialId: "a", signal: controller.signal,
    proxy: { enabled: true, type: "socks5", host: "127.0.0.1", port: proxy.address().port, username: "", password: "" } });
  try {
    await greeting;
    const closed = once(accepted[0], "close");
    controller.abort();
    await assert.rejects(opening, /Client disconnected/);
    await closed;
  } finally {
    socket.close();
    for (const s of accepted) s.destroy();
    await new Promise(resolve => proxy.close(resolve));
  }
});

test("Codex overload cooldowns reconcile across HTTP entry points and suppress account hints when another account is healthy", async () => {
  overload = true;
  try {
    for (const handler of [handleRawCodexResponses, handleOpenAIResponses, handleChatCompletions]) {
      for (const stream of [false, true]) {
        for (const alternative of [false, true]) {
          const channel = fixture();
          const key = createApiKey({ channelAllowlist: [channel.id, ...(alternative ? [fixture().id] : [])], modelAllowlist: [payload.model] });
          const sendRequest = () => handler(new Request("http://relay.invalid/v1/responses", {
            method: "POST", headers: { authorization: `Bearer ${key.key}` },
            body: JSON.stringify({ ...payload, messages: [{ role: "user", content: "synthetic" }], stream }),
          }));
          const response = await sendRequest();
          assert.equal(response.status, 503);
          const retry = response.headers.get("retry-after");
          if (alternative) assert.equal(retry, null, handler.name);
          else assert.ok(Number(retry) >= 16 && Number(retry) <= 17, `${handler.name}: ${retry}`);
          await response.text();
          if (!alternative) {
            const before = calls.length;
            const cooling = await sendRequest();
            assert.equal(cooling.status, 503);
            assert.equal((await cooling.json()).error.code, "server_is_overloaded");
            assert.ok(Number(cooling.headers.get("retry-after")) > 0);
            assert.equal(calls.length, before);
          }
        }
      }
    }
  } finally { overload = false; }
});

test("WebSocket overloads request full replay with 1012 when a continuation can move, otherwise close with 1013", { timeout: 10000 }, async () => {
  const server = await startCodexUpgradeServer(0);
  try {
    for (const alternative of [false, true]) {
      const channel = fixture({ upstream_transport: "websocket" });
      const key = createApiKey({ channelAllowlist: [channel.id, ...(alternative ? [fixture().id] : [])], modelAllowlist: [payload.model] });
      const client = new WebSocket(`ws://127.0.0.1:${server.address().port}/v1/responses`, { headers: { authorization: `Bearer ${key.key}` } });
      try {
        await once(client, "open");
        const completed = once(client, "message");
        client.send(JSON.stringify({ ...payload, type: "response.create" }));
        assert.equal(JSON.parse((await completed)[0].toString()).type, "response.completed");
        overload = true;
        const events = [];
        client.on("message", frame => events.push(JSON.parse(frame.toString())));
        const closed = once(client, "close");
        client.send(JSON.stringify({ type: "response.append", input: [{ role: "user", content: "next" }] }));
        assert.equal((await closed)[0], alternative ? 1012 : 1013);
        assert.equal(events.length, alternative ? 0 : 1);
        if (!alternative) {
          assert.equal(events[0].error.code, "server_is_overloaded");
          assert.ok(Number(events[0].headers["retry-after"]) > 0);
          assert.equal(events[0].error.headers?.["retry-after-ms"], undefined);
        }
      } finally { overload = false; client.terminate(); }
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
});
