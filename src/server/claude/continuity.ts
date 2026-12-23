import "server-only";

import { randomUUID } from "node:crypto";
import { record, text } from "@/src/server/claude/wire";

interface ContinuityEntry {
  expiresAt: number;
  committedSequence: number;
  messageId: string | null;
  requestId: string;
  promptId: string;
  promptIndex: number;
  turnIndex: number;
}

interface ClaudeContinuity {
  key: string;
  entry: ContinuityEntry;
  sequence: number;
  promptId: string;
  promptIndex: number;
  turnIndex: number;
}

const entries = new Map<string, ContinuityEntry>();
const TTL_MS = 3_600_000;
const MAX_ENTRIES = 4096;
let sequence = 0;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Called only for non-helper Messages requests to the official upstream.
// State is credential-scoped and advances only after a complete response.
export function beginClaudeContinuity(payload: Record<string, unknown>, credentialId: string, sessionId: string, native: boolean, subagent: boolean): ClaudeContinuity {
  const now = Date.now();
  const key = credentialId + "\0" + sessionId;
  let entry = entries.get(key);
  if (!entry || entry.expiresAt <= now) {
    for (const [id, candidate] of entries) if (candidate.expiresAt <= now) entries.delete(id);
    if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value!);
    entry = { expiresAt: now + TTL_MS, committedSequence: 0, messageId: null, requestId: "", promptId: "", promptIndex: 0, turnIndex: 0 };
  }
  entries.delete(key);
  entries.set(key, entry);
  entry.expiresAt = now + TTL_MS;
  const system = Array.isArray(payload.system) ? record(payload.system[0]) : null;
  let billing = text(system?.text);
  const suppliedPromptId = /\bcc_prompt_id=([^;]+);/.exec(billing)?.[1] || "";
  const explicitPromptId = UUID.test(suppliedPromptId) ? suppliedPromptId.toLowerCase() : "";
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const last = record(messages.at(-1));
  const newPrompt = !last || (last.role === "user" && !(Array.isArray(last.content) && last.content.some((part) => record(part)?.type === "tool_result")));
  const startedNewPrompt = Boolean(entry.promptId) && (explicitPromptId ? explicitPromptId !== entry.promptId : newPrompt);
  const promptId = explicitPromptId || (newPrompt ? randomUUID() : entry.promptId || randomUUID());
  const promptIndex = entry.promptId ? entry.promptIndex + Number(startedNewPrompt) : 0;
  const turnIndex = !entry.promptId || startedNewPrompt ? 1 : entry.turnIndex + 1;
  const state = { key, entry, sequence: ++sequence, promptId, promptIndex, turnIndex };

  if (!native || payload.diagnostics === undefined) payload.diagnostics = { previous_message_id: entry.messageId };
  if (system && billing.startsWith("x-anthropic-billing-header:")) {
    // Keep native counters and other billing fields. The selected credential's
    // previous request, when known, takes precedence over stale caller state.
    if (entry.requestId) billing = billing.replace(/\s*cc_prev_req=[^;]*;/g, "") + " cc_prev_req=" + entry.requestId + ";";
    const fields: [string, string | number][] = [["cc_prompt_id", promptId]];
    if (!subagent) fields.push(["cc_turn_origin", "human"], ["cc_prompt_index", promptIndex], ["cc_turn_index", turnIndex]);
    for (const [name, value] of fields) {
      if (!new RegExp("\\b" + name + "=").test(billing)) billing += " " + name + "=" + value + ";";
    }
    system.text = billing;
  }
  return state;
}

function commit(state: ClaudeContinuity, messageId: string, requestId: string) {
  const { entry } = state;
  if (!messageId || entries.get(state.key) !== entry || entry.expiresAt <= Date.now() || state.sequence <= entry.committedSequence) return;
  entry.committedSequence = state.sequence;
  entry.messageId = messageId;
  entry.requestId = /^req_[A-Za-z0-9_-]{1,36}$/.test(requestId) ? requestId : "";
  entry.promptId = state.promptId;
  entry.promptIndex = state.promptIndex;
  entry.turnIndex = state.turnIndex;
  entry.expiresAt = Date.now() + TTL_MS;
}

// Observe the same bytes consumed by the caller, without teeing the response.
// Truncated/error/cancelled streams never replace the last completed message.
export function observeClaudeContinuityResponse(response: Response, state: ClaudeContinuity | undefined) {
  if (!state || !response.ok || !response.body) return response;
  const sse = (response.headers.get("content-type") || "").includes("text/event-stream");
  const decoder = new TextDecoder();
  let pending = "";
  let messageId = "";
  let failed = false;
  let completed = false;
  const inspect = (raw: string) => {
    if (completed || failed) return;
    try {
      const data = sse ? raw.split(/\r?\n/).filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart()).join("\n") : raw;
      const event = record(JSON.parse(data));
      if (event?.type === "error" || event?.error) failed = true;
      if (event?.type === "message_start") messageId = text(record(event.message)?.id);
      if (event?.type === "message_stop" || (!sse && event?.type === "message" && event.stop_reason)) {
        if (!sse) messageId = text(event?.id);
        completed = true;
        commit(state, messageId, response.headers.get("request-id") || "");
      }
    } catch { /* Malformed responses remain the consumer's validation concern. */ }
  };
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (!completed && !failed) {
        pending += decoder.decode(chunk, { stream: true });
        if (sse) {
          let match;
          while ((match = /\r?\n\r?\n/.exec(pending))) {
            inspect(pending.slice(0, match.index));
            pending = pending.slice(match.index + match[0].length);
          }
        }
      }
      controller.enqueue(chunk);
    },
    flush() {
      if (!completed && !failed) inspect(pending + decoder.decode());
    },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
