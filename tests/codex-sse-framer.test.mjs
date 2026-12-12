import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const projectRoot = new URL("../", import.meta.url);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "server-only") {
      return { url: "data:text/javascript,export {};", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      return nextResolve(new URL(specifier.slice(2) + ".ts", projectRoot).href, context);
    }
    return nextResolve(specifier, context);
  },
});
const { CodexResponsesSseFramer } = await import("../src/server/codex/sse.ts");

const event = (type, body) => "event: " + type + "\ndata: " + JSON.stringify({ type, ...body }) + "\n\n";
const usage = { input_tokens: 9, cache_write_tokens: 0, output_tokens: 3, total_tokens: 12 };
const stream = event("response.created", { response: { id: "r", output: [] } })
  + event("response.output_text.delta", { delta: "你好" })
  + event("response.completed", { response: { id: "r", status: "completed", usage, output: [{ type: "message" }] } });

function run(chunks) {
  const framer = new CodexResponsesSseFramer();
  const decoder = new TextDecoder();
  const frames = [];
  for (const chunk of chunks) frames.push(...framer.push(decoder.decode(chunk, { stream: true })));
  frames.push(...framer.flush());
  return frames.map((frame) => frame.frame.replace(/^\n+/, ""));
}
const split = (text, ...cuts) => {
  const bytes = Buffer.from(text);
  const edges = [0, ...cuts, bytes.length];
  return edges.slice(0, -1).map((start, i) => bytes.subarray(start, edges[i + 1]));
};

test("a data line cut right before a colon is forwarded intact, as in the reported cache_write_tokens case", () => {
  const completed = event("response.completed", { response: { id: "r", status: "completed", usage, output: [] } });
  const cut = completed.indexOf(':0,"output_tokens"');
  assert.equal(completed.slice(cut - 20, cut), '"cache_write_tokens"');
  const frames = run(split(completed, cut));
  assert.equal(frames.length, 1);
  assert.deepEqual(frames, run([Buffer.from(completed)]));
  for (const line of frames[0].split("\n")) assert.ok(line === "" || /^(event|data): /.test(line), "stray line: " + line);
  assert.equal(JSON.parse(frames[0].match(/^data: (.*)$/m)[1]).type, "response.completed");
});

test("every split position gives the same frames as the unsplit stream", () => {
  const expected = run([Buffer.from(stream)]);
  assert.equal(expected.length, 3);
  const bytes = Buffer.from(stream);
  for (let cut = 1; cut < bytes.length; cut++) {
    assert.deepEqual(run(split(stream, cut)), expected, "cut at byte " + cut);
  }
});

test("three-way splits, including cuts inside a multibyte character, give the same frames", () => {
  const expected = run([Buffer.from(stream)]);
  const length = Buffer.from(stream).length;
  for (let a = 1; a < length; a += 5) {
    for (let b = a + 1; b < length; b += 11) {
      assert.deepEqual(run(split(stream, a, b)), expected, "cuts " + a + "," + b);
    }
  }
});

test("a stream whose last event has no trailing blank line still delivers it", () => {
  const unterminated = stream.replace(/\n\n$/, "");
  const frames = run(split(unterminated, 40, 120));
  assert.equal(frames.length, 3);
  assert.ok(frames.at(-1).includes("response.completed"));
});
