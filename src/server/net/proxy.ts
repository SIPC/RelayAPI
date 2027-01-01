import "server-only";

import nodeFetch, { type RequestInit as NodeFetchRequestInit } from "node-fetch";
import { createProxyAgent, proxyUrl } from "@/src/server/net/socks";
import type { CredentialProxyConfig } from "@/src/shared/types/entities";

type CachedProxyAgent = {
  agent: ReturnType<typeof createProxyAgent>;
  lastUsedAt: number;
};

const proxyAgents = new Map<string, CachedProxyAgent>();
const PROXY_AGENT_IDLE_TTL_MS = 10 * 60 * 1000;

export async function proxiedFetch(
  url: string,
  init: RequestInit = {},
  proxy: CredentialProxyConfig | null | undefined,
  options: { retry?: boolean; multiValueHeaders?: Record<string, string[]> } = {},
): Promise<Response> {
  if (!proxy?.enabled) {
    if (options.multiValueHeaders) return doProxyFetch(url, init, undefined, options.multiValueHeaders);
    return options.retry === false ? fetch(url, init) : fetchWithDnsRetry(url, init);
  }

  const proxyKey = proxyUrl(proxy);
  cleanupIdleProxyAgents();

  try {
    return await doProxyFetch(url, init, getProxyAgent(proxyKey, options.retry !== false), options.multiValueHeaders);
  } catch (error) {
    throw wrapProxyError(proxy, error);
  }
}

// fetch() only rejects with these before any upstream response exists: the name
// did not resolve or the TCP connect timed out. Nothing was sent, so one retry
// cannot duplicate a request and the client has not been written to yet.
const DIRECT_RETRY_ERROR_CODES = new Set(["EAI_AGAIN", "ETIMEDOUT"]);
const DIRECT_RETRY_DELAY_MS = 300;

async function fetchWithDnsRetry(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (init.signal?.aborted || !isReplayableBody(init.body) || !hasErrorCode(error, DIRECT_RETRY_ERROR_CODES)) {
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, DIRECT_RETRY_DELAY_MS));
    return fetch(url, init);
  }
}

function isReplayableBody(body: RequestInit["body"]) {
  return body == null || typeof body === "string" || body instanceof Blob ||
    body instanceof Uint8Array || body instanceof ArrayBuffer || body instanceof URLSearchParams;
}

function hasErrorCode(error: unknown, codes: Set<string>, depth = 0): boolean {
  if (!error || typeof error !== "object" || depth > 4) {
    return false;
  }
  const { code, cause } = error as { code?: unknown; cause?: unknown };
  return (typeof code === "string" && codes.has(code)) || hasErrorCode(cause, codes, depth + 1);
}

async function doProxyFetch(
  url: string,
  init: RequestInit,
  agent?: CachedProxyAgent["agent"],
  multiValueHeaders?: Record<string, string[]>,
): Promise<Response> {
  const requestHeaders: [string, string][] = [...new Headers(init.headers).entries()]
    .filter(([name]) => !Object.keys(multiValueHeaders || {}).some(key => key.toLowerCase() === name));
  for (const [name, values] of Object.entries(multiValueHeaders || {})) {
    for (const value of values) requestHeaders.push([name, value]);
  }
  const response = await nodeFetch(url, {
    method: init.method,
    headers: requestHeaders,
    body: init.body as NodeFetchRequestInit["body"],
    signal: init.signal as NodeFetchRequestInit["signal"],
    redirect: init.redirect as NodeFetchRequestInit["redirect"],
    agent,
  });

  const headers = new Headers();
  response.headers.forEach((value, name) => headers.append(name, value));
  const body = init.method !== "HEAD" && response.body
    ? wrapProxyBodyStream(response.body as unknown as NodeReadableBody)
    : null;

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

type NodeReadableBody = {
  on(event: "data", listener: (chunk: unknown) => void): NodeReadableBody;
  once(event: "end" | "close", listener: () => void): NodeReadableBody;
  once(event: "error", listener: (error: unknown) => void): NodeReadableBody;
  off?(event: string, listener: (...args: never[]) => void): NodeReadableBody;
  destroy?(error?: Error): void;
  resume?(): void;
};

function wrapProxyBodyStream(
  body: NodeReadableBody,
): ReadableStream<Uint8Array> {
  let ended = false;
  let canceled = false;
  let cleaned = false;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

  function cleanup() {
    if (cleaned) {
      return;
    }
    cleaned = true;
    body.off?.("data", onData as (...args: never[]) => void);
    body.off?.("end", onEnd as (...args: never[]) => void);
    body.off?.("close", onClose as (...args: never[]) => void);
    body.off?.("error", onError as (...args: never[]) => void);
  }

  function onData(chunk: unknown) {
    try {
      controllerRef?.enqueue(toUint8Array(chunk));
    } catch {
      canceled = true;
      cleanup();
      body.destroy?.();
    }
  }

  function onEnd() {
    ended = true;
    cleanup();
    try {
      controllerRef?.close();
    } catch {
      // The downstream response may already be closed by the client.
    }
  }

  function onClose() {
    if (ended || canceled) {
      cleanup();
      return;
    }
    const error = new Error(
      "Proxy response body closed before upstream stream completed",
    );
    cleanup();
    controllerRef?.error(error);
  }

  function onError(error: unknown) {
    cleanup();
    controllerRef?.error(error);
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      body.on("data", onData);
      body.once("end", onEnd);
      body.once("close", onClose);
      body.once("error", onError);
      body.resume?.();
    },
    cancel(reason) {
      canceled = true;
      cleanup();
      body.destroy?.(
        reason instanceof Error ? reason : new Error("Proxy response canceled"),
      );
    },
  });
}

function toUint8Array(value: unknown) {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === "string") {
    return new TextEncoder().encode(value);
  }
  return new Uint8Array();
}

function getProxyAgent(url: string, retry: boolean) {
  const proxyKey = `${retry}:${url}`;
  const existing = proxyAgents.get(proxyKey);
  if (existing) {
    existing.lastUsedAt = Date.now();
    return existing.agent;
  }

  const agent = createProxyAgent(url, 120_000, retry);
  proxyAgents.set(proxyKey, { agent, lastUsedAt: Date.now() });
  return agent;
}

function cleanupIdleProxyAgents() {
  const now = Date.now();
  for (const [proxyKey, cached] of proxyAgents.entries()) {
    if (now - cached.lastUsedAt < PROXY_AGENT_IDLE_TTL_MS) {
      continue;
    }
    // No keep-alive sockets. Evict without terminating unrelated active SSE.
    proxyAgents.delete(proxyKey);
  }
}

function publicProxyLabel(proxy: CredentialProxyConfig) {
  return `${proxy.type}://${proxy.host}:${proxy.port}`;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "request failed";
}

function wrapProxyError(proxy: CredentialProxyConfig, error: unknown) {
  return new Error(
    `Proxy request failed via ${publicProxyLabel(proxy)}: ${errorMessage(error)}`,
    { cause: error },
  );
}
