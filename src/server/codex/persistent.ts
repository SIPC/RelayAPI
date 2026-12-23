import "server-only";

import { createHash } from "node:crypto";
import { HttpError } from "@/src/server/http/errors";
import { codexPersistentCatalog } from "@/src/server/codex/persistentCatalog";

type Json = Record<string, unknown>;
const day = 86400000;
const starts = new Map<string, { start: number; expires: number }>();
const turns = new WeakMap<Json, { scope: string; start: number }>();
const object = (v: unknown): Json => v && typeof v === "object" && !Array.isArray(v) ? v as Json : {};
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ") + " UTC";
const message = (text: string) => ({ type: "message", role: "developer", content: [{ type: "input_text", text }] });
const texts = (item: Json) => typeof item.content === "string" ? [item.content] :
  Array.isArray(item.content) ? item.content.map(p => object(p).text).filter((t): t is string => typeof t === "string") : [];
const final = (item: Json) => item.role === "assistant" && item.phase !== "commentary";
const toolId = (items: Json[]) => items.find(i =>
  ["function_call", "custom_tool_call", "computer_call", "shell_call", "apply_patch_call"].includes(String(i.type)) && typeof i.call_id === "string" && i.call_id !== "")?.call_id;

export const hasPersistentTurn = (payload: Json) => turns.has(payload);

function remember(key: string, start: number, now: number) {
  for (const [k, entry] of starts) if (entry.expires <= now) starts.delete(k);
  if (starts.has(key)) return;
  if (starts.size >= 4096) starts.delete(starts.keys().next().value!);
  starts.set(key, { start, expires: start + 2 * day });
}

function utcTimestamp(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]00:00)$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(Date.parse(value)).toISOString().slice(0, 19) === value.slice(0, 19);
}

export function rememberPersistentToolCall(payload: Json, response: unknown) {
  const turn = turns.get(payload);
  if (!turn?.scope) return;
  const root = object(response);
  const output = object(root.response ?? root).output;
  if (!Array.isArray(output)) return;
  const id = toolId(output.map(object));
  if (id) remember(hash([turn.scope, id]), turn.start, Date.now());
}

/** Explicit SDK conversion only. Native Codex context and disabled effort do not activate it. */
export function applyCodexPersistent(payload: Json, options: {
  caller?: string; headers?: Headers; native?: boolean; compact?: boolean; transport?: "http" | "websocket";
  now?: number; countOnly?: boolean;
} = {}) {
  if (options.native) return;
  const original = typeof payload.input === "string" ? [{ role: "user", content: payload.input }] : payload.input;
  const items = Array.isArray(original) ? original.map(object) : [];
  const hasSetting = (v: Json) => Object.hasOwn(object(object(v.reasoning).experimental), "persistent");
  if (!hasSetting(payload) && !items.some(i => i.type === "reasoning_deadline" || i.type === "configuration_update" && hasSetting(i))) return;
  let active = false;
  let seen = false;
  const apply = (value: Json): Json => {
    const reasoning = object(value.reasoning);
    const experimental = object(reasoning.experimental);
    if (!hasSetting(value)) {
      if (typeof reasoning.effort === "string" && reasoning.effort.trim()) active = false;
      return value;
    }
    if (object(experimental.persistent).deadline !== "24h") throw new HttpError(400, "invalid_persistent", "reasoning.experimental.persistent.deadline must be 24h");
    if (reasoning.effort !== undefined && reasoning.effort !== null) throw new HttpError(400, "invalid_persistent", "Omit reasoning.effort or set it to null when enabling persistent reasoning");
    active = seen = true;
    const nextExperimental = { ...experimental };
    delete nextExperimental.persistent;
    const next = { ...reasoning, effort: "disabled", experimental: nextExperimental };
    if (!Object.keys(nextExperimental).length) delete (next as Json).experimental;
    return { ...value, reasoning: next };
  };
  Object.assign(payload, apply(payload));
  let explicit: unknown;
  const translated: Json[] = [];
  for (let item of items) {
    if (item.type === "configuration_update") item = apply(item);
    if (item.type === "reasoning_deadline") { explicit = item.deadline ?? null; continue; }
    if (item.type === "clock_call" || item.type === "clock_call_output") continue;
    if (final(item)) explicit = undefined;
    translated.push(item);
  }
  if (seen || translated.length !== items.length) {
    const tools = Array.isArray(payload.tools) ? payload.tools : [];
    const hostedClock = tools.some(t => object(t).type === "clock");
    if (active && !hostedClock) throw new HttpError(400, "invalid_persistent", "Persistent reasoning requires a hosted clock tool");
    if (Array.isArray(payload.tools)) payload.tools = tools.filter(t => object(t).type !== "clock");
    const choice = object(payload.tool_choice);
    if (choice.type === "allowed_tools" && Array.isArray(choice.tools)) {
      const kept = choice.tools.filter(t => object(t).type !== "clock");
      if (kept.length !== choice.tools.length) {
        if (kept.length) payload.tool_choice = { ...choice, tools: kept };
        else delete payload.tool_choice;
      }
    } else if (choice.type === "clock" || payload.tool_choice === "required" && Array.isArray(payload.tools) && !payload.tools.length) delete payload.tool_choice;
  }
  payload.input = translated;
  if (!active) return;
  // An explicit native effort suffix wins over the translated SDK setting.
  if (/\((?:disabled|none|auto|minimal|low|medium|high|xhigh|\d+)\)$/i.test(String(payload.model))) return;
  const template = Object.hasOwn(codexPersistentCatalog, String(payload.model))
    ? codexPersistentCatalog[String(payload.model) as keyof typeof codexPersistentCatalog] : undefined;
  if (!template) throw new HttpError(400, "unsupported_persistent_model", "Persistent mode requires a supported Codex model with a complete client template");
  let cutoff: number | undefined;
  if (explicit !== undefined) {
    if (!utcTimestamp(explicit)) {
      throw new HttpError(400, "invalid_persistent", "reasoning_deadline.deadline must be a UTC RFC 3339 timestamp");
    }
    cutoff = Date.parse(explicit);
  }
  if (options.compact || payload.generate === false) return;
  if (payload.previous_response_id) throw new HttpError(options.transport === "websocket" ? 409 : 400,
    options.transport === "websocket" ? "previous_response_not_found" : "invalid_persistent", "Codex OAuth persistent reasoning requires full input without previous_response_id");
  if (!Array.isArray(original)) throw new HttpError(400, "invalid_persistent", "Persistent mode requires full conversation input");
  let prefix = 0, user = -1;
  let hasMode = false, hasBudget = false, pendingBudget = false, newTurn = true, hasReminder = false;
  const kept: Json[] = [];
  for (const item of translated) {
    const parts = texts(item);
    const reminder = parts.length === 1 ? /^<current_time_reminder>It is (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC\.<\/current_time_reminder>$/.exec(parts[0]) : null;
    if (item.role === "developer" && parts.length === 1 &&
        (typeof item.content === "string" || Array.isArray(item.content) && item.content.length === 1 && object(item.content[0]).type === "input_text") &&
        reminder && utcTimestamp(`${reminder[1]}T${reminder[2]}Z`)) continue;
    const i = kept.length;
    kept.push(item);
    hasReminder = false;
    if (i === prefix && (item.role === "developer" || item.role === "system")) prefix++;
    if (final(item)) newTurn = true;
    if (item.role === "user" && newTurn) {
      user = i; hasBudget = pendingBudget; pendingBudget = false; newTurn = false;
    }
    if (item.role !== "developer") continue;
    for (const raw of parts) {
      const part = raw.trim();
      if (part.startsWith("<persistent_mode>") && part.endsWith("</persistent_mode>")) hasMode = true;
      if (part.startsWith("<developer_instructions>") && part.includes("</developer_instructions>\n\nThe task deadline is ") && part.endsWith(".")) {
        if (newTurn) pendingBudget = true; else hasBudget = true;
      }
      if (part.startsWith("<current_time_reminder>") && part.endsWith("</current_time_reminder>")) hasReminder = true;
    }
  }
  if (user < 0) user = prefix;
  hasBudget ||= pendingBudget;
  const now = options.now ?? Date.now();
  const caller = options.caller || "";
  const headers = options.headers;
  const ids = ["x-session-id", "session-id", "session_id"].map(k => headers?.get(k)).filter((v): v is string => v !== null && v !== undefined);
  const normalized = ids.map(id => id.trim());
  const session = ids.every(id => !/\p{Cc}/u.test(id) && Buffer.byteLength(id.trim()) <= 256) &&
    new Set(normalized).size === 1 ? normalized[0] : "";
  const scope = caller ? hash([caller, payload.model, "persistent-call"]) : "";
  const id = toolId(kept.slice(user + 1));
  const key = session && caller ? hash([caller, payload.model, session,
    kept.slice(0, user + 1).filter(i => i.role === "user").map(i => {
      const content = i.content;
      return Array.isArray(content) && content.length === 1 && object(content[0]).type === "input_text" ? object(content[0]).text : content;
    })]) : id && scope ? hash([scope, id]) : "";
  const saved = key ? starts.get(key) : undefined;
  const start = saved && saved.expires > now ? saved.start : now;
  if (!hasBudget && cutoff === undefined) {
    if (key && !options.countOnly) remember(key, start, now);
    cutoff = start + day;
  }
  if (scope && !options.countOnly) turns.set(payload, { scope, start: cutoff === undefined ? start : cutoff - day });
  const names = new Set((Array.isArray(payload.tools) ? payload.tools : []).map(t => object(t).name));
  const mode = template.instructions.replace("{{ async_message_tool }}", names.has("send_message_to_user_async") ? "`send_message_to_user_async`" : "the client's progress channel")
    .replace("{{ up_next }}", names.has("update_up_next") ? "Call `update_up_next` before sleep. Immediately before sleeping, set a concise casual first-person description of what you will do after waking; include history_summary only when meaningful progress occurred. Clear Up Next when active work resumes.\n\n" : "");
  const budget = template.budget.replace("{{ clock }}", names.has("clock.curr_time") ? "clock.curr_time" : "the latest UTC time reminder");
  const out: Json[] = [];
  for (let i = 0; i <= kept.length; i++) {
    if (!hasMode && i === prefix) out.push(message(`<persistent_mode>\n${mode}\n</persistent_mode>`));
    if (!hasBudget && i === user) out.push(message(`<developer_instructions>${budget}</developer_instructions>\n\nThe task deadline is ${utc(cutoff!)}.`));
    if (i < kept.length) out.push(kept[i]);
  }
  if (!hasReminder) out.push(message(`<current_time_reminder>It is ${utc(now)}.</current_time_reminder>`));
  payload.input = out;
}
