interface CodexErrorNode extends Record<string, unknown> {
  error?: CodexErrorNode;
  response?: CodexErrorNode;
  headers?: Record<string, unknown>;
  code?: string;
}

// Provider hints describe one account, not necessarily the pool that serves a retry.
export function codexRetryAfterMs(headers?: Headers, body?: unknown, now = Date.now()): number | undefined {
  const hints: number[] = [];
  const read = (entries: Iterable<[string, unknown]>) => {
    for (const [name, value] of entries) {
      const key = name.toLowerCase();
      if (key !== "retry-after" && key !== "retry-after-ms") continue;
      if (typeof value !== "number" && typeof value !== "string") continue;
      const raw = String(value).trim();
      if (!raw) continue;
      const numeric = Number(raw);
      const ms = Number.isFinite(numeric) ? numeric * (key === "retry-after-ms" ? 1 : 1000)
        : key === "retry-after" ? Date.parse(raw) - now : NaN;
      if (Number.isFinite(ms) && ms > 0) hints.push(ms);
    }
  };
  if (headers) read(headers.entries());
  const event = codexErrorObject(body);
  for (const node of [event, event.error, event.response?.error]) {
    if (node?.headers && typeof node.headers === "object") read(Object.entries(node.headers));
  }
  return hints.length ? Math.min(...hints) : undefined;
}

export function codexErrorObject(body: unknown): CodexErrorNode {
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { return {}; }
  }
  return body && typeof body === "object" && !Array.isArray(body) ? body as CodexErrorNode : {};
}

export function codexErrorStatus(body: unknown, fallback = 502): number {
  const event = codexErrorObject(body);
  const error = event.response?.error || event.error || event;
  const status = Number(event.status || event.status_code || error.status || error.status_code);
  if (status >= 400 && status <= 599) return status;
  if (["rate_limit_exceeded", "usage_limit_reached", "model_cooldown"].includes(error.code || "")) return 429;
  if (error.code === "server_is_overloaded") return 503;
  return fallback;
}

export function isCodexOverload(body: unknown) {
  const event = codexErrorObject(body);
  return [event, event.error, event.response?.error].some(node => node?.code === "server_is_overloaded");
}

export function codexOverloadBody() {
  return { error: { message: "Our servers are currently overloaded. Please try again later.",
    type: "service_unavailable_error", code: "server_is_overloaded" } };
}

// Remove every provider spelling/location, including retry-after-ms, before applying
// the reconciled hint. Never modify arbitrary user content nested in a response.
export function rewriteCodexRetryAfter(body: unknown, retryAfter: string | undefined) {
  const event = structuredClone(codexErrorObject(body));
  for (const node of [event, event.error, event.response?.error]) {
    if (!node?.headers || typeof node.headers !== "object") continue;
    for (const key of Object.keys(node.headers)) {
      if (/^retry-after(?:-ms)?$/i.test(key)) delete node.headers[key];
    }
  }
  if (retryAfter) event.headers = { ...event.headers, "retry-after": retryAfter };
  return event;
}
