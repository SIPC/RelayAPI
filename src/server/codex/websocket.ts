import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { lookup } from "node:dns/promises";
import { connect, isIP } from "node:net";
import { connect as connectTls } from "node:tls";
import { SocksClient } from "socks";
import { WebSocket, type RawData } from "ws";
import { SocksProxyAgent } from "socks-proxy-agent";
import { HttpError } from "@/src/server/http/errors";
import type { CredentialProxyConfig } from "@/src/shared/types/entities";

// A parent response is valid only on the upstream connection that completed it.
// The object is owned by one downstream socket, never pooled across API keys.
export class CodexSocket {
  private ws?: WebSocket;
  private scope = "";
  private stopped = false;
  private handshakeHeaders = new Headers();
  readonly fallbackKey = randomUUID();
  lastId = "";
  cacheKey = "";
  instructionsDigest?: string;
  channelId = "";
  credentialId = "";

  close() {
    this.stopped = true;
    this.ws?.terminate();
  }

  async request(input: {
    trace?: import("@/src/server/http/modelTrace").ModelTrace;
    httpUrl: string;
    headers: Record<string, string>;
    payload: Record<string, unknown>;
    proxy?: CredentialProxyConfig | null;
    timeoutMs: number;
    channelId: string;
    credentialId: string;
    signal?: AbortSignal;
    ephemeral?: boolean;
    multiValueHeaders?: Record<string, string[]>;
  }) {
    if (this.stopped) throw new HttpError(499, "closed", "Client disconnected");
    if (input.signal?.aborted) throw new HttpError(499, "closed", "Client disconnected");
    const { payload, proxy, headers } = input;
    const scope = createHash("sha256").update(JSON.stringify([input.httpUrl, input.channelId, input.credentialId, payload.model,
      String(payload.prompt_cache_key || ""), payload.service_tier, headers.Authorization, proxy])).digest("hex");
    if (this.scope !== scope || this.ws?.readyState !== WebSocket.OPEN) {
      this.ws?.terminate();
      this.ws = undefined;
      this.lastId = "";
    }
    if (payload.previous_response_id && payload.previous_response_id !== this.lastId) {
      throw new HttpError(409, "previous_response_not_found", "Resend full input on a new turn");
    }
    this.lastId = "";
    if (!this.ws) {
      const url = new URL(input.httpUrl);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const handshakeAbort = new AbortController();
      const handshakeSignal = input.signal ? AbortSignal.any([input.signal, handshakeAbort.signal]) : handshakeAbort.signal;
      const agent = proxy?.enabled ? new SocksProxyAgent(proxyUrl(proxy), { timeout: Math.min(30000, input.timeoutMs) }) : undefined;
      if (agent) {
        // socks-proxy-agent cannot cancel its in-progress SOCKS negotiation.
        // Own that socket until negotiation completes, then let ws own it.
        agent.connect = async (req, options) => {
          const target = options.host || url.hostname;
          const host = agent.shouldLookup ? (await lookup(target)).address : target;
          handshakeSignal.throwIfAborted();
          const tunnel = connect({ host: agent.proxy.host || agent.proxy.ipaddress!, port: agent.proxy.port });
          const abort = () => tunnel.destroy(new Error("Codex SOCKS handshake canceled"));
          handshakeSignal.addEventListener("abort", abort, { once: true });
          try {
            await once(tunnel, "connect", { signal: handshakeSignal });
            await SocksClient.createConnection({ proxy: agent.proxy, destination: { host, port: Number(options.port || (url.protocol === "wss:" ? 443 : 80)) },
              command: "connect", existing_socket: tunnel, timeout: Math.min(30000, input.timeoutMs) });
            handshakeSignal.throwIfAborted();
            if (!options.secureEndpoint) return tunnel;
            const tls = connectTls({ ...options, socket: tunnel,
              servername: options.servername || (isIP(target) ? undefined : target) });
            tls.once("error", error => { req.destroy(error); tunnel.destroy(); });
            return tls;
          } catch (error) {
            tunnel.destroy();
            throw error;
          } finally {
            handshakeSignal.removeEventListener("abort", abort);
          }
        };
      }
      const ws = new WebSocket(url, { headers: { ...headers, ...input.multiValueHeaders }, agent,
        handshakeTimeout: Math.min(30000, input.timeoutMs), perMessageDeflate: true });
      this.ws = ws;
      this.scope = scope;
      this.cacheKey = String(payload.prompt_cache_key || "");
      this.channelId = input.channelId;
      this.credentialId = input.credentialId;
      ws.once("close", () => { handshakeAbort.abort(); agent?.destroy(); });
      ws.on("upgrade", response => {
        this.handshakeHeaders = new Headers();
        for (const [name, value] of Object.entries(response.headers)) {
          if (typeof value === "string" && !/^(connection$|upgrade$|sec-websocket-)/i.test(name)) this.handshakeHeaders.set(name, value);
        }
      });
      if (input.trace) ws.once("upgrade", res => input.trace?.http(res.headers, 101));
      const rejection = await new Promise<Response | null>((resolve, reject) => {
        const abort = () => {
          agent?.destroy();
          ws.terminate();
          finish(new HttpError(499, "closed", "Client disconnected"));
        };
        const finish = (error?: Error, response: Response | null = null) => {
          input.signal?.removeEventListener("abort", abort);
          if (error) reject(error); else resolve(response);
        };
        input.signal?.addEventListener("abort", abort, { once: true });
        ws.once("open", () => finish());
        // Keep an error handler after the handshake so teardown cannot emit an unhandled error.
        ws.on("error", error => finish(error));
        ws.once("close", () => finish(new Error("Codex closed during handshake")));
        ws.once("unexpected-response", (_, response) => {
          const status = response.statusCode || 502;
          input.trace?.http(response.headers, status);
          const result = new Headers();
          for (const [key, value] of Object.entries(response.headers)) {
            if (typeof value === "string" && /^(x-codex-|retry-after)/i.test(key)) result.set(key, value);
          }
          finish(undefined, new Response(null, { status: status >= 400 ? status : 502, headers: result }));
          response.destroy();
          ws.terminate();
        });
        if (input.signal?.aborted) abort();
      });
      if (rejection) return rejection;
    }
    const ws = this.ws;
    let cancel: (() => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        let settled = false;
        const timer = setTimeout(() => fail(new Error("Codex stream timed out")), input.timeoutMs);
        const abort = () => { this.close(); fail(new Error("Codex stream canceled")); };
        input.signal?.addEventListener("abort", abort, { once: true });
        const cleanup = () => {
          clearTimeout(timer);
          input.signal?.removeEventListener("abort", abort);
          ws.off("message", receive).off("error", fail).off("close", disconnected);
        };
        const fail = (error: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          controller.error(error);
          ws.terminate();
        };
        cancel = () => {
          if (settled) return;
          settled = true;
          cleanup();
          this.close();
        };
        const disconnected = () => fail(new Error("Codex closed before completion"));
        const receive = (data: RawData) => {
          let event;
          try { event = JSON.parse(data.toString()); }
          catch { return fail(new Error("Invalid Codex event")); }
          if (!event?.type) return fail(new Error("Missing Codex event type"));
          if (event.type === "response.done") event.type = "response.completed";
          controller.enqueue(Buffer.from(`data: ${JSON.stringify(event)}\n\n`));
          if (["response.completed", "response.failed", "response.incomplete", "error"].includes(event.type)) {
            settled = true;
            if (event.type === "response.completed") this.lastId = event.response?.id || "";
            cleanup();
            controller.close();
            if (input.ephemeral) this.close();
          }
        };
        ws.on("message", receive).once("error", fail).once("close", disconnected);
        if (input.signal?.aborted) return abort();
        ws.send(JSON.stringify({ ...payload, type: "response.create" }), error => { if (error) fail(error); });
      },
      cancel: () => cancel?.(),
    });
    const responseHeaders = new Headers(this.handshakeHeaders);
    responseHeaders.set("Content-Type", "text/event-stream; charset=utf-8");
    return new Response(body, { headers: responseHeaders });
  }
}

function proxyUrl(proxy: CredentialProxyConfig) {
  const auth = proxy.username
    ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password)}@`
    : "";
  return `${proxy.type}://${auth}${proxy.host}:${proxy.port}`;
}
