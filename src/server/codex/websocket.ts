import "server-only";

import { createHash, randomUUID } from "node:crypto";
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
  }) {
    if (this.stopped) throw new HttpError(499, "closed", "Client disconnected");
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
      const agent = proxy?.enabled ? new SocksProxyAgent(proxyUrl(proxy)) : undefined;
      const ws = new WebSocket(url, { headers, agent, handshakeTimeout: 30000, perMessageDeflate: true });
      this.ws = ws;
      this.scope = scope;
      this.cacheKey = String(payload.prompt_cache_key || "");
      this.channelId = input.channelId;
      this.credentialId = input.credentialId;
      ws.once("close", () => agent?.destroy());
      if (input.trace) ws.once("upgrade", res => input.trace?.http(res.headers, 101));
      const rejection = await new Promise<Response | null>((resolve, reject) => {
        ws.once("open", () => resolve(null));
        ws.on("error", reject);
        ws.once("unexpected-response", (_, response) => {
          const status = response.statusCode || 502;
          input.trace?.http(response.headers, status);
          const result = new Headers();
          for (const [key, value] of Object.entries(response.headers)) {
            if (typeof value === "string" && /^(x-codex-|retry-after)/i.test(key)) result.set(key, value);
          }
          resolve(new Response(null, { status: status >= 400 ? status : 502, headers: result }));
          response.destroy();
          ws.terminate();
        });
      });
      if (rejection) return rejection;
    }
    const ws = this.ws;
    const body = new ReadableStream<Uint8Array>({
      start: controller => {
        const timer = setTimeout(() => fail(new Error("Codex stream timed out")), input.timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          ws.off("message", receive).off("error", fail).off("close", disconnected);
        };
        const fail = (error: Error) => {
          cleanup();
          controller.error(error);
          ws.terminate();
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
            if (event.type === "response.completed") this.lastId = event.response?.id || "";
            cleanup();
            controller.close();
          }
        };
        ws.on("message", receive).once("error", fail).once("close", disconnected);
        ws.send(JSON.stringify({ ...payload, type: "response.create" }));
      },
      cancel: () => this.close(),
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
  }
}

function proxyUrl(proxy: CredentialProxyConfig) {
  const auth = proxy.username
    ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password)}@`
    : "";
  return `${proxy.type}://${auth}${proxy.host}:${proxy.port}`;
}
