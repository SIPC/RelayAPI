import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
    if (specifier.startsWith("@/")) return nextResolve(new URL(specifier.slice(2) + ".ts", root).href, context);
    return nextResolve(specifier, context);
  },
});
const { createCachingLookup } = await import("../src/server/net/dns.ts");
const { proxiedFetch } = await import("../src/server/net/proxy.ts");

const A = { address: "160.79.104.10", family: 4 };
const B = { address: "160.79.104.11", family: 4 };
const dnsError = (code) => Object.assign(new Error("getaddrinfo " + code), { code });

function harness(replies, options = {}) {
  const clock = { t: 0 };
  const calls = [];
  const resolve = async (hostname) => {
    calls.push(hostname);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply;
  };
  const lookup = createCachingLookup({ resolve, now: () => clock.t, ttlMs: 1000, staleMs: 10_000, failureBackoffMs: 500, ...options });
  const ask = (hostname = "api.anthropic.com", lookupOptions = { all: true }) =>
    new Promise((done) => lookup(hostname, lookupOptions, (error, address, family) => done({ error, address, family })));
  return { clock, calls, ask };
}

test("a fresh answer is reused without asking the resolver again", async () => {
  const h = harness([[A], [B]]);
  assert.deepEqual((await h.ask()).address, [A]);
  h.clock.t = 999;
  assert.deepEqual((await h.ask()).address, [A]);
  assert.equal(h.calls.length, 1);
  h.clock.t = 1001;
  assert.deepEqual((await h.ask()).address, [B]);
  assert.equal(h.calls.length, 2);
});

test("a temporary resolver failure serves the last answer and backs off", async () => {
  const h = harness([[A], dnsError("EAI_AGAIN"), [B]]);
  await h.ask();
  h.clock.t = 2000;
  const stale = await h.ask();
  assert.equal(stale.error, null);
  assert.deepEqual(stale.address, [A]);
  h.clock.t = 2400;
  await h.ask();
  assert.equal(h.calls.length, 2, "no new resolver call during the failure backoff");
  h.clock.t = 2501;
  assert.deepEqual((await h.ask()).address, [B]);
});

test("the single-address form returns the first stale address", async () => {
  const h = harness([[A, B], dnsError("EAI_AGAIN")]);
  await h.ask("api.anthropic.com", {});
  h.clock.t = 2000;
  const stale = await h.ask("api.anthropic.com", {});
  assert.equal(stale.address, A.address);
  assert.equal(stale.family, 4);
});

test("failures without a usable cache entry still reach the caller", async () => {
  const cold = harness([dnsError("EAI_AGAIN")]);
  assert.equal((await cold.ask()).error.code, "EAI_AGAIN");

  const expired = harness([[A], dnsError("EAI_AGAIN")]);
  await expired.ask();
  expired.clock.t = 10_001;
  assert.equal((await expired.ask()).error.code, "EAI_AGAIN", "entries older than staleMs are not served");
});

test("ENOTFOUND is an answer, not a transient failure, and is never served stale", async () => {
  const h = harness([[A], dnsError("ENOTFOUND")]);
  await h.ask();
  h.clock.t = 2000;
  assert.equal((await h.ask()).error.code, "ENOTFOUND");
});

test("concurrent lookups share one resolver call and a refresh does not block callers that have an answer", async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const clock = { t: 0 };
  let calls = 0;
  const lookup = createCachingLookup({
    now: () => clock.t, ttlMs: 1000, staleMs: 10_000,
    resolve: async () => { calls++; if (calls > 1) await gate; return [A]; },
  });
  const ask = () => new Promise((done) => lookup("api.anthropic.com", { all: true }, (e, a) => done(a)));
  const cold = await Promise.all([ask(), ask(), ask()]);
  assert.equal(calls, 1);
  assert.deepEqual(cold, [[A], [A], [A]]);
  clock.t = 2000;
  const first = ask(); // starts the slow refresh
  assert.deepEqual(await ask(), [A], "second caller gets the stale entry instead of waiting");
  assert.equal(calls, 2);
  release();
  assert.deepEqual(await first, [A]);
});

// proxiedFetch with no proxy retries a DNS or connect-timeout failure once.
function stubFetch(t, outcomes) {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url, init });
    const outcome = outcomes.shift();
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  t.after(() => { globalThis.fetch = original; });
  return seen;
}
const fetchFailed = (code) => Object.assign(new TypeError("fetch failed"), { cause: { code, syscall: code === "EAI_AGAIN" ? "getaddrinfo" : undefined } });

for (const code of ["EAI_AGAIN", "ETIMEDOUT"]) {
  test(`proxiedFetch retries once after ${code} and returns the second response`, async (t) => {
    const seen = stubFetch(t, [fetchFailed(code), new Response("ok")]);
    const response = await proxiedFetch("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" }, null);
    assert.equal(await response.text(), "ok");
    assert.equal(seen.length, 2);
    assert.equal(seen[1].init.body, "{}");
  });
}

test("proxiedFetch can replay a JSON Blob after a DNS failure", async (t) => {
  const seen = stubFetch(t, [fetchFailed("EAI_AGAIN"), new Response("ok")]);
  const body = new Blob(['{"text":"', '你好', '"}'], { type: "application/json" });
  await proxiedFetch("https://x.test/", { method: "POST", body }, null);
  assert.equal(seen.length, 2);
  for (const { init } of seen) assert.equal(await init.body.text(), '{"text":"你好"}');
});

test("proxiedFetch gives up after the single retry", async (t) => {
  const seen = stubFetch(t, [fetchFailed("EAI_AGAIN"), fetchFailed("EAI_AGAIN"), new Response("never")]);
  await assert.rejects(proxiedFetch("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" }, null), (e) => e.cause.code === "EAI_AGAIN");
  assert.equal(seen.length, 2);
});

test("proxiedFetch does not retry errors that may have reached the upstream", async (t) => {
  for (const cause of [{ code: "UND_ERR_SOCKET" }, { code: "ECONNRESET" }, { code: "UND_ERR_CONNECT_TIMEOUT" }]) {
    const seen = stubFetch(t, [Object.assign(new TypeError("fetch failed"), { cause }), new Response("never")]);
    await assert.rejects(proxiedFetch("https://api.anthropic.com/v1/messages", { method: "POST", body: "{}" }, null));
    assert.equal(seen.length, 1, cause.code);
  }
});

test("proxiedFetch does not retry a canceled request or a body that cannot be replayed", async (t) => {
  const aborted = new AbortController();
  aborted.abort();
  let seen = stubFetch(t, [fetchFailed("EAI_AGAIN"), new Response("never")]);
  await assert.rejects(proxiedFetch("https://x.test/", { method: "POST", body: "{}", signal: aborted.signal }, null));
  assert.equal(seen.length, 1);

  seen = stubFetch(t, [fetchFailed("EAI_AGAIN"), new Response("never")]);
  const body = new ReadableStream({ start(c) { c.close(); } });
  await assert.rejects(proxiedFetch("https://x.test/", { method: "POST", body, duplex: "half" }, null));
  assert.equal(seen.length, 1);
});
