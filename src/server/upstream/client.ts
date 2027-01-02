import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { record, stableUuid, text } from "@/src/server/claude/wire";
import { serverConfig } from "@/src/server/config/env";
import { startAttempt } from "@/src/server/http/modelTrace";
import { HttpError } from "@/src/server/http/errors";
import type { StageTimer } from "@/src/server/http/stageTimer";
import { proxiedFetch } from "@/src/server/net/proxy";
import { getProxyPoolCredentialProxy } from "@/src/server/services/proxyPool";
import { getGlobalProxySetting } from "@/src/server/services/settings";
import { redactText } from "@/src/server/upstream/redact";
export { redactText, redactValue } from "@/src/server/upstream/redact";
import type {
  ApiUpstreamProvider,
  UpstreamCredentialWithSecret,
  UpstreamOperation,
} from "@/src/shared/types/entities";

export const GO_SESSION_HEADERS = ["x-opencode-session", "x-claude-code-session-id", "session_id", "session-id"];

// Keep only digests of observed histories. A shorter, already extended history
// must not claim a second branch when its later messages differ.
const goHistories = new Map<string, { id: string; extended: boolean; expires: number }>();

function goHistorySession(callerId: string, source: Record<string, unknown>) {
  const items = source.messages ?? source.input;
  const messages = typeof items === "string" ? [{ role: "user", content: items }] : items;
  if (!Array.isArray(messages)) return;
  const hash = createHash("sha256").update(JSON.stringify([callerId, source.system, source.instructions]));
  const prefixes: string[] = [];
  for (const item of messages) {
    const message = record(item);
    if (!message) continue;
    const role = message.role ?? message.type;
    const content = message.content ?? message.output ?? message.arguments ?? message.tool_calls;
    const parts = Array.isArray(content) ? content.map(part => record(part)?.text ?? part) : [content];
    if (!parts.some(Boolean)) continue;
    hash.update(JSON.stringify([role, parts]));
    if (role === "user" || prefixes.length) prefixes.push(hash.copy().digest("hex"));
    if (prefixes.length === 8) break;
  }
  const key = prefixes.at(-1);
  if (!key) return;
  const now = Date.now();
  let id: string | undefined;
  for (const prefix of prefixes.reverse()) {
    const previous = goHistories.get(prefix);
    if (!previous || previous.expires <= now) continue;
    if (prefix === key || !previous.extended) id = previous.id;
    if (prefix !== key) previous.extended = true;
    break;
  }
  const entry = goHistories.get(key);
  id ??= randomUUID();
  goHistories.delete(key);
  goHistories.set(key, { id, extended: entry?.id === id && entry.extended, expires: now + 3_600_000 });
  if (goHistories.size > 4096) goHistories.delete(goHistories.keys().next().value!);
  return id;
}

const PATHS: Record<ApiUpstreamProvider, Partial<Record<UpstreamOperation, string>>> = {
  openai: {
    chat: "/chat/completions",
    responses: "/responses",
    images_generations: "/images/generations",
    images_edits: "/images/edits",
  },
  anthropic: {
    chat: "/messages",
    responses: "/messages",
    messages: "/messages",
    count_tokens: "/messages/count_tokens",
  },
};

export function apiUpstreamUrl(provider: ApiUpstreamProvider, baseUrl: string, operation: UpstreamOperation) {
  const path = PATHS[provider]?.[operation];
  if (!path) throw new HttpError(400, "unsupported_upstream_operation", "Unsupported API upstream operation");
  let url: URL;
  try {
    url = new URL(baseUrl || (provider === "openai" ? "https://api.openai.com/v1" : "https://api.anthropic.com/v1"));
  } catch {
    throw new HttpError(400, "invalid_upstream_url", "API upstream URL must be an absolute HTTP(S) URL");
  }
  if (!(["http:", "https:"].includes(url.protocol)) || url.username || url.password || url.search || url.hash) {
    throw new HttpError(400, "invalid_upstream_url", "API upstream URL must use HTTP(S), without credentials, query or fragment");
  }
  const prefix = url.pathname.replace(/\/+$/, "") || "/v1";
  url.pathname = prefix + path;
  return url.toString();
}

export async function fetchApiUpstream(input: {
  request: Request;
  callerId: string;
  source?: Record<string, unknown>;
  baseUrl: string;
  channel?: { id: string };
  credential: UpstreamCredentialWithSecret;
  operation: UpstreamOperation;
  payload: Record<string, unknown> | FormData;
  stream: boolean;
  streamTimeout?: boolean;
  timing?: StageTimer;
  // Built from the outgoing body; the caller's Anthropic-Beta header is never copied.
  anthropicBeta?: string;
}) {
  const { credential } = input;
  const url = apiUpstreamUrl(credential.provider, input.baseUrl, input.operation);
  if (!credential.apiKey?.trim()) throw new HttpError(400, "missing_upstream_key", "API upstream credential has no key");
  const headers = new Headers({ Accept: input.stream ? "text/event-stream" : "application/json" });
  // Go recognizes native Claude Code and Codex sessions before any gateway fallback.
  const target = new URL(url);
  if (target.origin === "https://opencode.ai" && /^\/(?:inference|zen)\/go\//.test(target.pathname)) {
    const incoming = input.request.headers;
    for (const name of ["user-agent", ...GO_SESSION_HEADERS]) {
      const value = incoming.get(name);
      if (value) headers.set(name, value);
    }
    if (!GO_SESSION_HEADERS.some(name => headers.has(name)) && input.source) {
      // Prefer explicit identifiers from the original request before protocol conversion.
      const source = input.source;
      const metadata = record(source.metadata);
      const session = [incoming.get("x-conversation-id"), incoming.get("conversation-id"), incoming.get("conversation_id"),
        incoming.get("x-thread-id"), incoming.get("thread-id"), incoming.get("x-session-id"),
        source.conversation_id, record(source.conversation)?.id, source.conversation, source.thread_id, source.session_id,
        metadata?.conversation_id, metadata?.thread_id, metadata?.session_id].map(text).find(Boolean);
      const id = session ? stableUuid(JSON.stringify(["opencode-go", input.callerId, session]))
        : goHistorySession(input.callerId, source);
      if (id) headers.set("x-opencode-session", id);
    }
  }
  if (credential.provider === "openai") {
    headers.set("Authorization", `Bearer ${credential.apiKey}`);
  } else {
    headers.set("x-api-key", credential.apiKey);
    headers.set("anthropic-version", input.request.headers.get("anthropic-version") || "2023-06-01");
    if (input.anthropicBeta) headers.set("anthropic-beta", input.anthropicBeta);
  }
  let body: string | Uint8Array<ArrayBuffer>;
  if (input.payload instanceof FormData) {
    // node-fetch's SOCKS path cannot encode the platform's Web FormData reliably.
    // Encode once with the platform, keeping repeated fields, files and its boundary together.
    const encoded = new Response(input.payload);
    headers.set("Content-Type", encoded.headers.get("content-type")!);
    body = new Uint8Array(await encoded.arrayBuffer());
  } else {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(input.payload);
  }
  const proxy = credential.proxy?.enabled
    ? credential.proxy
    : getProxyPoolCredentialProxy(credential.proxyPoolId) ||
      (credential.useGlobalProxy ? getGlobalProxySetting() : null);
  const cancellation = new AbortController();
  const signal = AbortSignal.any([
    input.request.signal,
    cancellation.signal,
    AbortSignal.timeout((input.streamTimeout ?? input.stream) ? serverConfig.streamRequestTimeoutMs : serverConfig.requestTimeoutMs),
  ]);
  const send = async () => {
    const payload = input.payload instanceof FormData ? { model: input.payload.get("model") } : input.payload;
    const trace = credential.provider === "openai" && startAttempt(input.timing, payload, {
      account: credential.id, channel: input.channel?.id ?? "", route: proxy?.enabled ? "api:proxy" : "api:direct",
      protocol: input.operation.startsWith("images_") ? "unsupported" : `${input.operation}_${input.stream ? "sse" : "json"}`,
      session: input.request.headers.get("session_id") || ("prompt_cache_key" in payload ? payload.prompt_cache_key : null),
    });
    const result = await proxiedFetch(url, { method: "POST", headers, body, signal, redirect: "manual" }, proxy);
    if (trace) trace.http(result.headers, result.status);
    return result;
  };
  let response: Response;
  try {
    response = input.timing
      ? await input.timing.timeAsync("upstream_fetch", "API Key 上游 Fetch", send)
      : await send();
  } catch (error) {
    // Transport errors can embed a URL, headers or the key in their cause chain.
    input.timing?.modelTrace?.finish(input.request.signal.aborted ? "cancelled" : signal.aborted ? "timeout" : "failed");
    throw new HttpError(502, "upstream_connection_error", redactText(error instanceof Error ? error.message : "API upstream connection failed", credential.apiKey));
  }
  return { response, headers, signal, abort: () => cancellation.abort() };
}

const BLOCKED_HEADERS = new Set([
  "connection", "keep-alive", "proxy-connection", "http2-settings", "proxy-authenticate", "proxy-authorization", "te", "trailer",
  "transfer-encoding", "upgrade", "content-length", "content-encoding", "authorization",
  "cookie", "set-cookie", "set-cookie2", "x-api-key", "www-authenticate", "location",
  "openai-organization", "openai-project", "anthropic-organization-id", "chatgpt-account-id",
]);

export function copyApiUpstreamHeaders(headers: Headers) {
  const output = new Headers();
  const connectionHeaders = new Set((headers.get("connection") || "").toLowerCase().split(",").map((name) => name.trim()));
  for (const [name, value] of headers) {
    if (BLOCKED_HEADERS.has(name) || connectionHeaders.has(name) ||
      /(?:^|[-_])(?:account|organization|project|user|email|session|device|identity)(?:[-_]|$)/i.test(name) ||
      /(?:^|[-_])(?:authorization|auth|secret|api-key|token)(?:[-_]|$)/i.test(name) ||
      /^(?:x-codex-|x-stainless-|x-claude-code-|x-relay-quota-)/i.test(name)) continue;
    output.set(name, value);
  }
  return output;
}


export function forwardedPayloadSnapshot(payload: Record<string, unknown> | FormData) {
  if (!(payload instanceof FormData)) return payload;
  // Do not put binary uploads in request logs, and do not collapse repeated multipart fields.
  return Array.from(payload, ([name, value]) => [name, typeof value === "string" ? value : {
    filename: value.name, type: value.type, size: value.size,
  }]);
}
