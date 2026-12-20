import "server-only";

import { createHash } from "node:crypto";
import { deterministicUuid, codexPromptCacheKeyForApiKey } from "@/src/server/codex/client";
import { claudeCodePromptCacheKey } from "@/src/server/codex/messages";
import { HttpError } from "@/src/server/http/errors";

type Json = Record<string, unknown>;

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function object(value: unknown): Json {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

function parts(content: unknown) {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.map(object).map(part => part.text ?? part.image_url ?? part.file_id ?? part.file_data)
    .filter(Boolean);
}

// Derive from the normalized prefix, never the evolving tail, timestamps or request IDs.
export function codexSessionKey(caller: string, headers: Headers, source: Json, payload: Json,
  format: "responses" | "chat" | "messages") {
  const explicit = text(source.prompt_cache_key) || headers.get("session_id") || headers.get("session-id");
  if (explicit) return explicit;
  if (format === "messages") {
    const key = claudeCodePromptCacheKey(headers, source, text(payload.model));
    if (key) return key;
  }
  const metadata = object(source.metadata);
  const session = ["thread-id", "x-session-id", "x-http-session-id", "x-session-affinity", "x-conversation-id",
    "conversation_id", "conversation-id", "x-thread-id", "x-task-id", "x-slot-session-id"]
    .map(name => headers.get(name)).find(Boolean) || text(source.session_id) || text(source.conversation_id) ||
    text(metadata.session_id) || text(metadata.conversation_id) || text(metadata.thread_id);
  if (session) return deterministicUuid(JSON.stringify(["codex", caller, "session", session]));
  const instructions = parts(payload.instructions).filter(Boolean);
  const items = typeof payload.input === "string" ? [{ role: "user", content: payload.input }] : payload.input;
  if (Array.isArray(items)) for (const raw of items) {
    const item = object(raw);
    if (item.role === "system" || item.role === "developer") instructions.push(...parts(item.content));
    if (item.role !== "user") continue;
    const user = parts(item.content).filter(Boolean);
    if (user.length) return deterministicUuid(JSON.stringify(["codex", caller, format, instructions, user]));
  }
  return format === "chat" ? codexPromptCacheKeyForApiKey({ id: caller }) : "";
}

const baselines = new Map<string, { value: string; expires: number }>();

export function applySessionInstructions(payload: Json, source: Json, headers: Headers, caller: string,
  transport: "compact" | "http" | "websocket" = "http") {
  const metadata = object(payload.client_metadata);
  const mode = metadata.cpa_session_instructions;
  if (mode === undefined) return;
  const remaining = { ...metadata };
  delete remaining.cpa_session_instructions;
  if (Object.keys(remaining).length) payload.client_metadata = remaining;
  else delete payload.client_metadata;
  if (transport === "compact") return;
  if (source.previous_response_id && transport !== "websocket") {
    throw new HttpError(409, "previous_response_not_found", "Send full input when reusing instructions over HTTP");
  }
  const ids = new Set(["session-id", "session_id", "x-session-id"].map(k => headers.get(k)).filter(Boolean));
  const [id] = ids;
  if (!id || ids.size !== 1 || id.includes(",") || id.length > 256 || (mode !== "start" && mode !== "reuse")) {
    throw new HttpError(400, "invalid_session_instructions", "Use start or reuse with one explicit session ID header");
  }
  const current = source.instructions ?? "";
  if (typeof current !== "string" || Buffer.byteLength(current) > 32768 ||
      (payload.input !== undefined && typeof payload.input !== "string" && !Array.isArray(payload.input))) {
    throw new HttpError(400, "invalid_session_instructions", "Expected instructions up to 32 KiB and string or array input");
  }
  const key = JSON.stringify([caller, id]);
  const now = Date.now();
  for (const [k, entry] of baselines) if (entry.expires <= now) baselines.delete(k);
  let baseline = baselines.get(key)?.value;
  if (!baseline) {
    if (mode !== "start") throw new HttpError(409, "session_instructions_missing", "Start a new session with full instructions");
    if (!current) throw new HttpError(400, "invalid_session_instructions", "Start requires non-empty instructions");
    if (baselines.size >= 512) baselines.delete(baselines.keys().next().value!);
    baseline = current;
    baselines.set(key, { value: current, expires: now + 86400000 });
  }
  payload.instructions = current === baseline ? "" : current;
  const digest = createHash("sha256").update(baseline).digest("hex");
  if (source.previous_response_id) return digest;
  const items = typeof payload.input === "string" ? [{ type: "message", role: "user", content: [{ type: "input_text", text: payload.input }] }] : payload.input ?? [];
  const first = object(items[0]);
  if (first.role !== "developer" || JSON.stringify(parts(first.content)) !== JSON.stringify([baseline])) {
    items.unshift({ type: "message", role: "developer", content: [{ type: "input_text", text: baseline }] });
  }
  payload.input = items;
  return digest;
}

type Replay = { expires: number; anchor: string; items: Json[]; bytes: number };
const turns = new Map<string, Replay>();
let bytes = 0;

function removeTurn(key: string) {
  bytes -= turns.get(key)?.bytes ?? 0;
  turns.delete(key);
}

function anchor(item: Json) {
  if (item.type === "function_call" || item.type === "function_call_output") return text(item.call_id);
  if (item.role === "assistant") return createHash("sha256").update(parts(item.content).join("")).digest("hex");
  return "";
}

// Only restore a completed Messages turn when both the exact preceding history and
// the assistant reply/tool ID match. Identical session IDs alone are insufficient.
export function reasoningReplay(payload: Json, caller: string, credential: string, session: string) {
  if (!session || !Array.isArray(payload.input)) return;
  const scope = JSON.stringify([caller, credential, payload.model, session]);
  const hash = createHash("sha256").update(scope);
  const input: Json[] = [];
  const now = Date.now();
  const restored: string[] = [];
  for (const item of payload.input as Json[]) {
    if (item.type !== "reasoning") {
      const key = hash.copy().digest("hex");
      const cached = turns.get(key);
      if (cached && cached.expires > now && cached.anchor === anchor(item) && input.at(-1)?.type !== "reasoning") {
        restored.push(key);
        input.push(...cached.items.filter(v => v.type === "reasoning" || item.type === "function_call_output"));
      }
      hash.update(JSON.stringify(item));
    }
    input.push(item);
  }
  payload.input = input;
  const key = hash.digest("hex");
  return {
    complete(raw: unknown) {
      const output = object(raw).output;
      if (!Array.isArray(output)) return;
      const items = output.map(object);
      const first = items.find(v => anchor(v));
      if (!first) return;
      const saved = items.filter(v => (v.type === "reasoning" && text(v.encrypted_content).startsWith("gAAAA")) ||
        (v.type === "function_call" && v === first));
      if (!saved.some(v => v.type === "reasoning")) return;
      const size = Buffer.byteLength(JSON.stringify(saved));
      if (size > 16 << 20) return;
      removeTurn(key);
      turns.set(key, { expires: Date.now() + 3600000, anchor: anchor(first), items: saved, bytes: size });
      bytes += size;
      while (bytes > 64 << 20 || turns.size > 10240) removeTurn(turns.keys().next().value!);
    },
    reject(error: string) {
      if (/invalid.*(?:signature|encrypted)|(?:signature|encrypted).*invalid/i.test(error)) restored.forEach(removeTurn);
    },
  };
}
