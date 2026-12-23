import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
const projectRoot = new URL("../", import.meta.url);
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
  if (specifier.startsWith("@/")) return nextResolve(new URL(specifier.slice(2) + ".ts", projectRoot).href, context);
  return nextResolve(specifier, context);
} });
const codex = await import("../src/server/codex/client.ts");
const { chatCompletionsToClaude, responsesToClaude } = await import("../src/server/claude/chat.ts");
const { prepareClaudeOAuthUpstreamPayload } = await import("../src/server/claude/compat.ts");
const { claudeBetas } = await import("../src/server/claude/wire.ts");
const accountId = "10000000-0000-4000-8000-000000000001";
const deviceId = "ab".repeat(32);
const context = {
  accessToken: "sk-ant-oat01-synthetic", sourceHeaders: new Headers(),
  claudeUserAgent: "claude-cli/2.1.332 (external, cli)", accountId, deviceId,
};
const system = "CUSTOM_SYSTEM_SENTINEL: Always reply in Chinese. Output JSON only.";
function cc(extra = {}) {
  return chatCompletionsToClaude({
    model: "claude-sonnet-4-5", messages: [
      { role: "system", content: system }, { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi" }, { role: "user", content: "Continue" },
    ], ...extra,
  }, { stream: true }).payload;
}
function prepare(payload, overrides = {}) {
  return prepareClaudeOAuthUpstreamPayload(payload, { ...context, ...overrides });
}
function cacheControls(value, result = []) {
  if (!value || typeof value !== "object") return result;
  if (value.cache_control) result.push(value.cache_control);
  for (const [key, child] of Object.entries(value)) if (key !== "cache_control") cacheControls(child, result);
  return result;
}
for (const protocol of ["chat", "responses"]) {
  test("OAI " + protocol + ": preserve explicit parallel=false, cache key and ultrafast", () => {
    const input = { model: "gpt-6.1-sol", messages: [{ role: "user", content: "Hi" }], input: "Hi",
      tools: [{ type: "web_search" }],
      parallel_tool_calls: false, prompt_cache_key: "caller-cache", service_tier: "ultrafast" };
    const converted = protocol === "chat" ? codex.chatCompletionsToCodex(input, { stream: true }).payload
      : codex.normalizeResponsesPayload(input, { stream: true });
    const payload = codex.prepareCodexPayloadForUpstream(converted, {
      planType: "plus", fastServiceTier: true, promptCacheKey: "fallback-cache",
    });
    assert.equal(payload.parallel_tool_calls, false);
    assert.equal(payload.prompt_cache_key, "caller-cache");
    assert.equal(payload.service_tier, "ultrafast");
    assert.equal(payload.stream, true);
    assert.equal(payload.store, false);
  });
}
test("Codex distinguishes Lite wire format from a Lite-capable model with reasoning", () => {
  const model = "gpt-6.3-astra";
  const input = [{ type: "web_search_call" }, { type: "message", role: "user", content: "Hi" }];
  const prepare = fields => codex.prepareCodexPayloadForUpstream({ model, ...fields }, { planType: "plus" });
  const lite = prepare({ input, client_metadata: { ws_request_header_x_openai_internal_codex_responses_lite: "true" } });
  assert.deepEqual(lite.input, input.slice(1));
  assert.equal(lite.instructions, undefined);
  assert.equal(lite.tools, undefined);
  assert.equal(lite.parallel_tool_calls, false);
  const standard = prepare({ input, reasoning: { effort: "medium" } });
  assert.deepEqual(standard.input, input);
  assert.deepEqual(standard.tools, [{ type: "web_search" }]);
  const chat = prepare({ reasoning: { effort: "medium" }, parallel_tool_calls: false });
  assert.equal(chat.tools, undefined);
  assert.equal(chat.parallel_tool_calls, undefined);
  assert.equal(prepare({}).tools[0].type, "image_generation");
  assert.throws(() => prepare({ tools: [{ type: "image_generation" }], tool_choice: "required" }), { status: 400 });
});
test("OAI defaults do not request summaries; explicit effort and visibility are honored", () => {
  const build = (fields) => codex.chatCompletionsToCodex({
    model: "gpt-6.1-sol", messages: [{ role: "user", content: "Hi" }], ...fields,
  }).payload;
  assert.deepEqual(build({}).reasoning, { effort: "medium" });
  assert.equal(build({ reasoning_effort: "high" }).reasoning.summary, "auto");
  assert.equal(build({ reasoning_effort: "none" }).reasoning.summary, undefined);
  assert.equal(build({ reasoning_effort: "high", include_reasoning: false }).reasoning.summary, undefined);
  assert.equal(build({ reasoning: { effort: "high", summary: "concise" } }).reasoning.summary, "concise");
});
test("Responses shares inline images without rewriting the original session or tools", async () => {
  const { applySessionInstructions } = await import("../src/server/codex/session.ts");
  const image = { type: "input_image", image_url: "data:image/png;base64,QUJD" };
  const source = {
    model: "gpt-6.3-astra", instructions: "Answer briefly",
    client_metadata: { cpa_session_instructions: "start", other: "keep" },
    input: [{ role: "user", content: [image] }], tools: [{ type: "web_search_preview" }],
  };
  const original = structuredClone(source);
  const normalized = codex.normalizeResponsesPayload(source);
  applySessionInstructions(normalized, source, new Headers({ "session-id": "image-test" }), "caller");
  const upstream = codex.prepareCodexPayloadForUpstream(normalized);
  assert.deepEqual(source, original);
  assert.deepEqual(upstream.client_metadata, { other: "keep" });
  assert.equal(upstream.input[0].role, "developer");
  assert.equal(upstream.input[1].content[0], image);
  assert.equal(normalized.tools[0].type, "web_search_preview");
  assert.equal(upstream.tools[0].type, "web_search");
});
test("OAI Responses retains requested search sources and removes unsupported fields", () => {
  const payload = codex.prepareCodexPayloadForUpstream(codex.normalizeResponsesPayload({
    model: "gpt-6.1-sol", input: "Hi", temperature: 0.5, top_p: 0.8,
    max_output_tokens: 500, previous_response_id: "old", include: ["web_search_call.action.sources"],
  }), { planType: "plus", transport: "http" });
  assert.deepEqual(payload.include, ["reasoning.encrypted_content", "web_search_call.action.sources"]);
  for (const field of ["temperature", "top_p", "max_output_tokens", "previous_response_id"]) assert.equal(payload[field], undefined);
});
test("OAI fast aliases and no-tool parallel field match CPA", () => {
  for (const tier of ["fast", " FAST ", "priority"]) {
    assert.equal(codex.prepareCodexPayloadForUpstream({ model: "gpt-6.1-sol", service_tier: tier }, { planType: "free" }).service_tier, "priority");
  }
  const payload = codex.prepareCodexPayloadForUpstream({ model: "gpt-6.1-sol", parallel_tool_calls: true }, { planType: "free" });
  assert.equal(payload.parallel_tool_calls, undefined);
});
test("CC OAuth preserves custom system instructions without the old fixed coding prompt", () => {
  const result = prepare(cc());
  assert.ok(result.body.includes(system));
  assert.equal(result.payload.system.length, 2);
  assert.ok(result.payload.messages[0].content.some((part) => part.text.includes(system)));
  assert.ok(!result.body.includes("# Doing tasks"));
  assert.ok(!result.body.includes("cch=00000;"));
  assert.equal(result.payload.system[1].text, "You are Claude Code, Anthropic's official CLI for Claude.");
});
test("CC modern models relocate caller system into the first conversation turn", () => {
  const result = prepare(cc({ model: "claude-opus-5-5" }));
  assert.equal(result.payload.messages[1].role, "system");
  assert.equal(result.payload.messages[1].content[0].text, system);
  assert.equal(result.payload.fallbacks, undefined, "cross-model refusal fallback is opt-in in CPA");
  const fallbacks = [{ model: "claude-opus-4-8" }];
  assert.deepEqual(prepare(cc({ model: "claude-opus-5-5", fallbacks })).payload.fallbacks, fallbacks);
});
test("CC keeps one conversation identity as messages grow and separates distinct roots", () => {
  const original = cc();
  const first = prepare(original);
  const continued = structuredClone(original);
  continued.messages.push({ role: "assistant", content: "Reply" }, { role: "user", content: "Next" });
  const second = prepare(continued);
  assert.equal(first.sessionId, second.sessionId);
  assert.equal(first.payload.metadata.user_id, second.payload.metadata.user_id);
  const identity = JSON.parse(first.payload.metadata.user_id);
  assert.equal(identity.account_uuid, accountId);
  assert.equal(identity.device_id, deviceId);
  assert.equal(identity.session_id, first.sessionId);
  const other = cc(); other.messages[0].content[0].text = "Different conversation";
  assert.notEqual(first.sessionId, prepare(other).sessionId);
});
test("CC cache markers use the latest eligible message, enforce four and add OAuth TTL", () => {
  const result = prepare(cc());
  assert.deepEqual(result.payload.messages.at(-1).content.at(-1).cache_control, { type: "ephemeral", ttl: "1h" });
  assert.ok(cacheControls(result.payload).length <= 4);
  assert.ok(cacheControls(result.payload).every((cc) => cc.ttl === "1h"));
});
test("CC explicit caching retains marker and TTL intent", () => {
  const payload = cc();
  payload.prompt_cache_options = { mode: "explicit" };
  payload.messages.at(-1).content[0].cache_control = { type: "ephemeral", ttl: "5m" };
  const result = prepare(payload).payload;
  assert.equal(result.prompt_cache_options, undefined);
  assert.equal(cacheControls(result).length, 1);
  assert.equal(cacheControls(result)[0].ttl, "5m");
});
for (const [model, type, effort] of [
  ["claude-sonnet-4-5", "enabled", "high"],
  ["claude-sonnet-4-6", "adaptive", "high"],
  ["claude-opus-4-7", "adaptive", "xhigh"],
]) {
  test("CC model-aware thinking: " + model, () => {
    const result = cc({ model, reasoning_effort: effort });
    assert.equal(result.thinking.type, type);
    if (type === "enabled") assert.equal(result.thinking.budget_tokens, 24576);
    else assert.equal(result.output_config.effort, effort);
  });
}
test("CC model suffix wins over body effort and long context adds its beta", () => {
  const payload = cc({ model: "claude-sonnet-4-6(1m)(high)", reasoning_effort: "low" });
  assert.equal(payload.model, "claude-sonnet-4-6");
  assert.equal(payload.output_config.effort, "high");
  assert.ok(payload.betas.includes("context-1m-2025-08-07"));
});
test("CC translated sampling is removed; forced tool use disables thinking and its auto context edit", () => {
  const payload = cc({ model: "claude-sonnet-4-6", reasoning_effort: "high", temperature: 0.2, top_p: 0.5,
    tool_choice: "required" });
  const result = prepare(payload).payload;
  assert.equal(result.temperature, undefined);
  assert.equal(result.top_p, undefined);
  assert.equal(result.thinking, undefined);
  assert.equal(result.output_config, undefined);
  assert.equal(result.context_management, undefined);
});
test("Claude 5.5 and 5.6 downgrade forced tool use without dropping thinking", () => {
  for (const model of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5-6", "anthropic/claude-sonnet-5-6(high)"]) {
    for (const type of ["any", "tool"]) {
      const original = { model, max_tokens: 1000, thinking: { type: "adaptive" },
        output_config: { effort: "high" }, tool_choice: { type, name: "lookup", disable_parallel_tool_use: true },
        messages: [{ role: "user", content: "Find the answer" }] };
      const result = prepare(original).payload;
      assert.deepEqual(result.tool_choice, { type: "auto", disable_parallel_tool_use: true }, model);
      assert.equal(result.thinking.type, "adaptive", model);
      assert.equal(result.output_config.effort, "high", model);
      assert.equal(original.tool_choice.type, type, "must not mutate caller input");
    }
  }
  for (const model of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
    assert.equal(cc({ model, reasoning_effort: "xhigh" }).thinking.type, "adaptive");
    assert.equal(cc({ model, reasoning_effort: "xhigh" }).output_config.effort, "xhigh");
    assert.throws(() => cc({ model, reasoning_effort: "none" }), { code: "unsupported_thinking_effort" });
  }
});
test("Claude removes only empty text blocks and newly empty assistant turns for the official upstream", () => {
  const original = { model: "claude-sonnet-4-6", max_tokens: 100, prompt_cache_options: { mode: "explicit" },
    messages: [
      { role: "user", content: [{ type: "text", text: "Question" }] },
      { role: "assistant", content: [{ type: "text", text: "" }] },
      { role: "assistant", content: [{ type: "text", text: "" }, { type: "text", text: " " }] },
      { role: "assistant", content: [{ type: "text", text: "" }, { type: "tool_use", id: "tool_1", name: "lookup", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tool_1", content: "" }, { type: "text", text: "" }] },
    ] };
  const before = structuredClone(original);
  for (const countTokens of [false, true]) {
    const official = prepare(original, { baseUrl: "https://api.anthropic.com", countTokens }).payload;
    assert.deepEqual(official.messages.filter((m) => m.role === "assistant").map((m) => m.content), [
      [{ type: "text", text: " " }], [{ type: "tool_use", id: "tool_1", name: "lookup", input: {} }],
    ]);
    assert.deepEqual(official.messages.at(-1).content, [{ type: "tool_result", tool_use_id: "tool_1", content: "" }]);
    const custom = prepare(original, { baseUrl: "https://gateway.example.invalid", countTokens }).payload;
    assert.equal(custom.messages.filter((m) => m.role === "assistant").length, 3);
    assert.equal(custom.messages.at(-1).content.at(-1).text, "");
  }
  assert.deepEqual(original, before);
});
test("CC native caller owns system, cache placement and valid sampling, while identity is rebound", () => {
  const sessionId = "20000000-0000-4000-8000-000000000002";
  const payload = {
    model: "claude-sonnet-4-6", system: [{ type: "text", text: "Native caller system", cache_control: { type: "ephemeral", ttl: "5m" } }],
    metadata: { user_id: JSON.stringify({ device_id: "cd".repeat(32), account_uuid: accountId, session_id: sessionId, extra: 1 }) },
    messages: [{ role: "user", content: "Hi" }], temperature: 0.7, max_tokens: 100,
  };
  const headers = new Headers({ "user-agent": "claude-cli/2.1.332 (external, cli)", "x-app": "cli",
    "anthropic-beta": "claude-code-20250219", "x-claude-code-session-id": sessionId });
  const result = prepare(payload, { sourceHeaders: headers });
  assert.equal(result.native, true);
  assert.deepEqual(result.payload.system, payload.system);
  assert.deepEqual(result.payload.messages, payload.messages);
  assert.equal(result.payload.temperature, 0.7);
  assert.equal(JSON.parse(result.payload.metadata.user_id).device_id, deviceId);
  assert.equal(JSON.parse(result.payload.metadata.user_id).extra, 1);
  assert.equal(result.sessionId, sessionId);
});
test("CC copied User-Agent alone does not bypass the normal request pipeline", () => {
  const result = prepare(cc(), { sourceHeaders: new Headers({ "user-agent": "claude-cli/2.1.332 (external, cli)" }) });
  assert.equal(result.native, false);
  assert.ok(result.payload.system[0].text.startsWith("x-anthropic-billing-header:"));
});
test("CC betas follow body features instead of the old unconditional list", () => {
  const payload = prepare(cc()).payload;
  const normal = claudeBetas(payload, null, []).split(",");
  assert.ok(normal.includes("oauth-2025-04-20"));
  assert.ok(normal.includes("extended-cache-ttl-2025-04-11"));
  assert.ok(!normal.includes("fast-mode-2026-02-01"));
  assert.ok(!normal.includes("structured-outputs-2025-12-15"));
  const fast = claudeBetas({ ...payload, speed: "fast" }, null, []);
  assert.ok(fast.includes("fast-mode-2026-02-01"));
});
test("Claude Responses conversion retains system and explicit cache settings", () => {
  const converted = responsesToClaude({
    model: "claude-sonnet-4-6", instructions: system, input: "Hi",
    prompt_cache_options: { mode: "explicit" }, reasoning: { effort: "high" },
  }).payload;
  assert.equal(converted.prompt_cache_options.mode, "explicit");
  assert.ok(prepare(converted).body.includes(system));
});

test("CC legacy bare aliases use the matching dated policy, not a newer model", () => {
  const result = cc({ model: "claude-opus-4", reasoning_effort: "high" });
  assert.equal(result.thinking.type, "enabled");
  assert.equal(result.thinking.budget_tokens, 24576);
});
test("CC derived sessions normalize Relay authentication style and separate API keys", () => {
  const payload = cc();
  const bearer = prepare(payload, { sourceHeaders: new Headers({ authorization: "Bearer synthetic-key-a" }) });
  const xKey = prepare(payload, { sourceHeaders: new Headers({ "x-api-key": "synthetic-key-a" }) });
  const other = prepare(payload, { sourceHeaders: new Headers({ "x-api-key": "synthetic-key-b" }) });
  assert.equal(bearer.sessionId, xKey.sessionId);
  assert.notEqual(xKey.sessionId, other.sessionId);
});

test("Claude OAI compatibility preserves sequential tools and structured-output instructions", () => {
  const payload = cc({ parallel_tool_calls: false, tools: [{
    type: "function", function: { name: "lookup", parameters: { type: "object", properties: {} } },
  }], response_format: { type: "json_schema", json_schema: {
    name: "answer", schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
  } } });
  assert.deepEqual(payload.tool_choice, { type: "auto", disable_parallel_tool_use: true });
  const wire = prepare(payload);
  assert.ok(wire.body.includes("JSON Schema:"));
  assert.ok(wire.body.includes("Schema Name: answer"));
  assert.ok(wire.body.includes(system));
});
test("Claude Responses forwards parallel tool control and text.format", () => {
  const payload = responsesToClaude({ model: "claude-sonnet-4-6", input: "Hi", parallel_tool_calls: false,
    tools: [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }],
    text: { format: { type: "json_schema", name: "answer", schema: { type: "object" } } },
  }).payload;
  assert.equal(payload.tool_choice.disable_parallel_tool_use, true);
  assert.ok(prepare(payload).body.includes("Schema Name: answer"));
});
test("CC cache pool: main turns keep 1h while probes, title helpers and subagents use 5m", () => {
  const titleHelper = cc({ messages: [
    { role: "system", content: "Return a short title for this coding session." },
    { role: "user", content: "Hello" }],
    output_config: { format: { type: "json_schema", schema: { properties: { title: { type: "string" } } } } } });
  const invocations = [
    ["main", cc(), new Headers()],
    ["probe", { model: "claude-sonnet-4-5", max_tokens: 1, messages: [{ role: "user", content: "quota" }] }, new Headers()],
    ["title", titleHelper, new Headers()],
    ["subagent", cc(), new Headers({ "x-claude-code-agent-id": "agent-1" })],
  ];
  for (const [name, payload, headers] of invocations) {
    const result = prepare(payload, { sourceHeaders: headers });
    const ttls = cacheControls(result.payload).map((control) => control.ttl);
    if (name === "main") assert.ok(ttls.length > 0 && ttls.every((ttl) => ttl === "1h"), name);
    else assert.ok(ttls.length > 0 && ttls.every((ttl) => ttl === undefined), name + " must stay on the 5m pool");
    // CPA describes the OAuth main lane even when its markers use a shorter TTL.
    assert.equal(claudeBetas(result.payload, null, [], headers).split(",").includes("extended-cache-ttl-2025-04-11"),
      name === "main", name);
  }
});
test("CC cache pool: a subagent that asks for 1h keeps it", () => {
  const payload = cc();
  payload.system[0] = { ...payload.system[0], cache_control: { type: "ephemeral", ttl: "1h" } };
  const result = prepare(payload, { sourceHeaders: new Headers({ "x-claude-code-agent-id": "agent-1" }) });
  assert.ok(cacheControls(result.payload).every((control) => control.ttl === "1h"));
});
test("CC native detection accepts the background lane and a stripped UA suffix", () => {
  const sessionId = "30000000-0000-4000-8000-000000000003";
  const payload = () => ({ model: "claude-sonnet-4-6", system: "S", max_tokens: 10,
    metadata: { user_id: JSON.stringify({ device_id: "ef".repeat(32), account_uuid: accountId, session_id: sessionId }) },
    messages: [{ role: "user", content: "Hi" }] });
  const native = (overrides) => prepare(payload(), { sourceHeaders: new Headers({
    "user-agent": "claude-cli/2.1.332 (external, cli)", "x-app": "cli",
    "anthropic-beta": "claude-code-20250219", ...overrides }) }).native;
  assert.equal(native({}), true);
  assert.equal(native({ "x-app": "cli-bg" }), true, "the subagent lane must stay native");
  assert.equal(native({ "user-agent": "claude-cli/2.1.280" }), true, "a stripped entrypoint is still the CLI");
  assert.equal(native({ "user-agent": "claude-cli/2.1.280 (external, sdk-py)" }), false);
  assert.equal(native({ "x-app": "web" }), false);
  assert.equal(native({ "anthropic-beta": "" }), false);
});

// Shapes captured from a real Claude Code 2.1.332 (interactive `cli` and `claude -p` `sdk-cli`).
// The CLI puts its own <system-reminder> block ahead of the user's text, and the build hash is
// taken over the user's first text block, so "say ok" hashes to 9a2 and the reminder would not.
const SDK_IDENTITY = "You are a Claude agent, built on Anthropic's Claude Agent SDK.";
const CLI_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";
function realCliPayload({ entrypoint, turnOrigin, identity, version = "2.1.332", hash = "9a2" }) {
  return {
    model: "claude-opus-5-5", max_tokens: 128000, stream: true,
    system: [
      { type: "text", text: `x-anthropic-billing-header: cc_version=${version}.${hash}; cc_entrypoint=${entrypoint}; cch=00000; cc_turn_origin=${turnOrigin}; cc_prompt_index=1; cc_turn_index=1;` },
      { type: "text", text: identity },
      { type: "text", text: "Caller system prompt", cache_control: { type: "ephemeral", ttl: "1h" } },
    ],
    messages: [{ role: "user", content: [
      { type: "text", text: "<system-reminder>\nAttribution for git commits</system-reminder>" },
      { type: "text", text: "say ok" },
    ] }],
    metadata: { user_id: JSON.stringify({ device_id: "ef".repeat(32), account_uuid: accountId, session_id: "30000000-0000-4000-8000-000000000004" }) },
  };
}
function nativeHeaders(entrypoint, version = "2.1.332") {
  return new Headers({ "user-agent": `claude-cli/${version} (external, ${entrypoint})`, "x-app": "cli", "anthropic-beta": "claude-code-20250219" });
}
test("CC native build hash: the client's value is kept, and recomputed over the first text block when the version differs", () => {
  const same = prepare(realCliPayload({ entrypoint: "cli", turnOrigin: "human", identity: CLI_IDENTITY }), { sourceHeaders: nativeHeaders("cli") });
  assert.equal(same.native, true);
  assert.match(same.payload.system[0].text, /cc_version=2\.1\.332\.9a2;/, "a hash the client computed for Relay's own version is not recomputed");
  // A hash that is only reproducible by the real rule (first text block, reminder skipped) must survive.
  const other = prepare(realCliPayload({ entrypoint: "cli", turnOrigin: "human", identity: CLI_IDENTITY, version: "2.1.300", hash: "zzz" }),
    { sourceHeaders: nativeHeaders("cli", "2.1.300") });
  // Relay states 2.1.332, so the hash is recomputed: over "say ok", not over the reminder block.
  assert.match(other.payload.system[0].text, /cc_version=2\.1\.332\.9a2;/);
  assert.doesNotMatch(other.payload.system[0].text, /cc_version=2\.1\.332\.7b8;/);
});
test("CC native non-cli caller leaves as the interactive CLI in entrypoint, turn origin and identity together", () => {
  for (const entrypoint of ["sdk-cli", "sdk-ts", "claude-vscode"]) {
    const identity = entrypoint.startsWith("sdk") ? SDK_IDENTITY : CLI_IDENTITY;
    const result = prepare(realCliPayload({ entrypoint, turnOrigin: entrypoint.startsWith("sdk") ? "sdk" : "human", identity }),
      { sourceHeaders: nativeHeaders(entrypoint) });
    assert.equal(result.native, true, entrypoint);
    const billing = result.payload.system[0].text;
    assert.match(billing, /cc_entrypoint=cli;/, entrypoint);
    assert.match(billing, /cc_turn_origin=human;/, entrypoint);
    assert.doesNotMatch(billing, /cc_turn_origin=sdk;/, entrypoint);
    assert.equal(result.payload.system[1].text, CLI_IDENTITY, entrypoint);
    assert.equal(result.payload.system[2].text, "Caller system prompt", "the caller's own system text is untouched");
    assert.match(billing, /cc_prompt_index=1; cc_turn_index=1;/, "other billing fields stay");
  }
  const variant = realCliPayload({ entrypoint: "sdk-cli", turnOrigin: "sdk", identity: "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK." });
  assert.equal(prepare(variant, { sourceHeaders: nativeHeaders("sdk-cli") }).payload.system[1].text, CLI_IDENTITY);
});
test("CC native interactive cli request is left as the client sent it", () => {
  const original = realCliPayload({ entrypoint: "cli", turnOrigin: "human", identity: CLI_IDENTITY });
  const result = prepare(structuredClone(original), { sourceHeaders: nativeHeaders("cli") });
  assert.deepEqual(result.payload.system.slice(1), original.system.slice(1));
  assert.match(result.payload.system[0].text, /cc_entrypoint=cli; cch=[0-9a-f]{5}; cc_turn_origin=human; cc_prompt_index=1; cc_turn_index=1;/);
});

test("Claude OAuth betas match CPA 49290bd's captured 2.1.351/354 feature order", () => {
  // Independent wire expectation from CPA's claude_executor_cli_2321_test.go.
  const expected = "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,"
    + "context-management-2025-06-27,prompt-caching-scope-2026-01-05,per-turn-control-2026-07-01,"
    + "mid-conversation-tool-changes-2026-07-01,inline-tools-2026-09-15,advisor-tool-2026-03-01,"
    + "tool-provenance-2026-10-26,thinking-token-count-2026-05-13,advanced-tool-use-2025-11-20,"
    + "mid-conversation-system-clear-at-2026-08-21,effort-2025-11-24,dangerous-tool-use-2026-09-03,"
    + "thinking-binding-controls-2026-08-01,thinking-display-updates-2026-08-18,afk-mode-2026-01-31,"
    + "extended-cache-ttl-2025-04-11,cache-diagnosis-2026-04-07,message-threads-2026-08-12";
  for (const model of ["claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]) {
    const body = { model, max_tokens: 128000, thinking: { type: "adaptive", display: "updates" },
      messages: [{ role: "user", content: "say ok" }, { role: "system", content: [
        { type: "tool_addition", tool: { type: "tool_definition", definition: { name: "lookup" } } },
      ] }], tools: [{ name: "Read" }, { name: "lookup", defer_loading: true }, { type: "advisor_20260301", name: "advisor" }],
      safeguards: { type: "dangerous_tool_use" }, thread: { type: "create" }, diagnostics: { previous_message_id: null } };
    const want = model === "claude-haiku-5-5" ? expected.replace("claude-code-20250219,", "")
      .replace("prompt-caching-scope-2026-01-05,", "prompt-caching-scope-2026-01-05,claude-code-20250219,") : expected;
    assert.equal(claudeBetas(body, "afk-mode-2026-01-31,unknown-future-2099-01-01", []), want, model);
  }
  const probe = { model: "claude-haiku-4-5-20251001", max_tokens: 1, messages: [{ role: "user", content: "quota" }] };
  assert.equal(claudeBetas(prepare(probe).payload, null, []),
    "oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05");
});

test("Claude preserved-thinking replay defaults binding only on supported model modes", () => {
  const history = [{ role: "user", content: "Question" }, { role: "assistant", content: [
    { type: "thinking", thinking: "Historical reasoning", signature: "EgE=" }, { type: "text", text: "Answer" },
  ] }, { role: "user", content: "Continue" }];
  for (const [model, mode, expected] of [
    ["claude-opus-5-5", "adaptive", true], ["claude-opus-5-5", "enabled", true],
    ["claude-sonnet-5-5", "enabled", false], ["claude-opus-5-6", "enabled", false],
    ["claude-sonnet-5-6", "adaptive", true], ["claude-haiku-5-5", "between_tools", false],
    ["claude-opus-4-6", "adaptive", false],
  ]) {
    const result = prepare({ model, max_tokens: 8192, thinking: { type: mode }, messages: history }).payload;
    assert.equal(result.thinking.block_binding?.prefix_mismatch_behavior, expected ? "drop_block" : undefined, model + ":" + mode);
    assert.deepEqual(result.messages.find((m) => m.role === "assistant").content, history[1].content);
  }
  const original = { model: "claude-sonnet-5-6", max_tokens: 8192, messages: history };
  assert.deepEqual(prepare(original).payload.thinking, { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
  original.thinking = { type: "adaptive", block_binding: { prefix_mismatch_behavior: "error", extra: "caller" } };
  assert.deepEqual(prepare(original).payload.thinking.block_binding, original.thinking.block_binding);
});

test("Claude injects context edits only on the official upstream and preserves caller edits elsewhere", () => {
  const original = { model: "claude-sonnet-5-6", thinking: { type: "adaptive" }, messages: [{ role: "user", content: "Question" }] };
  assert.ok(prepare(original).payload.context_management);
  for (const baseUrl of ["https://gateway.example.invalid", "https://api.anthropic.com:8443", "https://user@api.anthropic.com"]) {
    assert.equal(prepare(original, { baseUrl }).payload.context_management, undefined, baseUrl);
    const edits = { edits: [] };
    assert.deepEqual(prepare({ ...original, context_management: edits }, { baseUrl }).payload.context_management, edits);
  }
});
