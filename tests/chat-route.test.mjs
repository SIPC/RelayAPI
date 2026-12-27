import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { Worker } from "node:worker_threads";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { WebSocket, WebSocketServer } from "ws";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-chat-route-"));
process.env.DATA_DIR = dataDir;
process.env.RELAY_MAIN_DB_PATH = path.join(dataDir, "main.sqlite");
process.env.RELAY_LOG_DB_PATH = path.join(dataDir, "logs.sqlite");
process.env.RELAY_ENCRYPTION_KEY = "synthetic-chat-route-encryption";
process.env.RELAY_IMPORT_LEGACY_CREDENTIALS = "0";
for (const name of ["RELAY_GLOBAL_SOCKS_PROXY", "RELAY_GLOBAL_PROXY", "CODEX_PROXY"]) delete process.env[name];
const projectRoot = new URL("../", import.meta.url);
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
  // These route tests intercept fetch to inspect the unified application profile.
  // claude-transport.test.mjs exercises the real socket/uTLS transport separately.
  if (specifier === "@/src/server/claude/transport") {
    const proxy = new URL("src/server/net/proxy.ts", projectRoot).href;
    return { url: `data:text/javascript,${encodeURIComponent(`export { proxiedFetch as claudeTransportFetch } from ${JSON.stringify(proxy)};`)}`, shortCircuit: true };
  }
  if (specifier.startsWith("@/")) return nextResolve(new URL(specifier.slice(2) + ".ts", projectRoot).href, context);
  return nextResolve(specifier, context);
} });
const { handleChatCompletions, handleOpenAIResponses: handleResponses, handleClaudeMessages, handleClaudeCountTokens } =
  await import("../src/server/http/relay.ts");
const { upsertCodexCredential } = await import("../src/server/repositories/codexCredentials.ts");
const { upsertClaudeCredential, getClaudeCredentialWithTokens, updateClaudeCredential } = await import("../src/server/repositories/claudeCredentials.ts");
const { createChannel, patchChannel, selectChannelForRequest } = await import("../src/server/services/channels.ts");
const { createApiKey, patchApiKey, authenticateRelayRequest } = await import("../src/server/services/apiKeys.ts");
const { getMainDb, getLogDb } = await import("../src/server/db/sqlite.ts");
const calls = [];
const accountId = "10000000-0000-4000-8000-000000000001";
const system = "CUSTOM_SYSTEM_SENTINEL: Reply in Chinese.";
let mode = "normal";
let breakCodexStream;
let codexStreamClosed;
let releaseClaudeStream;
const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const payload = JSON.parse(Buffer.concat(chunks).toString());
  calls.push({ path: req.url, headers: req.headers, payload });
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  const quotaHeaders = req.url.endsWith("/responses") ? {
    "x-codex-primary-used-percent": "25", "x-codex-primary-window-minutes": "300",
    "x-codex-secondary-used-percent": "40", "x-codex-secondary-window-minutes": "10080",
    "x-codex-primary-reset-at": reset, "x-codex-secondary-reset-at": reset,
  } : {
    "anthropic-ratelimit-unified-5h-utilization": "0.25", "anthropic-ratelimit-unified-7d-utilization": "0.4",
    "anthropic-ratelimit-unified-5h-reset": reset, "anthropic-ratelimit-unified-7d-reset": reset,
  };
  if (mode === "rate-limited") {
    res.writeHead(429, { "content-type": "application/json", ...quotaHeaders });
    res.end('{"type":"error","error":{"type":"rate_limit_error","message":"synthetic limit"}}'); return;
  }
  if (mode === "reject") {
    res.writeHead(400, { "content-type": "application/json" });
    res.end('{"type":"error","error":{"type":"invalid_request_error","message":"synthetic rejection"}}'); return;
  }
  if (mode === "unavailable") {
    res.writeHead(503, { "content-type": "application/json" });
    res.end('{"type":"error","error":{"type":"api_error","message":"synthetic outage"}}'); return;
  }
  const headers = { "content-type": "application/json", "set-cookie": "private", "anthropic-organization-id": "private-org", ...quotaHeaders };
  if (req.url.includes("count_tokens")) { res.writeHead(200, headers); res.end('{"input_tokens":12}'); return; }
  if (req.url.endsWith("/responses") && mode === "codex-tool") {
    // Calls the first declared tool by its (possibly shortened) upstream name.
    res.writeHead(200, { ...headers, "content-type": "text/event-stream" });
    const item = { type: "function_call", call_id: "call_1", name: payload.tools[0].name, arguments: "{\"q\":\"b\"}" };
    const response = { id: "resp-tool", object: "response", model: payload.model, output: [item],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
    for (const event of [
      { type: "response.created", response: { ...response, output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      { type: "response.function_call_arguments.delta", output_index: 0, delta: item.arguments },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response },
    ]) res.write("data: " + JSON.stringify(event) + "\n\n");
    res.end(); return;
  }
  if (req.url.endsWith("/responses")) {
    res.writeHead(200, { ...headers, "content-type": "text/event-stream" });
    const response = { id: "resp-test", object: "response", model: payload.model,
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "你好" }] }],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } };
    if (mode === "replay") response.output.unshift({ type: "reasoning", encrypted_content: "gAAAA-synthetic", summary: [] });
    const events = [
      { type: "response.created", response: { ...response, output: [] } },
      { type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "你好" },
      { type: "response.completed", response },
    ];
    if (mode === "codex-socket-error") {
      for (const event of events.slice(0, 2)) res.write("data: " + JSON.stringify(event) + "\n\n");
      breakCodexStream = () => res.destroy();
      codexStreamClosed = once(res, "close");
      return;
    }
    if (mode === "codex-truncated") {
      for (const event of events.slice(0, 2)) res.write("data: " + JSON.stringify(event) + "\n\n");
      res.end();
      return;
    }
    if (mode === "codex-split-mid-line") {
      // A network read can end anywhere in a data line, here right before a colon.
      const bytes = Buffer.from(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""));
      const cut = bytes.indexOf(':{"input_tokens"');
      res.write(bytes.subarray(0, cut));
      await new Promise((resolve) => setTimeout(resolve, 20));
      res.write(bytes.subarray(cut));
      res.end(); return;
    }
    if (mode === "codex-split-frames") {
      // One SSE frame spanning several network reads, as when response.created echoes a large tools list.
      const big = { ...response, tools: [{ type: "function", name: "t", description: "a".repeat(3000) }], output: [] };
      const framed = [{ type: "response.created", response: big }, ...events.slice(1)]
        .map((event) => "data: " + JSON.stringify(event) + "\n\n");
      for (const frame of framed) {
        const bytes = Buffer.from(frame);
        for (let i = 0; i < bytes.length; i += 1000) {
          res.write(bytes.subarray(i, i + 1000));
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
      res.end(); return;
    }
    for (const event of events) res.write("data: " + JSON.stringify(event) + "\n\n");
    res.end(); return;
  }
  const message = { id: "msg-test", type: "message", role: "assistant", model: payload.model,
    content: [{ type: "text", text: "你好" }], stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 5 } };
  if (!payload.stream) { res.writeHead(200, headers); res.end(JSON.stringify(message)); return; }
  res.writeHead(200, { ...headers, "content-type": "text/event-stream" });
  const events = [
    { type: "message_start", message: { ...message, content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你好" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    ...(["truncated", "held-claude"].includes(mode) ? [] : [{ type: "message_stop" }]),
  ];
  const bytes = Buffer.from(events.map((event) => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""));
  for (let i = 0; i < bytes.length; i += 17) res.write(bytes.subarray(i, i + 17));
  if (mode === "held-claude") {
    releaseClaudeStream = (success) => success === "socket" ? res.destroy()
      : res.end(success ? 'event: message_stop\ndata: {"type":"message_stop"}\n\n' : "");
    return;
  }
  res.end();
});
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
const baseUrl = "http://127.0.0.1:" + upstream.address().port;
after(async () => {
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  getMainDb().close(); getLogDb().close();
  assert.equal(path.dirname(path.resolve(dataDir)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(dataDir).startsWith("relay-chat-route-"));
  fs.rmSync(dataDir, { recursive: true, force: true });
});
function setup(provider, model = provider === "claude" ? "claude-sonnet-4-6" : "gpt-6.1-sol") {
  const id = "synthetic-" + randomUUID();
  const input = { id, email: "test@example.invalid", accountId,
    tokens: { access_token: provider === "claude" ? "sk-ant-oat01-synthetic" : "synthetic-codex",
      expired: "2099-01-01T00:00:00Z" }, metadata: { upstream_transport: "websocket" } };
  if (provider === "claude") upsertClaudeCredential(input);
  else upsertCodexCredential({ ...input, planType: "plus" });
  const channel = createChannel({ provider, credentialId: id,
    baseUrl: baseUrl + (provider === "claude" ? "" : "/backend-api/codex"), modelAllowlist: [model] });
  const key = createApiKey({ channelAllowlist: [channel.id], modelAllowlist: [model] });
  return { id, channel, key, model };
}

test("Claude official transport keeps the unified profile and commits only completed conversation turns", async () => {
  const { claudeFetch } = await import("../src/server/claude/client.ts");
  const { id } = setup("claude");
  const originalFetch = globalThis.fetch;
  const captured = [];
  let reply = () => Response.json({ type: "message", id: "msg_first", stop_reason: "tool_use" }, { headers: { "request-id": "req_first" } });
  globalThis.fetch = async (url, init) => {
    captured.push({ url, headers: new Headers(init.headers), payload: JSON.parse(init.body) });
    return reply();
  };
  const send = (options = {}, content = [{ type: "tool_result", tool_use_id: "tool_one", content: "done" }]) => claudeFetch({ model: "claude-sonnet-5-6", max_tokens: 128,
    messages: [{ role: "user", content }],
  }, { credentialId: id, stream: true, sourceHeaders: new Headers({
    "x-claude-code-session-id": "10000000-0000-4000-8000-000000000099",
    "user-agent": "claude-cli/9.9.9", "x-stainless-runtime-version": "v99", "x-claude-code-environment-id": "caller-env",
  }), ...options });
  const billing = call => call.payload.system[0].text;
  try {
    await (await send()).response.text();
    const first = captured.at(-1);
    assert.equal(first.headers.get("accept"), "application/json");
    assert.equal(first.headers.get("accept-encoding"), "gzip, deflate, br, zstd");
    assert.equal(first.headers.get("user-agent"), "claude-cli/2.1.354 (external, cli)");
    assert.equal(first.headers.get("x-stainless-runtime-version"), "v26.12.1");
    assert.equal(first.headers.get("x-claude-code-environment-id"), null);
    assert.equal(first.headers.get("x-claude-1p-request-class"), "main");
    assert.equal(first.headers.get("x-claude-code-prompt-id"), /cc_prompt_id=([^;]+);/.exec(billing(first))[1]);
    assert.deepEqual(first.payload.diagnostics, { previous_message_id: null });

    reply = () => new Response('data: {"type":"message_start","message":{"id":"msg_truncated"}}\n\n', { headers: { "content-type": "text/event-stream" } });
    await (await send()).response.text();
    assert.deepEqual(captured.at(-1).payload.diagnostics, { previous_message_id: "msg_first" });
    assert.match(billing(captured.at(-1)), /cc_prev_req=req_first;/);
    assert.match(billing(captured.at(-1)), /cc_prompt_index=0; cc_turn_index=2;/);

    reply = () => Response.json({ type: "message", id: "msg_older", stop_reason: "end_turn" });
    const older = await send();
    reply = () => new Response('data: {"type":"message_start","message":{"id":"msg_newer"}}\r\n\r\ndata: {"type":"message_stop"}\r\n\r\n', {
      headers: { "content-type": "text/event-stream", "request-id": "req_newer" },
    });
    await (await send()).response.text();
    await older.response.text();
    reply = () => Response.json({ type: "message", id: "msg_check", stop_reason: "end_turn" });
    await (await send()).response.text();
    assert.deepEqual(captured.at(-1).payload.diagnostics, { previous_message_id: "msg_newer" });
    assert.match(billing(captured.at(-1)), /cc_turn_index=3;/);

    reply = () => new Response('data: {"type":"message_start","message":{"id":"msg_failed"}}\n\ndata: {"type":"error","error":{"type":"api_error"}}\n\ndata: {"type":"message_stop"}\n\n', {
      headers: { "content-type": "text/event-stream" },
    });
    await (await send()).response.text();
    reply = () => Response.json({ type: "message", id: "msg_next_prompt", stop_reason: "end_turn" });
    await (await send({}, "A new human prompt")).response.text();
    const next = captured.at(-1);
    assert.deepEqual(next.payload.diagnostics, { previous_message_id: "msg_check" });
    assert.match(billing(next), /cc_prompt_index=1; cc_turn_index=1;/);
    assert.notEqual(next.headers.get("x-claude-code-prompt-id"), first.headers.get("x-claude-code-prompt-id"));

    await (await send({ sourceHeaders: new Headers({ "x-claude-code-agent-id": "child-agent" }) })).response.text();
    const subagent = captured.at(-1);
    assert.equal(subagent.headers.get("x-claude-code-request-class"), null);
    assert.equal(subagent.headers.get("x-claude-code-agent-id"), null);
    assert.doesNotMatch(billing(subagent), /cc_turn_origin=|cc_prompt_index=|cc_turn_index=/);

    await (await send({ upstreamPath: "/v1/messages/count_tokens" })).response.text();
    const count = captured.at(-1);
    assert.equal(count.headers.get("x-stainless-timeout"), null);
    assert.equal(count.headers.get("x-claude-code-request-class"), null);
    assert.equal(count.payload.diagnostics, undefined);

    await (await send({ baseUrl: "https://custom.invalid" })).response.text();
    const custom = captured.at(-1);
    assert.equal(custom.headers.get("accept"), "text/event-stream");
    assert.equal(custom.headers.get("accept-encoding"), "identity");
    assert.equal(custom.headers.get("x-client-request-id"), null);
    assert.equal(custom.payload.diagnostics, undefined);
    assert.doesNotMatch(billing(custom), /cc_turn_index=/);

    const other = setup("claude");
    await (await send({ credentialId: other.id })).response.text();
    assert.deepEqual(captured.at(-1).payload.diagnostics, { previous_message_id: null });
    await (await send({ sourceHeaders: new Headers({ "x-claude-code-session-id": randomUUID() }) })).response.text();
    assert.deepEqual(captured.at(-1).payload.diagnostics, { previous_message_id: null });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function request(key, payload, url = "/v1/chat/completions", extra = {}) {
  return new Request("http://relay.invalid" + url, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + key.key, ...extra },
    body: JSON.stringify(payload),
  });
}
function log(channel) {
  return getLogDb().prepare("SELECT * FROM request_logs WHERE channel_id=? ORDER BY rowid DESC LIMIT 1").get(channel.id);
}
function assertQuota(response, provider) {
  assert.equal(response.headers.get("x-relay-quota-provider"), provider);
  assert.equal(response.headers.get("x-relay-quota-source"), "upstream");
  assert.equal(response.headers.get("x-relay-quota-5h-remaining-percent"), "75");
  assert.equal(response.headers.get("x-relay-quota-7d-remaining-percent"), "60");
  assert.ok(response.headers.get("x-relay-quota-5h-reset-at"));
  const raw = provider === "codex" ? "x-codex-primary-used-percent" : "anthropic-ratelimit-unified-5h-utilization";
  assert.ok(response.headers.get(raw));
}
test("Chat and Responses accept declared JSON bodies up to 100 MiB and reject larger ones", async () => {
  mode = "normal";
  const { key, model } = setup("claude");
  for (const [handler, url] of [[handleChatCompletions, "/v1/chat/completions"], [handleResponses, "/v1/responses"]]) {
    for (const [bytes, status] of [[25 * 1024 * 1024 + 1, 200], [100 * 1024 * 1024, 200], [100 * 1024 * 1024 + 1, 413]]) {
      const payload = url === "/v1/responses"
        ? { model, input: "Hi" } : { model, messages: [{ role: "user", content: "Hi" }] };
      const before = calls.length;
      // Exercise the early Content-Length gate without allocating a 100 MiB fixture.
      const response = await handler(request(key, payload, url, { "content-length": String(bytes) }));
      assert.equal(response.status, status, url + " Content-Length=" + bytes);
      const body = await response.json();
      if (status === 413) {
        assert.equal(body.error.code, "body_too_large");
        assert.equal(calls.length, before);
      } else {
        assert.ok(JSON.stringify(body).includes("你好"));
        assert.equal(calls.length, before + 1);
      }
    }
  }
});

test("Codex Responses preserves multiple large image and text fields in UTF-8 JSON", async () => {
  mode = "normal";
  const { key, model } = setup("codex");
  const image = "data:image/png;base64," + "aB+/".repeat(20000) + "QQ==";
  for (const marker of ["中文 🌍", "\0relay-large-string"]) {
    const input = [{ role: "user", content: [
      { type: "input_text", text: marker },
      { type: "input_image", image_url: image },
      { type: "input_text", text: "x".repeat(65535) + "\n\"\\🎨\ud800" },
      { type: "input_image", image_url: "data:image/jpeg;base64," + "AQID".repeat(17000) },
    ] }];
    const response = await handleResponses(request(key, { model, input, stream: true }, "/v1/responses",
      { "session-id": "synthetic-large-input" }));
    assert.equal(response.status, 200);
    assert.match(await response.text(), /response.completed/);
    const call = calls.at(-1);
    assert.deepEqual(call.payload.input, input);
    assert.equal(Number(call.headers["content-length"]), Buffer.byteLength(JSON.stringify(call.payload)));
  }
});

test("Codex compresses only large official uploads and replays rejected JSON once byte for byte", async (t) => {
  const { key, model, channel } = setup("codex");
  const text = "x".repeat(512 * 1024 - 1) + "🎨\n\"\\\ud800\u0000";
  const input = [{ role: "user", content: [
    { type: "input_text", text },
    { type: "input_image", image_url: "data:image/png;base64," + "aB+/".repeat(256 * 1024) },
  ] }];
  const seen = [];
  const statuses = [200, 200, 200, 415, 200, 400, 400, 503];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const encoded = new Headers(init.headers).get("content-encoding");
    const wire = Buffer.from(await new Response(init.body).arrayBuffer());
    const body = encoded === "zstd" ? zstdDecompressSync(wire) : wire;
    seen.push({ encoded, body, size: wire.length });
    const status = statuses.shift();
    if (status !== 200) return new Response("rejected", { status });
    return new Response('data: {"type":"response.completed","response":{"output":[]}}\n\n');
  });
  const send = async (content = input) => {
    const result = await handleResponses(request(key, { model, input: content, stream: true },
      "/v1/responses", { "session-id": "large-encode" }));
    await result.text();
    return result.status;
  };
  assert.equal(await send(), 200); // Custom endpoint.
  patchChannel(channel.id, { baseUrl: "https://chatgpt.com/backend-api/codex" });
  assert.equal(await send("small"), 200);
  assert.equal(await send(), 200);
  assert.equal(await send(), 200);
  assert.equal(await send(), 400);
  assert.equal(await send(), 503);
  assert.deepEqual(seen.map(x => x.encoded), [null, null, "zstd", "zstd", null, "zstd", null, "zstd"]);
  assert.deepEqual(JSON.parse(seen[2].body).input, input);
  assert.ok(seen[2].size < seen[2].body.length);
  for (const entry of seen.slice(2)) assert.ok(entry.body.equals(seen[0].body));
});

test("Responses queues large uploads FIFO before reading, bypasses small requests and frees aborted slots", async () => {
  mode = "normal";
  const { key, model } = setup("codex");
  const large = { "content-length": String(16 * 1024 * 1024) };
  const make = (input, headers = large) => request(key, { model, input, stream: true }, "/v1/responses", headers);
  const controller = new AbortController();
  let unblock;
  const held = handleResponses(new Request("http://relay.invalid/v1/responses", {
    method: "POST", headers: { ...large, authorization: "Bearer " + key.key }, duplex: "half",
    body: new ReadableStream({ start(c) { unblock = () => c.close(); } }),
  }));
  const canceled = handleResponses(new Request(make("canceled"), { signal: controller.signal }));
  const first = make("first");
  const queued = handleResponses(first);
  const rejected = await handleResponses(make("overflow"));
  assert.equal(rejected.status, 429);
  assert.equal(rejected.headers.get("retry-after"), "15");
  const expanded = Buffer.alloc(16 * 1024 * 1024, 32);
  for (const compressed of [false, true]) {
    const body = compressed ? zstdCompressSync(expanded) : expanded;
    const headers = new Headers({ authorization: "Bearer " + key.key });
    if (compressed) {
      headers.set("content-encoding", "zstd");
      headers.set("content-length", String(body.length));
    }
    const result = await handleResponses(new Request("http://relay.invalid/v1/responses", { method: "POST", headers, body }));
    assert.equal(result.status, 429);
  }
  assert.equal(first.bodyUsed, false);
  controller.abort();
  assert.equal((await canceled).status, 499);
  const last = handleResponses(make("last"));
  const small = await handleResponses(make("small", {}));
  assert.equal(small.status, 200);
  await small.text();
  assert.equal(first.bodyUsed, false);
  unblock();
  assert.equal((await held).status, 400);
  const results = await Promise.all([queued, last]);
  for (const result of results) assert.match(await result.text(), /response.completed/);
  assert.deepEqual(calls.slice(-3).map(call => call.payload.input[0].content[0].text), ["small", "first", "last"]);
});

test("Claude model aliases route and normalize across JSON, SSE and token counting", async () => {
  mode = "normal";
  const { channel, key } = setup("claude", "claude-opus-5-5");
  const handlers = [
    [handleChatCompletions, "/v1/chat/completions"],
    [handleResponses, "/v1/responses"],
    [handleClaudeMessages, "/v1/messages"],
    [handleClaudeCountTokens, "/v1/messages/count_tokens"],
  ];
  for (const model of ["anthropic/claude-opus-5-5", "anthropic/claude-opus-5.5", "claude-opus-5.5"]) {
    for (const [handler, url] of handlers) for (const stream of [false, true]) {
      const payload = url === "/v1/responses"
        ? { model, stream, input: "Hi" }
        : { model, stream, messages: [{ role: "user", content: "Hi" }] };
      const before = calls.length;
      const response = await handler(request(key, payload, url));
      assert.equal(response.status, 200, model + " " + url + " stream=" + stream);
      assert.ok(response.headers.get("content-type").startsWith(
        stream && !url.endsWith("count_tokens") ? "text/event-stream" : "application/json",
      ));
      const body = await response.text();
      assert.ok(body.includes(url.endsWith("count_tokens") ? '"input_tokens":12' : "你好"));
      assert.equal(calls.length, before + 1);
      assert.ok(calls.at(-1).path.startsWith("/v1/messages"));
      assert.equal(calls.at(-1).payload.model, "claude-opus-5-5");
      assert.equal(log(channel).status_code, 200);
    }
  }
  const response = await handleResponses(request(key, {
    model: "anthropic/claude-opus-5.5(1m)(high)", input: "Hi",
  }, "/v1/responses"));
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(calls.at(-1).payload.model, "claude-opus-5-5");
  assert.equal(calls.at(-1).payload.output_config.effort, "high");
  assert.ok(calls.at(-1).headers["anthropic-beta"].includes("context-1m-2025-08-07"));
  const aliasKey = createApiKey({ channelAllowlist: [channel.id], modelAllowlist: ["anthropic/claude-opus-5.5"] });
  const aliasResponse = await handleChatCompletions(request(aliasKey, {
    model: "anthropic/claude-opus-5.5", messages: [{ role: "user", content: "Hi" }],
  }));
  assert.equal(aliasResponse.status, 200);
  await aliasResponse.text();
  assert.equal(calls.at(-1).payload.model, "claude-opus-5-5");
});

test("Claude model aliases still enforce model and channel authorization", async () => {
  mode = "normal";
  const { key } = setup("claude", "claude-opus-5-5");
  const before = calls.length;
  for (const model of ["anthropic/claude-sonnet-4.6", "other/claude-opus-5-5", "anthropic/not-a-claude"]) {
    const response = await handleChatCompletions(request(key, {
      model, messages: [{ role: "user", content: "Hi" }],
    }));
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, "model_not_allowed");
  }
  const restricted = createApiKey({ channelAllowlist: ["nonexistent-channel"], modelAllowlist: ["claude-opus-5-5"] });
  const response = await handleChatCompletions(request(restricted, {
    model: "anthropic/claude-opus-5.5", messages: [{ role: "user", content: "Hi" }],
  }));
  assert.equal(response.status, 503);
  assert.equal(calls.length, before);
});

test("Codex accepts openai/ model prefixes without bypassing model authorization", async () => {
  mode = "normal";
  const { channel, key } = setup("codex", "gpt-6.2-sol");
  for (const [model, effort] of [["openai/gpt-6.2-sol", undefined], ["OpenAI/gpt-6.2-sol(high)", "high"]]) {
    for (const [handler, url] of [[handleChatCompletions, "/v1/chat/completions"], [handleResponses, "/v1/responses"]]) {
      const payload = url === "/v1/responses" ? { model, input: "Hi" } : { model, messages: [{ role: "user", content: "Hi" }] };
      const response = await handler(request(key, payload, url));
      assert.equal(response.status, 200, model + " " + url);
      await response.text();
      const call = calls.at(-1);
      assert.equal(call.path, "/backend-api/codex/responses");
      assert.equal(call.payload.model, "gpt-6.2-sol");
      assert.ok(call.headers["x-codex-routing-hint"].startsWith("model=gpt-6.2-sol"));
      if (effort) assert.equal(call.payload.reasoning?.effort, effort);
      assert.equal(log(channel).status_code, 200);
    }
  }
  const before = calls.length;
  for (const model of ["openai/gpt-6.1-sol", "other/gpt-6.2-sol"]) {
    const response = await handleChatCompletions(request(key, { model, messages: [{ role: "user", content: "Hi" }] }));
    assert.equal(response.status, 403, model);
    assert.equal((await response.json()).error.code, "model_not_allowed");
  }
  assert.equal(calls.length, before);
});

test("Chat cache key follows the first user input, not the latest turn or the whole API key", async () => {
  mode = "normal";
  const { key, model } = setup("codex", "gpt-6.3-astra");
  const send = async (first, extra = [], headers = {}) => {
    const messages = [{ role: "user", content: first }, ...extra];
    const response = await handleChatCompletions(request(key, { model, messages }, "/v1/chat/completions", headers));
    assert.equal(response.status, 200);
    const call = calls.at(-1);
    assert.equal(call.payload.tools, undefined);
    assert.equal(call.headers["session-id"], call.payload.prompt_cache_key);
    return call.payload.prompt_cache_key;
  };
  const first = await send("one");
  assert.ok(first);
  assert.equal(await send("one", [{ role: "assistant", content: "ok" }, { role: "user", content: "two" }]), first);
  assert.notEqual(await send("two"), first);
  assert.equal(await send("one", [], { "session-id": "explicit" }), "explicit");
});

test("Responses preserves UTF-8 across chunked and Zstd decode boundaries", async () => {
  mode = "normal";
  const { key, model } = setup("codex");
  const prefix = `{"model":"${model}","input":"`;
  const text = "x".repeat(256 * 1024 - prefix.length - 1) + "🎨中文";
  const bytes = Buffer.from(`${prefix}${text}"}`);
  for (const compressed of [false, true]) {
    const headers = new Headers({ authorization: "Bearer " + key.key });
    if (compressed) headers.set("content-encoding", "zstd");
    const body = compressed ? zstdCompressSync(bytes) : new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 256 * 1024));
        controller.enqueue(bytes.subarray(256 * 1024));
        controller.close();
      },
    });
    const result = await handleResponses(new Request("http://relay.invalid/v1/responses", {
      method: "POST", headers, body, duplex: "half",
    }));
    assert.equal(result.status, 200);
    assert.equal(calls.at(-1).payload.input[0].content[0].text, text);
  }
});

test("Responses accepts CLI zstd, preserves Lite headers and scopes CPA instructions to one key", async () => {
  mode = "normal";
  const { channel, key, model } = setup("codex");
  const other = createApiKey({ channelAllowlist: [channel.id], modelAllowlist: [model] });
  const send = (caller, action, instructions) => handleResponses(new Request("http://relay.invalid/v1/responses", {
    method: "POST", headers: { authorization: "Bearer " + caller.key, "content-encoding": "zstd", originator: "codex_exec",
      "session-id": "sess", "x-codex-exclude": "a,b", "x-codex-exclude-stream-fields": "output", "x-openai-internal-codex-responses-lite": "true" },
    body: zstdCompressSync(JSON.stringify({ model, input: "Hi", instructions, client_metadata: { cpa_session_instructions: action } })),
  }));
  assert.equal((await send(key, "start", "baseline")).status, 200);
  assert.equal((await send(key, "reuse", "delta")).status, 200);
  const { payload, headers } = calls.at(-1);
  assert.equal(headers.originator, "codex_exec");
  assert.equal(headers["x-codex-exclude"], "a,b");
  assert.equal(headers["x-codex-exclude-stream-fields"], "output");
  assert.equal(payload.client_metadata, undefined);
  assert.equal(payload.instructions, "delta");
  assert.equal(payload.input[0].content[0].text, "baseline");
  assert.equal(payload.input.length, 2);
  assert.equal((await send(other, "reuse")).status, 409);
});

for (const stream of [true, false]) test(`Messages recovers missing encrypted reasoning only on matching history, stream=${stream}`, async () => {
  const { key, model, channel } = setup("codex");
  const other = createApiKey({ channelAllowlist: [channel.id], modelAllowlist: [model] });
  const send = async (messages, caller = key) => {
    const response = await handleClaudeMessages(request(caller, { model, messages, stream, prompt_cache_key: "explicit", max_tokens: 100 }, "/v1/messages"));
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(calls.at(-1).payload.prompt_cache_key, "explicit");
    return calls.at(-1).payload.input.filter(i => i.type === "reasoning");
  };
  const user = { role: "user", content: "Hi" }, reply = { role: "assistant", content: "你好" };
  mode = "replay";
  await send([user]);
  mode = "normal";
  assert.deepEqual(await send([user, { ...reply, content: "different" }, user]), []);
  assert.deepEqual(await send([{ ...user, content: "unrelated" }, reply, user]), []);
  assert.deepEqual(await send([user, reply, user], other), []);
  const signed = { role: "assistant", content: [{ type: "thinking", signature: "gAAAA-original" }, { type: "text", text: reply.content }] };
  assert.deepEqual((await send([user, signed, user])).map(i => i.encrypted_content), ["gAAAA-original"]);
  assert.deepEqual((await send([user, reply, user])).map(i => i.encrypted_content), ["gAAAA-synthetic"]);
});

test("Codex WebSocket reuses the same upstream and rejects stale response parents", { timeout: 10000 }, async t => {
  const { startCodexUpgradeServer } = await import("../src/server/http/codexUpgrade.ts");
  const { key, model } = setup("codex");
  const gateway = await startCodexUpgradeServer(0);
  const mock = new WebSocketServer({ server: upstream });
  const turns = [];
  let connections = 0;
  mock.on("connection", ws => {
    connections++;
    ws.on("message", frame => {
      turns.push(JSON.parse(frame.toString()));
      ws.send(JSON.stringify({ type: "response.done", response: { id: `r${turns.length}`, output: [] } }));
    });
  });
  const client = new WebSocket(`ws://127.0.0.1:${gateway.address().port}/v1/responses`, { headers: { authorization: `Bearer ${key.key}`, "session-id": "ws-test" } });
  t.after(() => { client.terminate(); mock.close(); gateway.close(); });
  await once(client, "open");
  async function send(turn) {
    client.send(JSON.stringify(turn));
    return JSON.parse((await once(client, "message"))[0].toString());
  }
  assert.equal((await send({ type: "response.create", model, generate: false, input: [], instructions: "baseline",
    client_metadata: { cpa_session_instructions: "start" } })).response.id, "r1");
  assert.equal((await send({ type: "response.create", model, previous_response_id: "r1", input: ["next"] })).response.id, "r2");
  assert.equal((await send({ type: "response.append", previous_response_id: "r1", input: [] })).status, 409);
  assert.equal((await send({ type: "response.append", input: ["another"] })).response.id, "r3");
  patchApiKey(key.id, { enabled: false });
  assert.equal((await send({ type: "response.append", input: [] })).status, 403);
  assert.equal(connections, 1);
  assert.equal(turns.length, 3);
  assert.equal(turns[0].input[0].content[0].text, "baseline");
  assert.deepEqual(turns[1].input, ["next"]);
  assert.equal(turns[1].previous_response_id, "r1");
  assert.equal(turns[2].previous_response_id, "r2");
});

for (const protocol of ["chat", "responses"]) for (const stream of [false, true]) {
  test("OAI " + protocol + ", stream=" + stream + ": real HTTP request and parameter fidelity", async () => {
    mode = "normal";
    const { channel, key, model } = setup("codex");
    const payload = { model, stream, service_tier: "ultrafast", prompt_cache_key: "caller-cache", parallel_tool_calls: false };
    payload.tools = [{ type: "web_search" }];
    if (protocol === "chat") payload.messages = [{ role: "user", content: "Hi" }];
    else payload.input = "Hi";
    const response = await (protocol === "chat" ? handleChatCompletions : handleResponses)(request(key, payload, "/v1/" + protocol, { "thread-id": "caller-thread" }));
    assert.equal(response.status, 200);
    assertQuota(response, "codex");
    assert.ok((await response.text()).includes("你好"));
    const call = calls.at(-1);
    assert.equal(call.path, "/backend-api/codex/responses");
    assert.equal(call.headers.upgrade, undefined);
    assert.equal(call.headers.accept, "text/event-stream");
    assert.equal(call.headers["x-codex-routing-hint"], "model=" + model + ";tier=ultrafast");
    assert.equal(call.headers["thread-id"], "caller-thread");
    assert.equal(call.payload.parallel_tool_calls, false);
    assert.equal(call.payload.prompt_cache_key, "caller-cache");
    assert.equal(call.payload.service_tier, "ultrafast");
    assert.equal(log(channel).status_code, 200);
  });
}
for (const protocol of ["chat", "responses"]) for (const stream of [false, true]) {
  test("Claude via " + protocol + ", stream=" + stream + ": system, headers and persistent identity", async () => {
    mode = "normal";
    const { id, channel, key, model } = setup("claude");
    const payload = { model, stream, reasoning_effort: "high" };
    if (protocol === "chat") payload.messages = [{ role: "system", content: system }, { role: "user", content: "Hi" }];
    else { payload.instructions = system; payload.input = "Hi"; }
    const run = () => (protocol === "chat" ? handleChatCompletions : handleResponses)(request(key, payload));
    const first = await run();
    assert.equal(first.status, 200);
    assertQuota(first, "claude");
    assert.ok((await first.text()).includes("你好"));
    const call = calls.at(-1);
    assert.equal(call.path, "/v1/messages?beta=true");
    assert.ok(JSON.stringify(call.payload).includes(system));
    const identity = JSON.parse(call.payload.metadata.user_id);
    assert.equal(identity.account_uuid, accountId);
    assert.equal(identity.session_id, call.headers["x-claude-code-session-id"]);
    assert.equal(identity.device_id, getClaudeCredentialWithTokens(id).metadata.device_ids[0]);
    assert.equal(call.headers["user-agent"], "claude-cli/2.1.354 (external, cli)");
    assert.equal(call.headers["x-stainless-package-version"], "0.128.0");
    assert.ok(call.headers["anthropic-beta"].includes("extended-cache-ttl-2025-04-11"));
    assert.ok(!call.headers["anthropic-beta"].includes("fast-mode-2026-02-01"));
    const second = await run(); await second.text();
    assert.equal(calls.at(-1).payload.metadata.user_id, call.payload.metadata.user_id);
    assert.equal(log(channel).status_code, 200);
  });
}
for (const stream of [false, true]) {
  test("Native Claude Messages, stream=" + stream + ": native protocol and usage logging", async () => {
    mode = "normal";
    const { channel, key, model } = setup("claude");
    const response = await handleClaudeMessages(request(key, {
      model, stream, max_tokens: 100, system, messages: [{ role: "user", content: "Hi" }],
    }, "/v1/messages"));
    assert.equal(response.status, 200);
    assertQuota(response, "claude");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.equal(response.headers.get("anthropic-organization-id"), null);
    const body = await response.text();
    if (stream) {
      assert.ok(body.includes("event: message_stop"));
      assert.ok(!body.includes("chat.completion"));
    } else {
      const result = JSON.parse(body);
      assert.equal(result.type, "message");
      assert.equal(result.content[0].text, "你好");
    }
    assert.equal(log(channel).prompt_tokens, 10);
    assert.equal(log(channel).completion_tokens, 5);
    // Large image sessions are slow in the upload, in Relay's payload work or upstream; each needs its own stage.
    const detail = getLogDb().prepare("SELECT stage_timings_json FROM request_log_details WHERE request_log_id=?").get(log(channel).id);
    const stages = JSON.parse(detail.stage_timings_json).map(stage => stage.name);
    for (const name of ["read_request_body", "prepare_payload", "upstream_fetch"]) {
      assert.equal(stages.filter(stage => stage === name).length, 1, "missing or repeated stage: " + name);
    }
    assert.ok(stages.indexOf("read_request_body") < stages.indexOf("prepare_payload"));
    assert.ok(stages.indexOf("prepare_payload") < stages.indexOf("upstream_fetch"));
  });
}
test("Native Claude token counting keeps caller instructions in the counted payload", async () => {
  mode = "normal";
  const { key, model } = setup("claude");
  const response = await handleClaudeCountTokens(request(key, {
    model, system, messages: [{ role: "user", content: "Hi" },
      { role: "assistant", content: [{ type: "text", text: "" }] },
      { role: "user", content: "Continue" }],
  }, "/v1/messages/count_tokens"));
  assert.equal(response.status, 200);
  assertQuota(response, "claude");
  assert.deepEqual(await response.json(), { input_tokens: 12 });
  const call = calls.at(-1);
  assert.equal(call.path, "/v1/messages/count_tokens?beta=true");
  assert.ok(JSON.stringify(call.payload).includes(system));
  assert.deepEqual(call.payload.messages.find((message) => message.role === "assistant").content,
    [{ type: "text", text: "" }], "custom upstreams retain their own content validation policy");
  assert.equal(call.payload.stream, undefined);
  assert.equal(call.payload.max_tokens, undefined);
});
test("Native Claude truncated SSE is an error in output and logs", async () => {
  mode = "truncated";
  const { channel, key, model } = setup("claude");
  const response = await handleClaudeMessages(request(key, { model, stream: true, messages: [{ role: "user", content: "Hi" }] }));
  assert.ok((await response.text()).includes("ended before message_stop"));
  assert.equal(log(channel).status_code, 502);
  assert.equal(log(channel).error_code, "stream_error");
});
test("Codex Responses socket failure preserves partial output, emits an error and logs the cause once", async () => {
  mode = "codex-socket-error";
  const { channel, key, model } = setup("codex");
  const response = await handleResponses(request(key, { model, input: "Hi", stream: true }, "/v1/responses"));
  assert.equal(response.status, 200); // Headers were already sent before the upstream failed.
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = decoder.decode((await reader.read()).value, { stream: true });
  breakCodexStream();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  reader.releaseLock();
  assert.ok(text.includes("你好"));
  assert.match(text, /event: error\ndata: .*upstream_stream_incomplete/);
  assert.doesNotMatch(text, /response\.completed|\[DONE\]|UND_ERR_SOCKET/);
  // Clients such as Codex discard an event without a top-level type, and read the
  // code and message of an "error" event from its own fields.
  const errorEvent = JSON.parse(text.match(/event: error\ndata: (.*)/)[1]);
  assert.equal(errorEvent.type, "error");
  assert.equal(errorEvent.code, "upstream_stream_incomplete");
  assert.equal(errorEvent.message, "Upstream stream error");
  assert.equal(errorEvent.error.code, "upstream_stream_incomplete");
  const row = log(channel);
  assert.equal(row.status_code, 502);
  assert.equal(row.error_code, "stream_error");
  assert.match(row.error_message, /terminated/);
  assert.equal(getLogDb().prepare("SELECT count(*) n FROM request_logs WHERE channel_id=?").get(channel.id).n, 1);
  const detail = getLogDb().prepare("SELECT error_cause_json FROM request_log_details WHERE request_log_id=?").get(row.id);
  assert.match(detail.error_cause_json, /UND_ERR_SOCKET/);
});

test("Codex Responses streams frames that arrive split across upstream reads", { timeout: 5000 }, async () => {
  mode = "codex-split-frames";
  const { channel, key, model } = setup("codex");
  const response = await handleResponses(request(key, { model, input: "Hi", stream: true }, "/v1/responses"));
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /"type":"response\.created"/);
  assert.ok(text.includes("你好"));
  assert.match(text, /"type":"response\.completed"/);
  assert.equal(log(channel).status_code, 200);
});

test("Codex Responses keeps a response.completed that a network read cut mid-line", { timeout: 5000 }, async () => {
  mode = "codex-split-mid-line";
  const { channel, key, model } = setup("codex");
  const response = await handleResponses(request(key, { model, input: "Hi", stream: true }, "/v1/responses"));
  const text = await response.text();
  assert.doesNotMatch(text, /event: error/);
  const completed = text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)))
    .find((event) => event.type === "response.completed");
  assert.equal(completed?.response.usage.total_tokens, 15);
  for (const line of text.split("\n")) assert.ok(line === "" || /^(event|data): /.test(line), "stray line: " + line);
  assert.equal(log(channel).status_code, 200);
});

test("Codex Responses still reports an EOF without completion as a failure", async () => {
  mode = "codex-truncated";
  const { channel, key, model } = setup("codex");
  const response = await handleResponses(request(key, { model, input: "Hi", stream: true }, "/v1/responses"));
  const text = await response.text();
  assert.match(text, /Upstream stream ended before completion/);
  assert.doesNotMatch(text, /response\.completed/);
  assert.equal(JSON.parse(text.match(/event: error\ndata: (.*)/)[1]).type, "error");
  assert.equal(log(channel).error_code, "stream_error");
});

test("canceling Codex Responses closes upstream without recording an upstream failure", { timeout: 5000 }, async () => {
  mode = "codex-socket-error";
  const { channel, key, model, id } = setup("codex");
  const leases = getMainDb().prepare("SELECT count(*) AS n FROM credential_leases WHERE credential_id = ?");
  const response = await handleResponses(request(key, { model, input: "Hi", stream: true }, "/v1/responses"));
  const reader = response.body.getReader();
  await reader.read();
  assert.equal(leases.get(id).n, 1);
  await reader.cancel("client disconnected");
  reader.releaseLock();
  await codexStreamClosed;
  assert.equal(leases.get(id).n, 0);
  assert.equal(log(channel), undefined);
});

test("Native Claude upstream errors retain the Claude error format", async () => {
  mode = "reject";
  const { channel, key, model } = setup("claude");
  const response = await handleClaudeMessages(request(key, { model, messages: [{ role: "user", content: "Hi" }] }));
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.type, "invalid_request_error");
  assert.equal(log(channel).error_code, "upstream_error");
});

test("OAI Responses defaults to a JSON response when stream is omitted", async () => {
  mode = "normal";
  const { key, model } = setup("codex");
  const response = await handleResponses(request(key, { model, input: "Hi" }, "/v1/responses"));
  assert.equal(response.status, 200);
  assert.ok(response.headers.get("content-type").startsWith("application/json"));
  assert.ok(JSON.stringify(await response.json()).includes("你好"));
});
test("Native Claude Code HTTP request preserves native body and rebinds selected OAuth identity", async () => {
  mode = "normal";
  const { key, model } = setup("claude");
  const sessionId = "20000000-0000-4000-8000-000000000002";
  const payload = { model, stream: false, max_tokens: 100,
    system: [{ type: "text", text: system, cache_control: { type: "ephemeral", ttl: "5m" } }],
    messages: [{ role: "user", content: "Hi" }], temperature: 0.7,
    metadata: { user_id: JSON.stringify({ device_id: "cd".repeat(32), account_uuid: accountId, session_id: sessionId }) } };
  const response = await handleClaudeMessages(new Request("http://relay.invalid/v1/messages", {
    method: "POST", body: JSON.stringify(payload),
    headers: { "content-type": "application/json", "x-api-key": key.key,
      "user-agent": "claude-cli/2.1.332 (external, cli)", "x-app": "cli",
      "anthropic-beta": "claude-code-20250219", "x-claude-code-session-id": sessionId,
      "x-stainless-package-version": "0.128.0" },
  }));
  assert.equal(response.status, 200);
  await response.text();
  const call = calls.at(-1);
  assert.deepEqual(call.payload.system, payload.system);
  assert.deepEqual(call.payload.messages, payload.messages);
  assert.equal(call.payload.temperature, 0.7);
  assert.equal(call.headers.authorization, "Bearer sk-ant-oat01-synthetic");
  assert.equal(call.headers["x-api-key"], undefined);
  assert.equal(call.headers["x-claude-code-session-id"], sessionId);
  assert.equal(JSON.parse(call.payload.metadata.user_id).session_id, sessionId);
  assert.notEqual(JSON.parse(call.payload.metadata.user_id).device_id, "cd".repeat(32));
});
test("Native and converted Claude OAuth requests leave with Relay's Claude Code profile, not the caller's", async () => {
  mode = "normal";
  const { key, model } = setup("claude");
  const sessionId = "20000000-0000-4000-8000-000000000004";
  const firstUser = "Inspect the repository layout";
  const native = { model, stream: false, max_tokens: 100, messages: [{ role: "user", content: firstUser }],
    system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.332.0ce; cc_entrypoint=sdk-cli; cch=00000; cc_workload=cron;" },
      { type: "text", text: system }],
    tools: [{ type: "advisor_20260301", name: "advisor" }],
    metadata: { user_id: JSON.stringify({ device_id: "cd".repeat(32), account_uuid: accountId, session_id: sessionId }) } };
  const callerHeaders = { "content-type": "application/json", "x-api-key": key.key,
    "user-agent": "claude-cli/2.1.332 (external, sdk-cli)", "x-app": "cli", "anthropic-version": "2099-01-01",
    "anthropic-beta": "claude-code-20250219,redact-thinking-2026-02-12,afk-mode-2026-01-31,unknown-future-2099-01-01,fast-mode-2026-02-01",
    "x-claude-code-session-id": sessionId, "x-client-request-id": "caller-request-id",
    "x-stainless-package-version": "9.9.9", "x-stainless-os": "Windows", "x-stainless-runtime-version": "v99.0.0",
    "x-stainless-timeout": "42", "x-stainless-async": "async", "x-claude-code-agent-id": "caller-agent",
    "x-claude-remote-session-id": "caller-remote", "x-client-app": "caller-app" };
  const response = await handleClaudeMessages(new Request("http://relay.invalid/v1/messages", {
    method: "POST", body: JSON.stringify(native), headers: callerHeaders }));
  assert.equal(response.status, 200);
  await response.text();
  const nativeCall = calls.at(-1);
  const converted = await handleChatCompletions(request(key, { model, stream: false,
    messages: [{ role: "system", content: system }, { role: "user", content: firstUser }] }));
  assert.equal(converted.status, 200);
  await converted.text();
  const convertedCall = calls.at(-1);

  for (const call of [nativeCall, convertedCall]) {
    assert.equal(call.headers["user-agent"], "claude-cli/2.1.354 (external, cli)");
    assert.equal(call.headers["anthropic-version"], "2023-06-01");
    assert.equal(call.headers["x-stainless-package-version"], "0.128.0");
    assert.equal(call.headers["x-stainless-os"], "MacOS");
    assert.equal(call.headers["x-stainless-runtime-version"], "v26.12.1");
    assert.equal(call.headers["x-stainless-timeout"], "600");
    for (const name of ["x-stainless-async", "x-claude-code-agent-id", "x-claude-remote-session-id", "x-client-app"]) {
      assert.equal(call.headers[name], undefined, name);
    }
    assert.notEqual(call.headers["x-client-request-id"], "caller-request-id");
    const betas = call.headers["anthropic-beta"].split(",");
    assert.deepEqual(betas.slice(0, 2), ["claude-code-20250219", "oauth-2025-04-20"]);
    assert.ok(!betas.includes("unknown-future-2099-01-01"), "Unknown caller betas are not copied");
    const billing = call.payload.system[0].text;
    assert.match(billing, /^x-anthropic-billing-header: cc_version=2\.1\.354\.[0-9a-f]{3}; cc_entrypoint=cli; cch=[0-9a-f]{5};/);
    assert.equal(JSON.parse(call.payload.metadata.user_id).account_uuid, accountId);
  }
  assert.ok(nativeCall.headers["anthropic-beta"].split(",").includes("advisor-tool-2026-03-01"), "Body features keep their beta");
  assert.ok(nativeCall.headers["anthropic-beta"].split(",").includes("fast-mode-2026-02-01"), "A requested option stays an opt-in");
  // Without per-request features the two paths emit the same profile list; the 1h cache
  // beta follows each body's own cache markers.
  const withoutFeatures = (call) => call.headers["anthropic-beta"].split(",").filter((beta) => ![
    "advisor-tool-2026-03-01", "fast-mode-2026-02-01", "afk-mode-2026-01-31", "extended-cache-ttl-2025-04-11"].includes(beta));
  assert.deepEqual(withoutFeatures(nativeCall), withoutFeatures(convertedCall));
  // The build hash depends only on the first user text and the version, so both paths state the same cc_version.
  const version = (call) => /cc_version=([^;]+);/.exec(call.payload.system[0].text)[1];
  assert.equal(version(nativeCall), version(convertedCall));
  assert.ok(nativeCall.payload.system[0].text.endsWith(" cc_workload=cron;"), "Other billing fields are kept");
  assert.equal(nativeCall.headers["x-claude-code-session-id"], sessionId, "The session ID keys stickiness and cache affinity");
  assert.deepEqual(nativeCall.payload.system.slice(1), native.system.slice(1));
  assert.deepEqual(nativeCall.payload.messages, native.messages);
  assert.deepEqual(nativeCall.payload.tools, native.tools);
});

for (const provider of ["codex", "claude"]) for (const protocol of ["chat", "responses"]) for (const stream of [false, true]) {
  test(provider + " " + protocol + " stream=" + stream + ": quota survives upstream 429 without another probe", async () => {
    mode = "rate-limited";
    const { key, model } = setup(provider);
    const payload = { model, stream };
    if (protocol === "chat") payload.messages = [{ role: "user", content: "Hi" }];
    else payload.input = "Hi";
    const before = calls.length;
    const response = await (protocol === "chat" ? handleChatCompletions : handleResponses)(request(key, payload));
    assert.equal(response.status, 429);
    assertQuota(response, provider);
    await response.text();
    assert.equal(calls.length, before + 1);
  });
}
for (const stream of [false, true]) test("Claude Code over Codex, stream=" + stream + ": Messages become Codex Responses", async () => {
  mode = "normal";
  const { channel, key, model } = setup("codex");
  const longTool = "mcp__" + "server_".repeat(10) + "lookup";
  const longId = "toolu_" + "x".repeat(80);
  const claudeSignature = "EqQBCkYIBxgCKkA" + "a".repeat(40);
  const codexSignature = "gAAAAABsynthetic-codex-reasoning";
  const sessionId = "30000000-0000-4000-8000-000000000003";
  const payload = {
    model, stream, max_tokens: 2048,
    system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2" }, { type: "text", text: system }],
    thinking: { type: "enabled", budget_tokens: 2000 },
    tools: [{ name: longTool, description: "Look up", input_schema: { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" } },
      { type: "web_search_20250305", name: "web_search" }],
    tool_choice: { type: "tool", name: longTool },
    messages: [
      { role: "user", content: "Hi" },
      { role: "assistant", content: [
        { type: "thinking", thinking: "from claude", signature: claudeSignature },
        { type: "thinking", thinking: "from codex", signature: codexSignature },
        { type: "tool_use", id: longId, name: longTool, input: { q: "a" } },
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: longId, content: "found" }] },
    ],
  };
  const response = await handleClaudeMessages(request(key, payload, "/v1/messages",
    { "x-api-key": key.key, "x-claude-code-session-id": sessionId }));
  assert.equal(response.status, 200);
  assertQuota(response, "codex");
  const body = await response.text();
  if (stream) {
    const events = body.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    assert.equal(events[0].type, "message_start");
    assert.ok(events.filter(event => event.delta?.type === "text_delta").map(event => event.delta.text).join(""));
    assert.equal(events.at(-2).usage.input_tokens, 10);
    assert.equal(events.at(-1).type, "message_stop");
  } else {
    const message = JSON.parse(body);
    assert.equal(message.type, "message");
    assert.equal(message.content[0].type, "text");
    assert.equal(message.usage.input_tokens, 10);
  }
  const call = calls.at(-1);
  assert.equal(call.path, "/backend-api/codex/responses");
  const upstreamPayload = call.payload;
  // Claude Code's attribution block is dropped; the real system prompt becomes a developer message.
  assert.deepEqual(upstreamPayload.input[0], { type: "message", role: "developer", content: [{ type: "input_text", text: system }] });
  // Only the Codex-issued reasoning signature is replayed.
  const reasoning = upstreamPayload.input.filter(item => item.type === "reasoning");
  assert.deepEqual(reasoning.map(item => item.encrypted_content), [codexSignature]);
  const toolCall = upstreamPayload.input.find(item => item.type === "function_call");
  const toolOutput = upstreamPayload.input.find(item => item.type === "function_call_output");
  assert.ok(toolCall.name.length <= 64 && toolCall.call_id.length <= 64);
  assert.equal(toolOutput.call_id, toolCall.call_id);
  assert.equal(upstreamPayload.tools[0].name, toolCall.name);
  assert.deepEqual(upstreamPayload.tools[0].parameters, { type: "object", properties: {} });
  assert.equal(upstreamPayload.tools[1].type, "web_search");
  assert.deepEqual(upstreamPayload.tool_choice, { type: "function", name: toolCall.name });
  assert.equal(upstreamPayload.reasoning.effort, "medium");
  assert.equal(upstreamPayload.max_output_tokens, undefined);
  // One Claude Code session keeps one Codex prompt cache, independent of the Relay key.
  const otherKey = createApiKey({ channelAllowlist: [channel.id], modelAllowlist: [model] });
  await (await handleClaudeMessages(request(otherKey, { model, messages: [{ role: "user", content: "Again" }] }, "/v1/messages",
    { "x-claude-code-session-id": sessionId }))).text();
  assert.equal(calls.at(-1).payload.prompt_cache_key, upstreamPayload.prompt_cache_key);
  assert.equal(log(channel).request_type, "claude.messages.codex");
});

for (const stream of [false, true]) test("Claude Code over Codex, stream=" + stream + ": shortened tool names map back", async () => {
  mode = "codex-tool";
  const { key, model } = setup("codex");
  const longTool = "mcp__" + "server_".repeat(10) + "lookup";
  const response = await handleClaudeMessages(request(key, {
    model, stream, tools: [{ name: longTool, input_schema: { type: "object" } }],
    messages: [{ role: "user", content: "Look it up" }],
  }, "/v1/messages"));
  assert.equal(response.status, 200);
  assert.notEqual(calls.at(-1).payload.tools[0].name, longTool);
  const body = await response.text();
  if (stream) {
    const events = body.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
    const start = events.find(event => event.content_block?.type === "tool_use");
    assert.equal(start.content_block.name, longTool);
    assert.equal(events.find(event => event.delta?.type === "input_json_delta").delta.partial_json, "{\"q\":\"b\"}");
    assert.equal(events.at(-2).delta.stop_reason, "tool_use");
  } else {
    const message = JSON.parse(body);
    assert.deepEqual(message.content, [{ type: "tool_use", id: "call_1", name: longTool, input: { q: "b" } }]);
    assert.equal(message.stop_reason, "tool_use");
  }
});

test("Claude Code over Codex: count_tokens is computed locally from the converted request", async () => {
  mode = "normal";
  const { key, model } = setup("codex");
  const longTool = "mcp__" + "server_".repeat(10) + "lookup";
  const before = calls.length;
  // Count tokens locally without calling Codex.
  const counted = await handleClaudeCountTokens(request(key, {
    model, system, tools: [{ name: longTool, input_schema: { type: "object", properties: { q: { type: "string" } } } }],
    messages: [{ role: "user", content: "Hello there" }],
  }, "/v1/messages/count_tokens"));
  assert.equal(counted.status, 200);
  const { input_tokens: tokens } = await counted.json();
  assert.equal(calls.length, before);
  assert.ok(tokens > 10 && tokens < 80, String(tokens));
  const shorter = await handleClaudeCountTokens(request(key, { model, messages: [{ role: "user", content: "Hello there" }] },
    "/v1/messages/count_tokens"));
  assert.ok((await shorter.json()).input_tokens < tokens);
});

test("Errors raised after routing still log the selected channel account", async () => {
  mode = "normal";
  const id = "synthetic-expired-" + randomUUID();
  upsertCodexCredential({ id, email: "expired@example.invalid", accountId, planType: "plus",
    tokens: { access_token: "synthetic-codex", expired: "2000-01-01T00:00:00Z" } });
  const channel = createChannel({ provider: "codex", credentialId: id, baseUrl: baseUrl + "/backend-api/codex", modelAllowlist: ["gpt-6.1-sol"] });
  const key = createApiKey({ channelAllowlist: [channel.id], modelAllowlist: ["gpt-6.1-sol"] });
  const before = calls.length;
  for (const [handler, url, payload] of [
    [handleChatCompletions, "/v1/chat/completions", { model: "gpt-6.1-sol", messages: [{ role: "user", content: "Hi" }] }],
    [handleClaudeMessages, "/v1/messages", { model: "gpt-6.1-sol", messages: [{ role: "user", content: "Hi" }] }],
  ]) {
    const response = await handler(request(key, payload, url));
    assert.equal(response.status, 503, url);
    await response.text();
    const row = log(channel);
    assert.equal(row.error_code, "codex_token_expired", url);
    assert.equal(row.credential_id, id, url);
    assert.equal(row.credential_email, "expired@example.invalid", url);
  }
  assert.equal(calls.length, before);
});

for (const stream of [false, true]) test("Native Claude stream=" + stream + ": quota survives upstream 429", async () => {
  mode = "rate-limited";
  const { key, model } = setup("claude");
  const response = await handleClaudeMessages(request(key, { model, stream, messages: [{ role: "user", content: "Hi" }] }));
  assert.equal(response.status, 429);
  assertQuota(response, "claude");
  assert.equal((await response.json()).error.type, "rate_limit_error");
});

// Warm both synthetic accounts so their measured health is identical. Changes
// in priority below would move requests without affinity, even after success.
async function claudePair() {
  mode = "normal";
  const fixture = setup("claude");
  const second = "synthetic-" + randomUUID();
  upsertClaudeCredential({ id: second, email: "second@example.invalid", accountId: randomUUID(),
    priority: 100, tokens: { access_token: "sk-ant-oat01-second", expired: "2099-01-01T00:00:00Z" } });
  patchChannel(fixture.channel.id, { credentialIds: [fixture.id, second], modelAllowlist: [] });
  patchApiKey(fixture.key.id, { modelAllowlist: [] });
  updateClaudeCredential(fixture.id, { enabled: false });
  const pair = { ...fixture, second, session: randomUUID() };
  await affinityRequest(pair, { session_id: randomUUID() });
  updateClaudeCredential(fixture.id, { enabled: true, priority: 200 });
  updateClaudeCredential(second, { enabled: false });
  await affinityRequest(pair, { session_id: randomUUID() });
  updateClaudeCredential(second, { enabled: true });
  return pair;
}
async function affinityRequest(pair, extra = {}, handler = handleClaudeMessages, headers = {}, status = 200) {
  const response = await handler(request(pair.key, {
    model: pair.model, session_id: pair.session,
    messages: [{ role: "user", content: "Affinity root" }], ...extra,
  }, "/v1/messages", headers));
  assert.equal(response.status, status);
  const body = await response.text();
  return { body, account: log(pair.channel)?.credential_id, call: calls.at(-1) };
}
function affinitySelection(pair, extra = {}, headers = {}, operation = "messages") {
  const payload = { model: pair.model, session_id: pair.session,
    messages: [{ role: "user", content: "Affinity root" }], ...extra };
  const req = request(pair.key, payload, "/v1/messages", headers);
  return selectChannelForRequest({ operation, model: payload.model, apiKey: authenticateRelayRequest(req),
    request: { payload, headers: req.headers } });
}

test("Claude affinity: explicit sessions survive protocol conversion, account priority and weight changes", async () => {
  const pair = await claudePair();
  const userId = JSON.stringify({ session_id: pair.session, device_id: "ab".repeat(32), account_uuid: accountId });
  const identity = { session_id: undefined, metadata: { user_id: userId } };
  assert.equal((await affinityRequest(pair, identity)).account, pair.id);
  updateClaudeCredential(pair.second, { priority: 999, weight: 999 });
  for (const handler of [handleClaudeMessages, handleChatCompletions, handleResponses]) {
    for (const stream of [false, true]) {
      const extra = { ...identity, stream, input: [{ role: "user", content: "Affinity root" }] };
      const result = await affinityRequest(pair, extra, handler);
      assert.equal(result.account, pair.id);
      assert.equal(JSON.parse(result.call.payload.metadata.user_id).session_id, pair.session);
      assert.equal(result.call.headers["x-claude-code-session-id"], pair.session);
    }
  }
  assert.equal((await affinityRequest(pair, { session_id: undefined, metadata: {
    user_id: "user_" + "ab".repeat(32) + "_account_" + accountId + "_session_" + pair.session,
  } })).account, pair.id);
  assert.equal((await affinityRequest(pair, { session_id: "lower-priority-session" }, handleClaudeMessages,
    { "x-claude-code-session-id": pair.session })).account, pair.id);
  assert.equal(affinitySelection(pair, { session_id: "new-session" }).credential.id, pair.second);
});

test("Claude affinity: hashed roots survive appended turns and canonical object order without merging distinct roots", async () => {
  const pair = await claudePair();
  const first = { session_id: undefined, system: "Stable system",
    tools: [{ name: "lookup", input_schema: { type: "object", properties: { q: { type: "string" } } } }] };
  const initial = await affinityRequest(pair, first);
  updateClaudeCredential(pair.second, { priority: 999 });
  const continued = await affinityRequest(pair, { ...first,
    tools: [{ input_schema: { properties: { q: { type: "string" } }, type: "object" }, name: "lookup" }],
    messages: [{ role: "user", content: "Affinity root" }, { role: "assistant", content: "Reply" },
      { role: "user", content: "Continue" }] });
  assert.equal(continued.account, pair.id);
  assert.equal(continued.call.payload.metadata.user_id, initial.call.payload.metadata.user_id);
  assert.equal(affinitySelection(pair, { ...first, system: "Different system" }).credential.id, pair.second);
  assert.equal(affinitySelection(pair, { ...first, messages: [{ role: "user", content: "Different root" }] }).credential.id, pair.second);
  assert.equal(affinitySelection(pair, { ...first, tools: [] }).credential.id, pair.second);
});

test("Claude affinity: Key, model and configured channel domain isolate otherwise identical sessions", async () => {
  const pair = await claudePair();
  await affinityRequest(pair);
  updateClaudeCredential(pair.second, { priority: 999 });
  const otherKey = createApiKey({ channelAllowlist: [pair.channel.id] });
  assert.equal(affinitySelection({ ...pair, key: otherKey }).credential.id, pair.second);
  assert.equal(affinitySelection(pair, { model: "claude-opus-4-7" }).credential.id, pair.second);
  assert.equal(affinitySelection(pair, { model: "anthropic/claude-sonnet-4.6(high)" }).credential.id, pair.id);
  patchChannel(pair.channel.id, { baseUrl: baseUrl + "/new-domain" });
  assert.equal(affinitySelection(pair).credential.id, pair.second);
});

test("Claude affinity: independent Node workers atomically reserve one account for concurrent first requests", async () => {
  const pair = await claudePair();
  updateClaudeCredential(pair.id, { priority: 100 });
  const payload = { model: pair.model, session_id: pair.session, messages: [{ role: "user", content: "Concurrent root" }] };
  const req = request(pair.key, payload);
  const gate = new SharedArrayBuffer(4);
  const workers = Array.from({ length: 8 }, (_, index) => new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const { registerHooks } = require("node:module");
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
      if (specifier.startsWith("@/")) return nextResolve(new URL(specifier.slice(2) + ".ts", workerData.root).href, context);
      return nextResolve(specifier, context);
    } });
    (async () => {
      const { selectChannelForRequest } = await import(new URL("src/server/services/channels.ts", workerData.root));
      const { getMainDb, getLogDb } = await import(new URL("src/server/db/sqlite.ts", workerData.root));
      getMainDb();
      parentPort.postMessage("ready");
      Atomics.wait(new Int32Array(workerData.gate), 0, 0);
      Math.random = () => workerData.index % 2 ? 0.99 : 0;
      const selected = selectChannelForRequest({ ...workerData.input,
        request: { payload: workerData.payload, headers: new Headers() } });
      parentPort.postMessage(selected.credential.id);
      getMainDb().close(); getLogDb().close();
    })().catch(error => { throw error; });
  `, { eval: true, workerData: { root: projectRoot.href, gate, index, payload,
    input: { operation: "messages", model: pair.model, apiKey: authenticateRelayRequest(req) } } }));
  const results = workers.map(worker => new Promise((resolve, reject) => {
    worker.on("message", value => { if (value !== "ready") resolve(value); });
    worker.once("error", reject);
  }));
  const exited = workers.map(worker => once(worker, "exit"));
  await Promise.all(workers.map(worker => once(worker, "message")));
  Atomics.store(new Int32Array(gate), 0, 1);
  Atomics.notify(new Int32Array(gate), 0);
  const accounts = await Promise.all(results);
  assert.equal(new Set(accounts).size, 1, accounts.join(", "));
  assert.ok([pair.id, pair.second].includes(accounts[0]));
  assert.equal(affinitySelection(pair, payload).credential.id, accounts[0]);
  await Promise.all(exited);
});

test("Claude affinity: bindings outlive the prompt cache and expire at the affinity window, not on token counting", async (t) => {
  const pair = await claudePair();
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  // A 5m marker no longer ends the binding: the window is the affinity floor,
  // so a short pause keeps the conversation on its warm account.
  const duration = 3600000;
  const cache = { prompt_cache_options: { mode: "explicit" },
    system: [{ type: "text", text: "Cache prefix", cache_control: { type: "ephemeral", ttl: "5m" } }] };
  await affinityRequest(pair, cache);
  updateClaudeCredential(pair.second, { priority: 999 });
  now = start + 300000;
  assert.equal((await affinityRequest(pair, cache)).account, pair.id, "a 5m cache must not move the session");
  now = start + duration - 1000;
  assert.equal((await affinityRequest(pair, cache)).account, pair.id);
  now = start + duration + 1000;
  assert.equal(affinitySelection(pair, cache).credential.id, pair.id);
  now = start + 2 * duration - 2000;
  await affinityRequest(pair, cache, handleClaudeCountTokens);
  now = start + 2 * duration - 1001;
  assert.equal(affinitySelection(pair, cache).credential.id, pair.id);
  now += 1;
  assert.equal(affinitySelection(pair, cache).credential.id, pair.second);
});

test("Claude affinity: a five-minute helper cannot shorten a one-hour binding", async (t) => {
  const pair = await claudePair();
  let now = Date.now();
  const start = now;
  t.mock.method(Date, "now", () => now);
  const cache = { prompt_cache_options: { mode: "explicit" },
    system: [{ type: "text", text: "Prefix", cache_control: { type: "ephemeral", ttl: "1h" } }] };
  await affinityRequest(pair, cache);
  updateClaudeCredential(pair.second, { priority: 999 });
  now += 60000;
  cache.system[0].cache_control.ttl = "5m";
  await affinityRequest(pair, cache);
  now = start + 3600000 - 1;
  assert.equal(affinitySelection(pair, cache).credential.id, pair.id);
  // The 5m helper slid the window forward from its own start, not backward.
  now = start + 60000 + 3600000 - 1;
  assert.equal(affinitySelection(pair, cache).credential.id, pair.id);
  now += 1;
  assert.equal(affinitySelection(pair, cache).credential.id, pair.second);
});

for (const failure of ["unavailable", "rate-limited", "truncated"]) test("Claude affinity: " + failure + " migrates only the next request and never replays SSE", async () => {
  const pair = await claudePair();
  await affinityRequest(pair);
  const before = calls.length;
  mode = failure;
  const failed = await affinityRequest(pair, { stream: failure === "truncated" }, handleClaudeMessages, {},
    failure === "unavailable" ? 503 : failure === "rate-limited" ? 429 : 200);
  assert.equal(failed.account, pair.id);
  if (failure === "truncated") assert.match(failed.body, /event: error/);
  assert.equal(calls.length, before + 1);
  mode = "normal";
  assert.equal((await affinityRequest(pair)).account, pair.second);
  updateClaudeCredential(pair.id, { cooldownUntil: null, priority: 999 });
  assert.equal((await affinityRequest(pair)).account, pair.second, "recovery must not bounce back");
});

test("Claude affinity: client validation and upstream 400 neither migrate nor extend the cache lifetime", async (t) => {
  const pair = await claudePair();
  const start = Date.now();
  let now = start;
  t.mock.method(Date, "now", () => now);
  const cache = { prompt_cache_options: { mode: "explicit" },
    system: [{ type: "text", text: "Prefix", cache_control: { type: "ephemeral", ttl: "5m" } }] };
  await affinityRequest(pair, cache);
  updateClaudeCredential(pair.second, { priority: 999 });
  now += 240000;
  const before = calls.length;
  await affinityRequest(pair, { ...cache, system: [{ type: "image", source: {} }] }, handleClaudeMessages, {}, 400);
  assert.equal(calls.length, before);
  mode = "reject";
  assert.equal((await affinityRequest(pair, cache, handleClaudeMessages, {}, 400)).account, pair.id);
  assert.equal(affinitySelection(pair, cache).credential.id, pair.id);
  now = start + 3600000;
  assert.equal(affinitySelection(pair, cache).credential.id, pair.second);
});

for (const outcome of ["success", "failure"]) test("Claude affinity: late old-generation " + outcome + " cannot overwrite a rebound session", async () => {
  const pair = await claudePair();
  await affinityRequest(pair);
  mode = "held-claude";
  const old = await handleClaudeMessages(request(pair.key, { model: pair.model, session_id: pair.session,
    stream: true, messages: [{ role: "user", content: "Affinity root" }] }));
  const oldBody = old.text();
  const release = releaseClaudeStream;
  mode = "rate-limited";
  await affinityRequest(pair, {}, handleClaudeMessages, {}, 429);
  mode = "normal";
  assert.equal((await affinityRequest(pair)).account, pair.second);
  release(outcome === "success");
  const body = await oldBody;
  if (outcome === "failure") assert.match(body, /event: error/);
  else assert.ok(Date.parse(getClaudeCredentialWithTokens(pair.id).cooldownUntil) > Date.now(), "late success cannot clear a newer cooldown");
  assert.equal((await affinityRequest(pair)).account, pair.second);
});

for (const [name, handler] of [["Messages", handleClaudeMessages], ["Chat", handleChatCompletions], ["Responses", handleResponses]])
test("Claude affinity: canceling " + name + " SSE is not an upstream failure or a reason to migrate", async () => {
  const pair = await claudePair();
  await affinityRequest(pair);
  updateClaudeCredential(pair.second, { priority: 999 });
  mode = "held-claude";
  const response = await handler(request(pair.key, { model: pair.model, session_id: pair.session,
    stream: true, messages: [{ role: "user", content: "Affinity root" }], input: "Affinity root" }));
  const reader = response.body.getReader();
  await reader.read();
  const pending = reader.read();
  await new Promise(resolve => setImmediate(resolve));
  await reader.cancel("synthetic client disconnect");
  await pending;
  releaseClaudeStream(false);
  mode = "normal";
  assert.equal((await affinityRequest(pair)).account, pair.id);
});

for (const [name, handler] of [["Chat", handleChatCompletions], ["Responses", handleResponses]]) {
  test("Claude affinity: non-stream " + name + " rejects a truncated upstream SSE and migrates", async () => {
    const pair = await claudePair();
    await affinityRequest(pair);
    mode = "truncated";
    const before = calls.length;
    await affinityRequest(pair, { stream: false, input: "Affinity root" }, handler, {}, 502);
    assert.equal(calls.length, before + 1);
    mode = "normal";
    assert.equal((await affinityRequest(pair)).account, pair.second);
  });
  test("Claude affinity: a " + name + " upstream socket failure migrates the next request without replay", async () => {
    const pair = await claudePair();
    await affinityRequest(pair);
    mode = "held-claude";
    const before = calls.length;
    const response = await handler(request(pair.key, { model: pair.model, session_id: pair.session,
      stream: true, messages: [{ role: "user", content: "Affinity root" }], input: "Affinity root" }));
    const body = response.text();
    const rejected = assert.rejects(body);
    await new Promise(resolve => setImmediate(resolve));
    releaseClaudeStream("socket");
    await rejected;
    assert.equal(calls.length, before + 1);
    mode = "normal";
    assert.equal((await affinityRequest(pair)).account, pair.second);
  });
}

for (const restriction of ["credential-disabled", "credential-cooldown", "credential-expired", "channel-disabled", "channel-cooldown", "key-disabled", "model", "channel-authorization"]) {
  test("Claude affinity never bypasses " + restriction, async () => {
    const pair = await claudePair();
    await affinityRequest(pair);
    if (restriction === "credential-disabled") updateClaudeCredential(pair.id, { enabled: false });
    if (restriction === "credential-cooldown") updateClaudeCredential(pair.id, { cooldownUntil: new Date(Date.now() + 60000).toISOString() });
    if (restriction === "credential-expired") {
      const current = getClaudeCredentialWithTokens(pair.id);
      upsertClaudeCredential({ ...current, tokens: { ...current.tokens, expired: "2000-01-01T00:00:00Z" } });
    }
    if (restriction.startsWith("credential-")) {
      assert.equal((await affinityRequest(pair)).account, pair.second);
      return;
    }
    if (restriction === "channel-disabled") patchChannel(pair.channel.id, { enabled: false });
    if (restriction === "channel-cooldown") patchChannel(pair.channel.id, { cooldownUntil: new Date(Date.now() + 60000).toISOString() });
    if (restriction === "key-disabled") patchApiKey(pair.key.id, { enabled: false });
    if (restriction === "model") patchApiKey(pair.key.id, { modelAllowlist: ["claude-opus-4-7"] });
    if (restriction === "channel-authorization") patchApiKey(pair.key.id, { channelAllowlist: ["not-authorized"] });
    const before = calls.length;
    const status = restriction === "key-disabled" || restriction === "model" ? 403 : 503;
    await affinityRequest(pair, {}, handleClaudeMessages, {}, status);
    assert.equal(calls.length, before);
  });
}
