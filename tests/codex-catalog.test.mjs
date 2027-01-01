import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
    if (specifier.startsWith("@/")) return nextResolve(new URL(`${specifier.slice(2)}.ts`, root).href, context);
    return nextResolve(specifier, context);
  },
});

const catalog = await import("../src/server/codex/clientCatalog.ts");
const ua = await import("../src/server/codex/userAgent.ts");

test("Codex client catalog exposes CPA effort-update capability", () => {
  assert.equal(catalog.codexSupportsConfigurationUpdate("gpt-6.3-astra"), true);
  assert.equal(catalog.codexSupportsConfigurationUpdate("gpt-5.5"), false);
  assert.equal(catalog.codexSupportsConfigurationUpdate("unknown-model"), false);
});

test("configuration updates retain supported Codex timeline and normalize each effort", () => {
  const payload = {
    reasoning: { effort: "auto", summary: "auto", other: 7 },
    input: [
      { type: "configuration_update", reasoning: { effort: " LOW " } },
      { role: "user", content: "first" },
      { type: "configuration_update", reasoning: { effort: "none" } },
    ],
  };
  catalog.normalizeCodexConfigurationUpdates(payload, { model: "gpt-6.3-astra" });
  assert.equal(payload.reasoning.effort, "medium");
  assert.equal(payload.reasoning.summary, "auto");
  assert.equal(payload.reasoning.other, 7);
  assert.equal(payload.input[0].reasoning.effort, "low");
  assert.equal(payload.input[2].reasoning.effort, "low");
});

test("unsupported, unknown, and SIWC routes collapse asymmetric history", () => {
  for (const options of [
    { model: "gpt-5.5" },
    { model: "not-in-catalog" },
    { model: "gpt-6.3-astra", siwc: true },
  ]) {
    const payload = {
      reasoning: { effort: "high", summary: "auto", other: 7 },
      input: [
        { role: "user", content: "first" },
        { type: "configuration_update", reasoning: { effort: "low" } },
        { type: "configuration_update", reasoning: { effort: 42 } },
        { type: "configuration_update", tools: [] },
        { type: "configuration_update", reasoning: { effort: "  " } },
        { type: "configuration_update", reasoning: { effort: " HIGH " } },
        { role: "user", content: "last" },
      ],
    };
    catalog.normalizeCodexConfigurationUpdates(payload, options);
    assert.equal(payload.reasoning.effort, "high");
    assert.equal(payload.reasoning.summary, "auto");
    assert.equal(payload.reasoning.other, 7);
    assert.deepEqual(payload.input, [
      { role: "user", content: "first" },
      { role: "user", content: "last" },
    ]);
  }
});

test("supported Codex rejects an invalid effort instead of clamping it", () => {
  assert.throws(
    () => catalog.normalizeCodexConfigurationUpdates({ input: [{ type: "configuration_update", reasoning: { effort: "bogus" } }] }, { model: "gpt-6.3-astra" }),
    /not supported for gpt-6.3-astra/,
  );
});

test("supported Codex preserves asymmetric efforts, opaque values and caller objects", () => {
  const source = { reasoning: { effort: "xhigh", summary: "auto" }, input: [
    { type: "configuration_update", reasoning: { effort: "low", other: 3 }, text: { verbosity: "low" } },
    { role: "user", content: "first" },
    { type: "configuration_update", reasoning: { effort: "HIGH" } },
    ...[null, 42, false, {}, "  "].map(effort => ({ type: "configuration_update", reasoning: { effort } })),
  ] };
  const before = structuredClone(source);
  const payload = { ...source };
  catalog.normalizeCodexConfigurationUpdates(payload, { model: "gpt-6.1-sol" });
  assert.deepEqual(payload, before);
  assert.deepEqual(source, before);
  const normalized = { ...source, input: [...source.input, { type: "configuration_update", reasoning: { effort: "none", summary: "detailed" } }] };
  catalog.normalizeCodexConfigurationUpdates(normalized, { model: "gpt-6.1-sol" });
  assert.equal(normalized.reasoning.effort, "xhigh");
  assert.deepEqual(normalized.input.at(-1).reasoning, { effort: "low", summary: "detailed" });
  assert.deepEqual(source, before);
});

test("normalization does not grant Codex update behavior to other provider routes", () => {
  for (const provider of ["openai", "claude", "gemini", "xai"]) {
    const payload = { reasoning: { effort: "none" }, input: [{ type: "configuration_update", reasoning: { effort: "bogus" } }] };
    const before = structuredClone(payload);
    assert.equal(catalog.codexSupportsConfigurationUpdate("gpt-6.1-sol", provider), false);
    catalog.normalizeCodexConfigurationUpdates(payload, { model: "gpt-6.1-sol", provider });
    assert.deepEqual(payload, before);
  }
});

test("collapse boundaries follow CPA: whole updates removed, no unrelated pruning or invented effort", () => {
  for (const siwc of [false, true]) {
    for (const effort of ["none", "auto", "arbitrary-level"]) {
      const payload = { input: [{ type: "configuration_update", reasoning: { effort }, tools: [] }] };
      catalog.normalizeCodexConfigurationUpdates(payload, { model: "unknown", siwc });
      assert.deepEqual(payload, { reasoning: { effort }, input: [] });
    }
    const payload = { reasoning: { summary: "auto", other: {} }, input: [
      null, {}, { role: "user", content: [] },
      { type: "configuration_update", reasoning: { effort: null }, text: { verbosity: "low" } },
      { type: "configuration_update", reasoning: { effort: 42 } },
      { type: "configuration_update", reasoning: { effort: "  " } },
    ] };
    catalog.normalizeCodexConfigurationUpdates(payload, { model: "unknown", siwc });
    assert.deepEqual(payload, { reasoning: { summary: "auto", other: {} }, input: [null, {}, { role: "user", content: [] }] });
    for (const input of [undefined, "hello", { type: "configuration_update", reasoning: { effort: "high" } }]) {
      const notArray = { input, reasoning: { summary: "auto" } };
      const before = structuredClone(notArray);
      catalog.normalizeCodexConfigurationUpdates(notArray, { model: "unknown", siwc });
      assert.deepEqual(notArray, before);
    }
  }
});

test("resolved suffix overrides collapsed update but does not overwrite a supported timeline", () => {
  for (const options of [{ model: "gpt-5.5" }, { model: "gpt-6.1-sol", siwc: true }, { model: "gpt-6.1-sol" }]) {
    const payload = { reasoning: { effort: "xhigh", summary: "auto" }, input: [
      { type: "configuration_update", reasoning: { effort: "low" } },
      { role: "user", content: "test" },
    ] };
    catalog.normalizeCodexConfigurationUpdates(payload, { ...options, keepTopLevelEffort: true });
    assert.deepEqual(payload.reasoning, { effort: "xhigh", summary: "auto" });
    assert.equal(payload.input.length, options.model === "gpt-6.1-sol" && !options.siwc ? 2 : 1);
  }
});

test("the current translated updates are authoritative, not a stale source copy", () => {
  const source = { reasoning: { effort: "medium" }, input: [
    { type: "configuration_update", reasoning: { effort: "low" } },
    { role: "user", content: "test" },
  ] };
  const deleted = { ...source, input: source.input.slice(1) };
  const rewritten = { ...source, input: [{ ...source.input[0], reasoning: { effort: "high" } }, source.input[1]] };
  catalog.normalizeCodexConfigurationUpdates(deleted, { model: "unknown" });
  catalog.normalizeCodexConfigurationUpdates(rewritten, { model: "unknown" });
  assert.equal(deleted.reasoning.effort, "medium");
  assert.equal(rewritten.reasoning.effort, "high");
  assert.equal(source.input[0].reasoning.effort, "low");
});

function validModel(slug, effortUpdate = true) {
  return {
    slug,
    display_name: slug,
    description: "test",
    base_instructions: "test",
    minimal_client_version: "0.1.0",
    visibility: "list",
    default_reasoning_level: "low",
    context_window: 1,
    max_context_window: 1,
    priority: 0,
    supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
    supports_reasoning_effort_updates: effortUpdate,
  };
}

test("catalog parser validates required fields and rejects duplicates", () => {
  const parsed = catalog.parseCodexClientCatalog({ models: [validModel("one")] });
  assert.equal(parsed.get("one").supportsConfigurationUpdate, true);
  assert.throws(() => catalog.parseCodexClientCatalog({ models: [validModel("one"), validModel("one")] }), /Duplicate/);
  const invalid = validModel("bad");
  invalid.default_reasoning_level = "medium";
  assert.throws(() => catalog.parseCodexClientCatalog({ models: [invalid] }), /default reasoning level/);
  for (const candidate of [null, {}, { models: [] }, { models: [null] }]) {
    assert.throws(() => catalog.parseCodexClientCatalog(candidate));
  }
  for (const changes of [
    { slug: " " }, { display_name: "" }, { description: 3 }, { base_instructions: null },
    { minimal_client_version: "" }, { visibility: "" }, { default_reasoning_level: "" },
    { context_window: 0 }, { max_context_window: 0 }, { context_window: 2 },
    { priority: -1 }, { priority: 0.5 }, { priority: "0" },
    { supported_reasoning_levels: [] }, { supported_reasoning_levels: [null] },
    { supported_reasoning_levels: [{ effort: " " }] },
    { supported_reasoning_levels: [{ effort: "low" }, { effort: "low" }] },
    { supports_reasoning_effort_updates: "true" },
  ]) {
    assert.throws(() => catalog.parseCodexClientCatalog({ models: [{ ...validModel("bad"), ...changes }] }), JSON.stringify(changes));
  }
  const missing = validModel("missing");
  delete missing.supports_reasoning_effort_updates;
  missing.support_configuration_update = true;
  assert.equal(catalog.parseCodexClientCatalog({ models: [missing] }).get("missing").supportsConfigurationUpdate, false);
});

test("catalog refresh replaces the full snapshot, retains last good data after validation failure, and coalesces", async () => {
  const catalog = await import("../src/server/codex/clientCatalog.ts?publication");
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ models: [validModel("replacement")] });
  };
  try {
    const first = await catalog.refreshCodexClientCatalog();
    assert.equal(first.count, 1);
    assert.equal(catalog.codexClientModelCapabilities("replacement").supportsConfigurationUpdate, true);
    assert.equal(catalog.codexClientModelCapabilities("gpt-6.3-astra"), undefined);

    globalThis.fetch = async () => {
      calls++;
      return Response.json({ models: [{ slug: "invalid" }] });
    };
    const [failedA, failedB] = await Promise.all([
      catalog.refreshCodexClientCatalog(),
      catalog.refreshCodexClientCatalog(),
    ]);
    assert.equal(failedA, null);
    assert.equal(failedB, null);
    assert.equal(catalog.codexClientModelCapabilities("replacement").supportsConfigurationUpdate, true);
    assert.equal(calls, 3); // one successful mirror, then two invalid mirrors shared by both callers
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("refresh coalesces a successful in-flight request and publishes revocations atomically", async (t) => {
  const catalog = await import("../src/server/codex/clientCatalog.ts?coalescing");
  const ready = Promise.withResolvers();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return ready.promise;
  });
  const first = catalog.refreshCodexClientCatalog();
  const second = catalog.refreshCodexClientCatalog();
  assert.equal(first, second);
  assert.equal(calls, 1);
  assert.equal(catalog.codexSupportsConfigurationUpdate("gpt-6.1-sol"), true);
  ready.resolve(Response.json({ models: [validModel("gpt-6.1-sol", false), validModel("new-model")] }));
  await first;
  assert.equal(catalog.codexSupportsConfigurationUpdate("gpt-6.1-sol"), false);
  assert.equal(catalog.codexSupportsConfigurationUpdate("new-model"), true);
  assert.equal(catalog.codexSupportsConfigurationUpdate("gpt-6.3-astra"), false);
  const copy = catalog.codexClientModelCapabilities("NEW-MODEL");
  assert.equal(copy.supportsConfigurationUpdate, false); // exact upstream slug is required
  copy.thinkingLevels.push("bogus");
  assert.deepEqual(catalog.codexClientModelCapabilities("new-model").thinkingLevels, ["low", "high"]);
});

test("invalid first mirror falls through; transport and oversized candidates preserve the snapshot", async (t) => {
  const catalog = await import("../src/server/codex/clientCatalog.ts?mirrors");
  const seen = [];
  t.mock.method(globalThis, "fetch", async url => {
    seen.push(url);
    return seen.length === 1 ? Response.json({ models: [{ slug: "partial" }] }) : Response.json({ models: [validModel("mirror-model")] });
  });
  const result = await catalog.refreshCodexClientCatalog();
  assert.equal(result.source, "https://models.router-for.me/codex_client_models.json");
  assert.equal(seen.length, 2);
  assert.equal(catalog.codexClientModelCapabilities("partial"), undefined);
  t.mock.method(globalThis, "fetch", async () => { throw new Error("synthetic offline"); });
  assert.equal(await catalog.refreshCodexClientCatalog(), null);
  assert.equal(catalog.codexSupportsConfigurationUpdate("mirror-model"), true);
  let cancelled = 0;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array((8 << 20) + 1)); },
    cancel() { cancelled++; },
  })));
  assert.equal(await catalog.refreshCodexClientCatalog(), null);
  assert.equal(cancelled, 2);
  assert.equal(catalog.codexSupportsConfigurationUpdate("mirror-model"), true);
});

test("startup refresh is immediate, nonblocking and repeats every three hours on an unref timer", { timeout: 5000 }, async (t) => {
  const catalog = await import("../src/server/codex/clientCatalog.ts?startup");
  const exports = ["installCachingDns", "initializeWebAccessKey", "startCodexCredentialRefreshScheduler", "startClaudeCredentialRefreshScheduler", "startClaudeQuotaScheduler", "startDubiasScheduler", "startCodexUpgradeServer", "getAdminOverviewStats"];
  const stubs = `data:text/javascript,${encodeURIComponent(exports.map(name => `export async function ${name}() {}`).join("\n"))}`;
  const hook = registerHooks({ resolve(specifier, context, nextResolve) {
    if (context.parentURL?.includes("/instrumentation.ts") && specifier.startsWith("./src/server/")) {
      if (specifier.endsWith("/clientCatalog")) return nextResolve(new URL("../src/server/codex/clientCatalog.ts?startup", import.meta.url).href, context);
      return { url: stubs, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  } });
  const previousRuntime = process.env.NEXT_RUNTIME;
  process.env.NEXT_RUNTIME = "nodejs";
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const initial = Promise.withResolvers();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return calls === 1 ? initial.promise : Response.json({ models: [validModel("startup-model")] });
  });
  const timers = [];
  t.mock.method(globalThis, "setInterval", (callback, ms) => {
    const timer = { callback, ms, unreferenced: false, unref() { this.unreferenced = true; } };
    timers.push(timer);
    return timer;
  });
  t.mock.method(globalThis, "setTimeout", () => ({ unref() {} }));
  try {
    const { register } = await import("../instrumentation.ts?startup");
    await register(); // first catalog response is deliberately still unresolved
    assert.equal(calls, 1);
    assert.equal(timers.length, 1);
    assert.equal(timers[0].ms, 3 * 60 * 60 * 1000);
    assert.equal(timers[0].unreferenced, true);
    now += 500; // a slow first fetch must not defer the next refresh to six hours
    initial.resolve(Response.json({ models: [validModel("startup-model")] }));
    await catalog.ensureCodexClientCatalog();
    await catalog.ensureCodexClientCatalog();
    assert.equal(calls, 1);
    now = 1000 + 3 * 60 * 60 * 1000;
    timers[0].callback();
    await catalog.ensureCodexClientCatalog();
    assert.equal(calls, 2);
  } finally {
    hook.deregister();
    if (previousRuntime === undefined) delete process.env.NEXT_RUNTIME;
    else process.env.NEXT_RUNTIME = previousRuntime;
  }
});

test("native Codex User-Agent matching preserves built-ins and product boundaries", () => {
  for (const product of ["codex-desktop", "Codex Desktop", "codex-rs", "codex_cli_rs", "codex-tui", "codex_exec", "codex-acp", "codex_acp"]) {
    assert.equal(ua.isCodexClientUserAgent(`wrapper ${product}/0.177.1`), true, product);
  }
  assert.equal(ua.isCodexClientUserAgent("unrelated-client/1.0"), false);
  assert.equal(ua.isCodexClientUserAgent("orca_desktop/2", ["orca_desktop"]), true);
  assert.equal(ua.isCodexClientUserAgent("orca_desktop-helper", ["orca_desktop"]), false);
  assert.equal(ua.isCodexClientUserAgent("ORCA_DESKTOP helper", ["orca_desktop"]), true);
  assert.equal(ua.isCodexClientOriginator("orca_desktop/v2", ["orca_desktop"]), true);
});
