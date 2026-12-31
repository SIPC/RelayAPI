import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { test } from "node:test";
import { brotliCompressSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";

const projectRoot = new URL("../", import.meta.url);
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {};", shortCircuit: true };
  if (specifier.startsWith("@/")) return nextResolve(new URL(specifier.slice(2) + ".ts", projectRoot).href, context);
  return nextResolve(specifier, context);
} });
const { claudeTransportFetch } = await import("../src/server/claude/transport.ts");
const official = "https://api.anthropic.com";
const payload = JSON.stringify({ model: "synthetic", messages: [{ role: "user", content: "中文 🧪" }] });
const headers = { "Content-Type": "application/json", Authorization: "Bearer synthetic", "User-Agent": "claude-cli/2.1.354",
  Accept: "application/json", "Accept-Encoding": "gzip, deflate, br, zstd", "Anthropic-Version": "2023-06-01",
  "X-Stainless-Os": "MacOS", "X-Stainless-Timeout": "600", "X-Client-Request-Id": "synthetic-id",
  "X-Relay-Transport-Untrusted": "must-not-leak" };

test("Claude bridge uses real helper, ordered HTTPS through SOCKS, and streaming Fetch semantics", { timeout: 30_000 }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-transport-test-"));
  const previousBinary = process.env.RELAY_CLAUDE_TRANSPORT_BINARY;
  const previousCa = process.env.SSL_CERT_FILE;
  const key = path.join(directory, "key.pem");
  const cert = path.join(directory, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=api.anthropic.com", "-addext", "subjectAltName=DNS:api.anthropic.com", "-keyout", key, "-out", cert], { stdio: "ignore" });
  process.env.SSL_CERT_FILE = cert;
  const sockets = new Set();
  const track = socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); socket.on("error", () => {}); };
  const captures = [];
  const targets = [];
  let streamClosed;
  const upstream = tls.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert), ALPNProtocols: ["http/1.1"] }, socket => {
    track(socket);
    let buffer = Buffer.alloc(0);
    socket.on("data", function read(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const lines = buffer.subarray(0, end).toString().split("\r\n");
      const length = Number(lines.find(line => /^content-length:/i.test(line))?.split(":")[1] || 0);
      if (buffer.length < end + 4 + length) return;
      socket.off("data", read);
      const body = buffer.subarray(end + 4, end + 4 + length).toString();
      captures.push({ lines, body, alpn: socket.alpnProtocol });
      const url = new URL(lines[0].split(" ")[1], official);
      const kind = url.searchParams.get("kind");
      if (kind === "stream") {
        streamClosed = once(socket, "close");
        socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n");
        const event = "data: first\n\n";
        socket.write(Buffer.byteLength(event).toString(16) + "\r\n" + event + "\r\n");
        return;
      }
      if (kind === "broken") {
        socket.write("HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort");
        socket.end();
        return;
      }
      const status = kind === "redirect" ? "307 Temporary Redirect" : kind === "error" ? "429 Too Many Requests" : "200 OK";
      const json = JSON.stringify({ result: "你好 🧪", path: url.pathname, body });
      const compress = { gzip: gzipSync, deflate: deflateSync, br: brotliCompressSync, zstd: zstdCompressSync }[kind];
      const encoded = compress ? compress(Buffer.from(json)) : Buffer.from(json);
      socket.end(Buffer.concat([Buffer.from(`HTTP/1.1 ${status}\r\nContent-Type: application/json\r\nContent-Length: ${encoded.length}\r\n${compress ? `Content-Encoding: ${kind}\r\n` : ""}${kind === "redirect" ? "Location: https://example.invalid/\r\n" : ""}\r\n`), encoded]));
    });
  });
  upstream.on("tlsClientError", () => {});
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  // The fixed upstream host is mapped only inside this synthetic SOCKS server.
  // No production endpoint override or real credentials are used.
  let connections = 0, drops = 0;
  const socks = net.createServer(socket => {
    track(socket);
    connections++;
    if (drops > 0) {
      drops--;
      socket.once("data", () => socket.destroy());
      return;
    }
    let buffer = Buffer.alloc(0);
    let stage = "hello";
    socket.on("data", function read(chunk) {
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        if (stage === "hello") {
          if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return;
          buffer = buffer.subarray(2 + buffer[1]);
          socket.write(Buffer.from([5, 2])); stage = "auth";
        } else if (stage === "auth") {
          if (buffer.length < 2 || buffer.length < 3 + buffer[1]) return;
          const offset = 2 + buffer[1];
          if (buffer.length < offset + 1 + buffer[offset]) return;
          assert.equal(buffer.subarray(2, offset).toString(), "user:@");
          assert.equal(buffer.subarray(offset + 1, offset + 1 + buffer[offset]).toString(), "p:/?#%");
          buffer = buffer.subarray(offset + 1 + buffer[offset]);
          socket.write(Buffer.from([1, 0])); stage = "connect";
        } else {
          if (buffer.length < 5 || buffer.length < 7 + buffer[4]) return;
          assert.equal(buffer[3], 3);
          targets.push([buffer.subarray(5, 5 + buffer[4]).toString(), buffer.readUInt16BE(5 + buffer[4])]);
          buffer = buffer.subarray(7 + buffer[4]);
          socket.off("data", read); socket.pause();
          const tunnel = net.connect(upstream.address().port, "127.0.0.1", () => {
            socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
            if (buffer.length) tunnel.write(buffer);
            socket.pipe(tunnel).pipe(socket); socket.resume();
          });
          track(tunnel);
          socket.once("close", () => tunnel.destroy());
          tunnel.once("close", () => socket.destroy());
          return;
        }
      }
    });
  });
  socks.listen(0, "127.0.0.1");
  await once(socks, "listening");
  const proxy = { enabled: true, type: "socks5h", host: "127.0.0.1", port: socks.address().port, username: "user:@", password: "p:/?#%" };
  const send = (suffix = "", signal) => claudeTransportFetch(`${official}/v1/messages?beta=true${suffix}`, { method: "POST", headers, body: payload, signal }, proxy);
  t.after(async () => {
    const helper = await globalThis.claudeTransport?.catch(() => null);
    if (helper) { const exited = once(helper.child, "exit"); helper.child.kill(); await exited; }
    for (const socket of sockets) socket.destroy();
    await Promise.all([new Promise(resolve => socks.close(resolve)), new Promise(resolve => upstream.close(resolve))]);
    if (previousBinary === undefined) delete process.env.RELAY_CLAUDE_TRANSPORT_BINARY; else process.env.RELAY_CLAUDE_TRANSPORT_BINARY = previousBinary;
    if (previousCa === undefined) delete process.env.SSL_CERT_FILE; else process.env.SSL_CERT_FILE = previousCa;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  await t.test("missing binary fails closed and a later request can restart", async () => {
    process.env.RELAY_CLAUDE_TRANSPORT_BINARY = path.join(directory, "missing");
    await assert.rejects(send(), /transport unavailable/);
    assert.equal(targets.length, 0);
    if (previousBinary === undefined) delete process.env.RELAY_CLAUDE_TRANSPORT_BINARY; else process.env.RELAY_CLAUDE_TRANSPORT_BINARY = previousBinary;
    const [a, b] = await Promise.all([send(), send()]);
    assert.equal((await a.json()).body, payload);
    assert.equal((await b.json()).body, payload);
    assert.equal(fs.statSync((await globalThis.claudeTransport).socket).mode & 0o777, 0o600);
    const capture = captures[0];
    assert.equal(capture.alpn, "http/1.1");
    assert.equal(capture.lines[0], "POST /v1/messages?beta=true HTTP/1.1");
    assert.deepEqual(capture.lines.slice(1).map(line => line.split(":")[0]), ["Accept", "Authorization", "Content-Type", "User-Agent", "X-Stainless-OS", "X-Stainless-Timeout", "anthropic-version", "x-client-request-id", "Connection", "Host", "Accept-Encoding", "Content-Length"]);
    assert.equal(capture.body, payload);
    assert.ok(targets.every(([host, port]) => host === "api.anthropic.com" && port === 443));
    assert.ok(captures.every(({ lines }) => !lines.some(line => /relay-transport|proxy-authorization|user:@|p:\//i.test(line))));
  });
  await t.test("SOCKS negotiation can reconnect once before a single Claude POST", async () => {
    const before = captures.length, start = connections;
    drops = 1;
    assert.equal((await (await send()).json()).body, payload);
    assert.equal(connections - start, 2);
    drops = 2;
    await assert.rejects(send());
    assert.equal(connections - start, 4);
    assert.equal(captures.length - before, 1);
  });
  await t.test("all advertised response encodings decode without stale length headers", async () => {
    for (const kind of ["gzip", "deflate", "br", "zstd"]) {
      const res = await send(`&kind=${kind}`);
      assert.equal(res.headers.get("content-encoding"), null);
      assert.equal(res.headers.get("content-length"), null);
      assert.deepEqual(await res.json(), { result: "你好 🧪", path: "/v1/messages", body: payload });
    }
  });
  await t.test("provider errors and redirects are not retried or followed", async () => {
    for (const [kind, status] of [["error", 429], ["redirect", 307]]) {
      const before = captures.length;
      const response = await send(`&kind=${kind}`);
      assert.equal(response.status, status);
      await response.text();
      assert.equal(captures.length, before + 1);
    }
  });
  await t.test("count tokens uses its path and preserves UTF-8 byte length", async () => {
    const countHeaders = { ...headers };
    delete countHeaders["X-Stainless-Timeout"];
    const response = await claudeTransportFetch(`${official}/v1/messages/count_tokens?beta=true`, { method: "POST", headers: countHeaders, body: payload }, proxy);
    assert.equal((await response.json()).path, "/v1/messages/count_tokens");
    assert.equal(captures.at(-1).lines.at(-1), `Content-Length: ${Buffer.byteLength(payload)}`);
  });
  await t.test("SSE arrives before completion and cancellation closes upstream", async () => {
    for (const abort of [false, true]) {
      const controller = new AbortController();
      const response = await send("&kind=stream", controller.signal);
      const reader = response.body.getReader();
      assert.equal(new TextDecoder().decode((await reader.read()).value), "data: first\n\n");
      if (abort) { controller.abort(); await assert.rejects(reader.read()); }
      else await reader.cancel();
      await streamClosed;
    }
  });
  await t.test("truncated responses fail, helper crashes recover on the next request", async () => {
    const broken = await send("&kind=broken");
    await assert.rejects(broken.text());
    const helper = await globalThis.claudeTransport;
    const exited = once(helper.child, "exit");
    helper.child.kill("SIGKILL"); await exited;
    assert.equal((await (await send()).json()).body, payload);
  });
  await t.test("custom endpoints retain normal HTTP networking", async () => {
    const server = http.createServer((req, res) => { req.resume(); res.end("custom"); });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    try {
      const response = await claudeTransportFetch(`http://127.0.0.1:${server.address().port}/v1/messages`, { method: "POST", body: payload }, null);
      assert.equal(await response.text(), "custom");
    } finally { await new Promise(resolve => server.close(resolve)); }
  });
});
