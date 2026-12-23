import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-persistent-"));
process.env.DATA_DIR = dataDir;
process.env.RELAY_MAIN_DB_PATH = path.join(dataDir, "main.sqlite");
process.env.RELAY_LOG_DB_PATH = path.join(dataDir, "logs.sqlite");
process.env.RELAY_ENCRYPTION_KEY = "synthetic-persistent-encryption";
process.env.RELAY_IMPORT_LEGACY_CREDENTIALS = "0";
for (const name of ["RELAY_GLOBAL_SOCKS_PROXY", "RELAY_GLOBAL_PROXY", "CODEX_PROXY"]) delete process.env[name];
const root = new URL("../", import.meta.url);
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
  if (specifier.startsWith("@/")) return nextResolve(new URL(specifier.slice(2) + ".ts", root).href, context);
  return nextResolve(specifier, context);
} });
const codex = await import("../src/server/codex/client.ts");
const { rememberPersistentToolCall } = await import("../src/server/codex/persistent.ts");
const relay = await import("../src/server/http/relay.ts");
const { upsertCodexCredential } = await import("../src/server/repositories/codexCredentials.ts");
const { createChannel } = await import("../src/server/services/channels.ts");
const { createApiKey } = await import("../src/server/services/apiKeys.ts");
const { CodexSocket } = await import("../src/server/codex/websocket.ts");
const { getMainDb, getLogDb } = await import("../src/server/db/sqlite.ts");
const model = "gpt-6.3-astra";
const now = Date.parse("2026-09-02T07:13:29Z");
const day = 86400000;
const sdk = (extra = {}) => ({ model, input: "review", reasoning: { experimental: { persistent: { deadline: "24h" } } },
  tools: [{ type: "clock" }, { type: "function", name: "clock", parameters: { type: "object" } }], ...extra });
const text = item => typeof item.content === "string" ? item.content : item.content?.map(p => p.text || "").join("");
const budgets = p => p.input.map(text).filter(t => t?.includes("</developer_instructions>\n\nThe task deadline is "));
const modes = p => p.input.map(text).filter(t => t?.startsWith("<persistent_mode>"));
const deadline = p => budgets(p).at(-1)?.match(/The task deadline is ([^.]+)\.$/)[1];
const options = extra => ({ now, caller: "caller-A", sourceHeaders: new Headers({ "x-session-id": randomUUID() }), ...extra });
const prepare = (p, opt) => codex.prepareCodexPayloadForUpstream(codex.normalizeResponsesPayload(p), opt);
const call = { type: "function_call", call_id: "call-persistent", name: "clock", arguments: "{}" };
const result = { type: "function_call_output", call_id: call.call_id, output: "ok" };

test("SDK conversion preserves caller input and functions, consumes hosted clock and uses catalog messages", () => {
  const source = sdk({ input: [{ role: "developer", content: "retain" }, { role: "user", content: "review" }],
    instructions: "caller instructions", reasoning: { effort: null, summary: "auto", experimental: { persistent: { deadline: "24h" }, other: true } },
    tool_choice: { type: "allowed_tools", mode: "required", tools: [{ type: "clock" }, { type: "function", name: "clock" }] } });
  const before = structuredClone(source);
  const p = prepare(source, options());
  assert.deepEqual(source, before);
  assert.deepEqual(p.reasoning, { effort: "disabled", summary: "auto", experimental: { other: true } });
  assert.equal(p.tools.length, 1);
  assert.equal(p.tools[0].name, "clock");
  assert.deepEqual(p.tool_choice.tools, [{ type: "function", name: "clock" }]);
  assert.equal(p.instructions, source.instructions);
  assert.equal(p.input[0], source.input[0]);
  assert.equal(p.input[3], source.input[1]);
  assert.equal(modes(p).length, 1);
  assert.equal(budgets(p).length, 1);
  assert.equal(deadline(p), "2026-09-03 07:13:29 UTC");
  assert.equal(text(p.input.at(-1)), "<current_time_reminder>It is 2026-09-02 07:13:29 UTC.</current_time_reminder>");
  assert.doesNotMatch(JSON.stringify(p), /refreshes every 12 hours|clock\.curr_time|update_up_next|send_message_to_user_async/);
});

test("session cutoff survives mid-turn messages, configuration updates, and late tools, then resets after final", () => {
  const opt = options();
  const initial = prepare(sdk(), opt);
  const continuation = sdk({ input: [{ role: "user", content: [{ type: "input_text", text: "review" }] }, call, result,
    { role: "user", content: "also test this" }, { type: "configuration_update", text: { verbosity: "low" },
      reasoning: { experimental: { persistent: { deadline: "24h" } } } }] });
  const late = prepare(continuation, { ...opt, now: now + 25 * 3600000 });
  assert.equal(deadline(late), deadline(initial));
  assert.equal(text(late.input.at(-1)), "<current_time_reminder>It is 2026-09-03 08:13:29 UTC.</current_time_reminder>");
  assert.equal(late.input.find(i => i.type === "configuration_update").reasoning.effort, "disabled");
  assert.deepEqual(late.input.find(i => i.type === "configuration_update").text, { verbosity: "low" });
  const other = prepare(continuation, { ...opt, caller: "caller-B", now: now + 9000000 });
  assert.notEqual(deadline(other), deadline(initial));
  const next = prepare(sdk({ input: [...late.input.filter(i => i.type !== "configuration_update"), { role: "assistant", phase: "final_answer", content: "done" },
    { role: "user", content: "next task" }] }), { ...opt, now: now + 26 * 3600000 });
  assert.equal(modes(next).length, 1);
  assert.equal(budgets(next).length, 2);
  assert.equal(deadline(next), "2026-09-04 09:13:29 UTC");
});

test("replayed UTC deadline wins; hosted clock history is removed and opaque tool/reasoning items remain", () => {
  const opaque = { type: "reasoning", encrypted_content: "opaque", summary: [] };
  const p = prepare(sdk({ input: [{ role: "user", content: "review" },
    { type: "reasoning_deadline", deadline: "2026-08-30T02:17:41Z" },
    { type: "clock_call", call_id: "c" }, { type: "clock_call_output", call_id: "c", output: "old" },
    { type: "reasoning_deadline", deadline: "2026-09-02T19:43:51.123Z" }, opaque, call, result] }), options());
  assert.equal(deadline(p), "2026-09-02 19:43:51 UTC");
  assert.equal(p.input.find(i => i.type === "reasoning"), opaque);
  assert.equal(p.input.find(i => i.type === "function_call_output"), result);
  assert.doesNotMatch(JSON.stringify(p), /clock_call|reasoning_deadline/);
});

test("only standalone generated reminders are refreshed; caller messages and supplied budgets are retained", () => {
  const old = "<current_time_reminder>It is 2026-09-01 01:02:03 UTC.</current_time_reminder>";
  const budget = "<developer_instructions>keep</developer_instructions>\n\nThe task deadline is 2026-09-02 11:23:47 UTC.";
  const custom = { role: "developer", content: "<current_time_reminder>caller timing rules</current_time_reminder>" };
  const mixed = { role: "developer", content: [{ type: "input_text", text: old }, { type: "input_text", text: "keep me" }] };
  const p = prepare(sdk({ input: [{ role: "user", content: "review" }, { role: "developer", content: budget },
    { role: "developer", content: old }, mixed, custom, call, result] }), options());
  assert.equal(budgets(p).length, 1);
  assert.equal(deadline(p), "2026-09-02 11:23:47 UTC");
  assert.ok(p.input.includes(mixed));
  assert.ok(p.input.includes(custom));
  assert.equal(p.input.filter(i => text(i) === old).length, 0);
  assert.equal(text(p.input.at(-1)), "<current_time_reminder>It is 2026-09-02 07:13:29 UTC.</current_time_reminder>");
});

test("configuration activation stays in place; later explicit effort disables SDK mode", () => {
  const p = prepare(sdk({ reasoning: { summary: "auto" }, input: [{ type: "configuration_update",
    reasoning: { experimental: { persistent: { deadline: "24h" } } } }, { role: "user", content: "review" }] }), options());
  assert.equal(p.input[1].type, "configuration_update");
  assert.equal(p.input[1].reasoning.effort, "disabled");
  assert.equal(p.input[3].role, "user");
  assert.equal(modes(p).length, 1);
  const off = prepare(sdk({ input: [{ type: "configuration_update", reasoning: { effort: "high" } },
    { role: "user", content: "review" }] }), options());
  assert.equal(modes(off).length, 0);
  assert.equal(off.tools.length, 1);
  assert.equal(off.input[0].reasoning.effort, "high");
});

test("SDK guards reject unsupported models, efforts, deadlines, missing clock and previous-response HTTP/WS", () => {
  for (const p of [sdk({ model: "gpt-6.1-sol" }), sdk({ reasoning: { effort: "max", experimental: { persistent: { deadline: "24h" } } } }),
    sdk({ reasoning: { effort: "", experimental: { persistent: { deadline: "24h" } } } }),
    sdk({ reasoning: { experimental: { persistent: { deadline: "1h" } } } }), sdk({ tools: [{ type: "function", name: "clock" }] }),
    sdk({ input: [{ type: "reasoning_deadline", deadline: "2026-09-02T08:00:00+08:00" }] }),
    sdk({ input: [{ type: "reasoning_deadline" }] }),
    sdk({ input: [{ type: "reasoning_deadline", deadline: "2026-02-31T08:00:00Z" }] }),
    sdk({ input: [{ type: "configuration_update", reasoning: { effort: "high", experimental: { persistent: { deadline: "24h" } } } }] }),
    sdk({ input: null }), sdk({ previous_response_id: "resp" })]) assert.throws(() => prepare(p, options()), { status: 400 });
  assert.throws(() => prepare(sdk({ previous_response_id: "resp" }), options({ transport: "websocket" })), { status: 409 });
});

test("native and public OpenAI own their context, suffix/disabled effort alone never activates Persistent", () => {
  const source = sdk({ input: [{ role: "developer", content: "<persistent_mode>native</persistent_mode>" }, { role: "user", content: "review" }] });
  const native = codex.prepareCodexPayloadForUpstream(source, { native: true });
  assert.deepEqual(native.reasoning, source.reasoning);
  assert.equal(native.input, source.input);
  assert.deepEqual(native.tools.slice(0, source.tools.length), source.tools);
  const publicPayload = { ...source, previous_response_id: "resp", temperature: 0.3, store: true, max_output_tokens: 137 };
  assert.deepEqual(codex.prepareCodexPayloadForUpstream(publicPayload, { publicApi: true }), publicPayload);
  for (const p of [{ model: model + "(high)", input: "review" }, { model, input: "review", reasoning: { effort: "disabled" } }]) {
    const out = codex.prepareCodexPayloadForUpstream(p);
    assert.doesNotMatch(JSON.stringify(out.input), /persistent_mode|task deadline|current_time_reminder/);
  }
  assert.equal(codex.prepareCodexPayloadForUpstream({ model, reasoning: { effort: "disabled" } }).reasoning.effort, "disabled");
});

test("compact consumes SDK fields without adding context; token-count conversion does not start a budget", () => {
  const compact = prepare(sdk(), options({ compact: true }));
  assert.equal(modes(compact).length, 0);
  assert.equal(compact.reasoning.effort, "disabled");
  assert.equal(compact.tools.length, 1);
  const opt = options();
  const counted = prepare(sdk(), { ...opt, countOnly: true });
  const actual = prepare(sdk(), { ...opt, now: now + 1234000 });
  assert.notEqual(deadline(actual), deadline(counted));
  assert.equal(deadline(prepare(sdk(), { ...opt, now: now + 1800000, countOnly: true })), deadline(actual));
});

test("identified callers can restore a no-session tool cutoff without sharing it across callers", () => {
  const opt = options({ sourceHeaders: new Headers(), now: Date.now() });
  const first = prepare(sdk(), opt);
  rememberPersistentToolCall(first, { output: [call] });
  const continuation = sdk({ input: [{ role: "user", content: "review" }, call, result] });
  assert.equal(deadline(prepare(continuation, { ...opt, now: opt.now + day + 300000 })), deadline(first));
  assert.notEqual(deadline(prepare(continuation, { ...opt, caller: "isolated", now: opt.now + 2000000 })), deadline(first));
  assert.notEqual(deadline(prepare(continuation, { ...opt, now: opt.now + 2 * day + 10000 })), deadline(first));
});

const calls = [];
const responseFor = payload => ({ id: "resp-synthetic", object: "response", status: "completed", model: payload.model,
  output: [call], usage: { input_tokens: 13, output_tokens: 7, total_tokens: 20 } });
const upstream = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const payload = JSON.parse(Buffer.concat(chunks).toString());
  calls.push({ path: req.url, headers: req.headers, payload });
  if (req.url.endsWith("/compact")) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ object: "response.compaction", output: [] })); return; }
  res.setHeader("content-type", "text/event-stream");
  res.end("data: " + JSON.stringify({ type: "response.completed", response: responseFor(payload) }) + "\n\n");
});
const gateway = new WebSocketServer({ server: upstream });
gateway.on("connection", (ws, req) => ws.on("message", data => {
  const payload = JSON.parse(data.toString());
  calls.push({ path: req.url, headers: req.headers, payload });
  ws.send(JSON.stringify({ type: "response.completed", response: responseFor(payload) }));
}));
upstream.listen(0, "127.0.0.1");
await once(upstream, "listening");
const baseUrl = `http://127.0.0.1:${upstream.address().port}`;
after(async () => {
  for (const ws of gateway.clients) ws.terminate();
  await new Promise(resolve => gateway.close(resolve));
  await new Promise(resolve => upstream.close(resolve));
  getMainDb().close(); getLogDb().close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
function fixture(metadata = {}) {
  const id = randomUUID();
  upsertCodexCredential({ id, email: "synthetic@example.invalid", accountId: randomUUID(), planType: "plus",
    tokens: { access_token: "outer-synthetic", expired: "2099-01-01T00:00:00Z",
      siwc: { access_token: "siwc-synthetic", refresh_token: "synthetic", client_id: "issued-synthetic", expired: "2099-01-01T00:00:00Z" } },
    metadata: { upstream_transport: "websocket", ...metadata } });
  const channel = createChannel({ provider: "codex", credentialId: id, baseUrl: baseUrl + "/backend-api/codex", modelAllowlist: [model] });
  const key = createApiKey({ channelAllowlist: [channel.id], modelAllowlist: [model] });
  return { channel, key };
}
const request = (key, payload, headers = {}, url = "/v1/responses") => new Request("http://relay.invalid" + url, {
  method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + key.key, ...headers }, body: JSON.stringify(payload),
});

for (const stream of [false, true]) test(`Responses route stream=${stream}: full SDK conversion and no-session tool continuity`, async t => {
  const { key } = fixture();
  t.mock.timers.enable({ apis: ["Date"], now });
  let r = await relay.handleOpenAIResponses(request(key, sdk({ stream })));
  assert.equal(r.status, 200);
  const body = await r.text();
  assert.match(body, /function_call/);
  assert.doesNotMatch(body, /clock_call|reasoning_deadline/);
  const first = calls.at(-1).payload;
  assert.equal(first.reasoning.effort, "disabled");
  assert.equal(deadline(first), "2026-09-03 07:13:29 UTC");
  t.mock.timers.setTime(now + 25 * 3600000 + 17000);
  r = await relay.handleOpenAIResponses(request(key, sdk({ stream, input: [{ role: "user", content: "review" }, call, result] })));
  assert.equal(r.status, 200);
  await r.text();
  assert.equal(deadline(calls.at(-1).payload), deadline(first));
  assert.equal(text(calls.at(-1).payload.input.at(-1)), "<current_time_reminder>It is 2026-09-03 08:13:46 UTC.</current_time_reminder>");
  const before = calls.length;
  r = await relay.handleOpenAIResponses(request(key, sdk({ previous_response_id: "resp-synthetic" })));
  assert.equal(r.status, 400);
  assert.match(await r.text(), /previous_response_id/);
  assert.equal(calls.length, before);
});

test("Responses over upstream WebSocket converts SDK settings and requests full replay for bare parent IDs", async () => {
  const { channel, key } = fixture();
  const socket = new CodexSocket();
  try {
    let r = await relay.handleRawCodexResponses(request(key, sdk({ stream: true }), { "x-session-id": "ws-persistent" }), socket);
    assert.equal(r.status, 200); await r.text();
    assert.equal(calls.at(-1).payload.reasoning.effort, "disabled");
    assert.equal(modes(calls.at(-1).payload).length, 1);
    assert.equal(socket.channelId, channel.id);
    const before = calls.length;
    r = await relay.handleRawCodexResponses(request(key, sdk({ stream: true, previous_response_id: socket.lastId,
      input: [result] }), { "x-session-id": "ws-persistent" }), socket);
    assert.equal(r.status, 409); await r.text();
    assert.equal(calls.length, before);
  } finally { socket.close(); }
});

test("SIWC Responses preserves public fields and token selection; native Codex still uses the outer partition", async () => {
  const { key } = fixture({ use_siwc: true });
  const source = sdk({ store: true, temperature: 0.31, max_output_tokens: 197, previous_response_id: "public-parent", service_tier: "auto" });
  let r = await relay.handleOpenAIResponses(request(key, source, { "session-id": "private-session", originator: "private-origin" }));
  assert.equal(r.status, 200); await r.text();
  const pub = calls.at(-1);
  assert.equal(pub.headers.authorization, "Bearer siwc-synthetic");
  assert.equal(pub.headers["chatgpt-account-id"], undefined);
  assert.equal(pub.headers["x-codex-routing-hint"], undefined);
  assert.equal(pub.headers["session-id"], undefined);
  assert.equal(pub.headers.originator, undefined);
  assert.deepEqual(pub.payload, { ...source, stream: true });
  r = await relay.handleOpenAIResponses(request(key, sdk(), { "user-agent": "codex_cli_rs/1.0" }));
  assert.equal(r.status, 200); await r.text();
  const native = calls.at(-1);
  assert.equal(native.headers.authorization, "Bearer outer-synthetic");
  assert.ok(native.headers["chatgpt-account-id"]);
  assert.deepEqual(native.payload.reasoning, sdk().reasoning);
  assert.equal(modes(native.payload).length, 0);
  r = await relay.handleRawCodexResponses(request(key, sdk(), {}, "/backend-api/codex/responses"));
  assert.equal(r.status, 200); await r.text();
  assert.equal(calls.at(-1).headers.authorization, "Bearer outer-synthetic");
  assert.equal(calls.at(-1).payload.input, "review");
});

test("compact route translates SDK settings without injecting turn instructions", async () => {
  const { key } = fixture();
  const r = await relay.handleOpenAIResponsesCompact(request(key, sdk(), {}, "/v1/responses/compact"));
  assert.equal(r.status, 200); await r.text();
  assert.equal(calls.at(-1).payload.reasoning.effort, "disabled");
  assert.equal(modes(calls.at(-1).payload).length, 0);
  assert.equal(calls.at(-1).payload.tools.length, 1);
});

test("downstream WebSocket SDK turns require full replay and preserve the original cutoff", { timeout: 10000 }, async () => {
  const { startCodexUpgradeServer } = await import("../src/server/http/codexUpgrade.ts");
  const { key } = fixture();
  const server = await startCodexUpgradeServer(0);
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}/v1/responses`, {
    headers: { authorization: "Bearer " + key.key, "x-session-id": "downstream-persistent" },
  });
  try {
    await once(client, "open");
    const send = async payload => {
      const next = once(client, "message");
      client.send(JSON.stringify({ type: "response.create", ...payload }));
      return JSON.parse((await next)[0].toString());
    };
    assert.equal((await send(sdk())).type, "response.completed");
    const first = calls.at(-1).payload;
    assert.equal(modes(first).length, 1);
    assert.equal((await send(sdk({ previous_response_id: "resp-synthetic", input: [result] }))).status, 409);
    assert.equal((await send(sdk({ input: [{ role: "user", content: "review" }, call, result] }))).type, "response.completed");
    assert.equal(deadline(calls.at(-1).payload), deadline(first));
  } finally {
    client.terminate();
    await new Promise(resolve => server.close(resolve));
  }
});

test("SIWC replaces only the default backend URL; custom bases and image/native outer grants are retained", async () => {
  const { channel } = fixture({ use_siwc: true });
  const fetch = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push({ url, headers: new Headers(init.headers), payload: JSON.parse(init.body) });
    return Response.json({ object: "response", output: [] });
  };
  try {
    const source = sdk({ previous_response_id: "public-parent", store: true });
    for (const [base, expected] of [["https://chatgpt.com/backend-api/codex", "https://api.openai.com/v1"],
      ["https://custom.invalid/v1", "https://custom.invalid/v1"]]) {
      await (await codex.codexFetch("/responses", source, { stream: false, sourceHeaders: new Headers(), channel: { ...channel, baseUrl: base } })).response.text();
      assert.equal(sent.at(-1).url, expected + "/responses");
      assert.equal(sent.at(-1).headers.get("authorization"), "Bearer siwc-synthetic");
      assert.deepEqual(sent.at(-1).payload, source);
    }
    const backend = { ...channel, baseUrl: "https://chatgpt.com/backend-api/codex" };
    await (await codex.codexFetch("/responses", sdk(), { stream: false,
      sourceHeaders: new Headers({ "user-agent": "codex-acp/1.0" }), channel: backend })).response.text();
    assert.equal(sent.at(-1).url, backend.baseUrl + "/responses");
    assert.equal(sent.at(-1).headers.get("authorization"), "Bearer outer-synthetic");
    await (await codex.codexFetch("/images/generations", { model: "gpt-image-2", prompt: "synthetic" }, {
      stream: false, sourceHeaders: new Headers(), channel: backend })).response.text();
    assert.equal(sent.at(-1).headers.get("authorization"), "Bearer outer-synthetic");
  } finally { globalThis.fetch = fetch; }
});

test("the local catalog advertises Persistent only for the model with the complete bundled template", async () => {
  const { createModelsResponse } = await import("../src/server/codex/models.ts");
  const fetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("synthetic offline catalog"); };
  try {
    const catalog = await createModelsResponse({ planType: "plus" });
    assert.deepEqual(catalog.data.find(m => m.id === model).thinking.modes, ["persistent"]);
    assert.equal(catalog.data.filter(m => m.thinking?.modes?.includes("persistent")).length, 1);
  } finally { globalThis.fetch = fetch; }
});

for (const stream of [false, true]) test(`SIWC Chat stream=${stream} retains public sampling, store, limits and automatic reasoning`, async () => {
  const { key } = fixture({ use_siwc: true });
  const r = await relay.handleChatCompletions(request(key, { model, stream, temperature: 0.27, top_p: 0.81,
    max_completion_tokens: 317, store: true, service_tier: "auto", messages: [{ role: "user", content: "review" }] }, {}, "/v1/chat/completions"));
  assert.equal(r.status, 200); await r.text();
  const { payload, headers } = calls.at(-1);
  assert.equal(headers.authorization, "Bearer siwc-synthetic");
  assert.equal(payload.temperature, 0.27);
  assert.equal(payload.top_p, 0.81);
  assert.equal(payload.max_output_tokens, 317);
  assert.equal(payload.store, true);
  assert.equal(payload.service_tier, "auto");
  assert.equal(payload.reasoning, undefined);
  assert.equal(payload.include, undefined);
});

test("public SIWC WebSocket retains SDK settings and allows previous_response_id without a cache key", { timeout: 10000 }, async () => {
  const { startCodexUpgradeServer } = await import("../src/server/http/codexUpgrade.ts");
  const { key } = fixture({ use_siwc: true });
  const server = await startCodexUpgradeServer(0);
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}/v1/responses`, {
    headers: { authorization: "Bearer " + key.key },
  });
  try {
    await once(client, "open");
    const send = async payload => {
      const next = once(client, "message");
      client.send(JSON.stringify({ type: "response.create", ...payload }));
      return JSON.parse((await next)[0].toString());
    };
    assert.equal((await send(sdk())).type, "response.completed");
    assert.equal(calls.at(-1).payload.prompt_cache_key, undefined);
    assert.equal((await send(sdk({ previous_response_id: "resp-synthetic", input: [result] }))).type, "response.completed");
    const pub = calls.at(-1);
    assert.deepEqual(pub.payload.reasoning, sdk().reasoning);
    assert.equal(pub.payload.tools[0].type, "clock");
    assert.equal(pub.payload.previous_response_id, "resp-synthetic");
    assert.equal(pub.headers.authorization, "Bearer siwc-synthetic");
    assert.equal(pub.headers["chatgpt-account-id"], undefined);
    assert.equal(pub.headers.session_id, undefined);
  } finally {
    client.terminate();
    await new Promise(resolve => server.close(resolve));
  }
});
