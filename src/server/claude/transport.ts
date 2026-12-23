import "server-only";

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable, pipeline, type Transform } from "node:stream";
import { createBrotliDecompress, createUnzip, createZstdDecompress } from "node:zlib";
import { proxiedFetch } from "@/src/server/net/proxy";
import type { CredentialProxyConfig } from "@/src/shared/types/entities";

type Helper = { child: ChildProcess; socket: string };
const state = globalThis as typeof globalThis & { claudeTransport?: Promise<Helper> };

// Only the official inference endpoints use CPA's wire transport. Custom
// endpoints and OAuth control-plane traffic retain their existing networking.
export async function claudeTransportFetch(
  url: string,
  init: RequestInit,
  proxy: CredentialProxyConfig | null | undefined,
): Promise<Response> {
  const target = new URL(url);
  if (target.origin !== "https://api.anthropic.com" ||
    !["/v1/messages", "/v1/messages/count_tokens"].includes(target.pathname)) {
    return proxiedFetch(url, init, proxy, { retry: false });
  }
  init.signal?.throwIfAborted();
  if (init.method !== "POST" || typeof init.body !== "string") {
    throw new Error("Claude transport requires a serialized POST body");
  }
  // A missing helper is an error, never an implicit switch back to Node TLS.
  const helper = await (state.claudeTransport ??= startHelper());
  init.signal?.throwIfAborted();
  const body = Buffer.from(init.body);
  const headers = Object.fromEntries(new Headers(init.headers));
  for (const name of Object.keys(headers)) {
    if (name.startsWith("x-relay-transport-")) delete headers[name];
  }
  headers.host = target.host;
  headers["content-length"] = String(body.length);
  delete headers["transfer-encoding"];
  if (proxy?.enabled) {
    const host = proxy.host.includes(":") && !proxy.host.startsWith("[") ? `[${proxy.host}]` : proxy.host;
    const auth = proxy.username ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password)}@` : "";
    headers["x-relay-transport-proxy"] = `${proxy.type}://${auth}${host}:${proxy.port}`;
  }
  return new Promise<Response>((resolve, reject) => {
    const fail = () => reject(new Error("Claude transport request failed"));
    const req = request({ socketPath: helper.socket, path: target.pathname + target.search,
      method: "POST", headers, signal: init.signal ?? undefined, agent: false }, (res) => {
      if (res.headers["x-relay-transport-failure"] === "1") {
        res.resume();
        fail();
        return;
      }
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (value !== undefined && !name.startsWith("x-relay-transport-") &&
          !["connection", "transfer-encoding", "keep-alive", "trailer"].includes(name)) {
          for (const item of Array.isArray(value) ? value : [value]) responseHeaders.append(name, item);
        }
      }
      const status = res.statusCode || 502;
      if ([204, 205, 304].includes(status)) {
        res.resume();
        resolve(new Response(null, { status, headers: responseHeaders }));
        return;
      }
      const decoders: Transform[] = [];
      for (const encoding of (res.headers["content-encoding"] || "").split(",").map(v => v.trim().toLowerCase()).reverse()) {
        if (!encoding || encoding === "identity") continue;
        if (encoding === "gzip" || encoding === "deflate") decoders.push(createUnzip());
        else if (encoding === "br") decoders.push(createBrotliDecompress());
        else if (encoding === "zstd") decoders.push(createZstdDecompress());
        else {
          res.destroy();
          fail();
          return;
        }
      }
      if (decoders.length) {
        responseHeaders.delete("content-encoding");
        responseHeaders.delete("content-length");
      }
      const output = new PassThrough();
      // pipeline propagates cancellation and backpressure in both directions.
      pipeline([res, ...decoders, output], () => {});
      const reader = Readable.toWeb(output, { strategy: {
        highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength,
      } }).getReader();
      const responseBody = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { value, done } = await reader.read();
            if (done) controller.close();
            else controller.enqueue(value);
          } catch {
            controller.error(new Error("Claude transport response interrupted"));
          }
        },
        async cancel() { await reader.cancel().catch(() => {}); },
      });
      resolve(new Response(responseBody, { status, headers: responseHeaders }));
    });
    req.on("error", fail);
    req.end(body);
  });
}

function startHelper(): Promise<Helper> {
  const pending = new Promise<Helper>((resolve, reject) => {
    const directory = mkdtempSync(path.join(tmpdir(), "relay-claude-"));
    const socket = path.join(directory, "transport.sock");
    const binary = process.env.RELAY_CLAUDE_TRANSPORT_BINARY || path.join(process.cwd(), "bin/claude-transport");
    // Next 16.2 traces the entire project for dynamic spawn commands and ignores
    // turbopackIgnore on spawn (vercel/next.js#95125). env execs the helper without
    // a shell or extra parent; next.config.ts explicitly includes the binary.
    const child = spawn("/usr/bin/env", ["--", binary, "--socket", socket], { stdio: ["ignore", "pipe", "ignore"] });
    let ready = false;
    let output = "";
    const cleanup = () => {
      child.kill();
      rmSync(directory, { recursive: true, force: true });
    };
    const onExit = () => cleanup();
    process.once("exit", onExit);
    const failed = () => {
      clearTimeout(timeout);
      if (state.claudeTransport === pending) state.claudeTransport = undefined;
      process.off("exit", onExit);
      cleanup();
      if (!ready) reject(new Error("Claude transport unavailable; build bin/claude-transport or configure RELAY_CLAUDE_TRANSPORT_BINARY"));
    };
    const timeout = setTimeout(failed, 10_000);
    child.once("error", failed);
    child.once("exit", failed);
    child.stdout!.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      if (output === "READY\n" && !ready) {
        ready = true;
        clearTimeout(timeout);
        child.stdout!.destroy();
        child.unref();
        resolve({ child, socket });
      } else if (output.length > 64) failed();
    });
  });
  return pending;
}
