import "server-only";
import crypto from "node:crypto";
import { serverConfig } from "@/src/server/config/env";
import { HttpError } from "@/src/server/http/errors";
import { parseClaudeModelSuffixes } from "@/src/server/claude/modelSuffix";
import { CLAUDE_MODEL_POLICIES } from "@/src/server/claude/modelPolicies";
import { requestedAnthropicBetas } from "@/src/server/upstream/anthropicBetas";

type RecordValue = Record<string, unknown>;
export const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Claude Code's own entrypoint labels. Forks opt in through
// CLAUDE_NATIVE_ENTRYPOINTS, as CPA does with native-entrypoints.
const NATIVE_CLAUDE_ENTRYPOINTS = new Set(["cli", "sdk-cli", "sdk-ts", "claude-vscode"]);
const CLAUDE_CLI_USER_AGENT = /^claude-cli\/\d+(?:\.\d+)*(?:\s*\(external,\s*([^,)]+))?/i;
const TITLE_HELPER_MARKERS = [
  "Return a short title", "naming a coding session", "Write the title in the predominant language",
];
const dates = new Map<string, { date: string; expires: number }>();
const budgetByEffort: Record<string, number> = {
  none: 0, auto: -1, minimal: 512, low: 1024, medium: 8192,
  high: 24576, xhigh: 32768, max: 128000,
};

export function record(value: unknown): RecordValue | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : null;
}
export function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}
export function claudePolicy(model: unknown) {
  const id = parseClaudeModelSuffixes(model).baseModel.replace(/-latest$/, "");
  const exact = CLAUDE_MODEL_POLICIES.find((entry) => entry.id === id);
  return exact || CLAUDE_MODEL_POLICIES.find((entry) => entry.id.startsWith(id + "-") && /^\d{8}$/.test(entry.id.slice(id.length + 1))) || null;
}
export function legacyClaudeSystem(model: unknown) {
  const id = text(model);
  return /^(claude-(?:3-[357]|(?:haiku|sonnet|opus)-4(?:-|$)))/.test(id)
    && !/^claude-opus-4-[8-9]/.test(id);
}
export function isClaudeOfficialBaseUrl(baseUrl: string) {
  const url = new URL(baseUrl);
  return url.origin === "https://api.anthropic.com" && !url.username && !url.password;
}
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => text(record(part)?.text)).filter(Boolean).join("\n\n");
}
function userIdentity(payload: RecordValue) {
  const value = text(record(payload.metadata)?.user_id);
  try { return record(JSON.parse(value)); } catch {
    const match = /^user_([a-f0-9]{64})_account_([a-f0-9-]{36})_session_([a-f0-9-]{36})$/i.exec(value);
    return match ? { device_id: match[1], account_uuid: match[2], session_id: match[3] } : null;
  }
}
export function isNativeClaudeCodeRequest(headers: Headers, payload: RecordValue, countTokens = false) {
  const match = CLAUDE_CLI_USER_AGENT.exec(headers.get("user-agent") || "");
  if (!match) return false;
  // "claude-cli/<version>" already identifies the CLI, so a stripped
  // "(external, <label>)" suffix means a wrapper rewrote the UA, not that the
  // client stopped being Claude Code.
  const entrypoint = match[1]?.trim().toLowerCase() || "cli";
  const identity = userIdentity(payload);
  return Boolean(isNativeClaudeEntrypoint(entrypoint)
    && isNativeClaudeXApp(headers.get("x-app"))
    && hasClaudeCodeBeta(headers)
    && (countTokens || (identity && /^[a-f0-9]{64}$/i.test(text(identity.device_id))
      && UUID.test(text(identity.account_uuid)) && UUID.test(text(identity.session_id)))));
}
function isNativeClaudeEntrypoint(entrypoint: string) {
  return NATIVE_CLAUDE_ENTRYPOINTS.has(entrypoint) || serverConfig.claudeNativeEntrypoints.includes(entrypoint);
}
// Native clients send "cli"; subagents and background helpers send "cli-bg".
// Accepting only "cli" made every cli-bg turn look foreign and get cloaked,
// which rewrote its system prompt and cache layout.
function isNativeClaudeXApp(value: string | null) {
  const normalized = (value || "").trim().toLowerCase();
  return normalized === "cli" || normalized === "cli-bg";
}
function hasClaudeCodeBeta(headers: Headers) {
  return (headers.get("anthropic-beta") || "")
    .split(",").some((beta) => beta.trim() === "claude-code-20250219");
}
export function stableUuid(seed: string) {
  const hash = crypto.createHash("sha1").update(seed).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}
export function claudeSessionId(payload: RecordValue, headers: Headers) {
  const metadata = record(payload.metadata);
  const candidates = [
    headers.get("x-claude-code-session-id"), userIdentity(payload)?.session_id,
    headers.get("x-session-id"),
    metadata?.session_id, payload.session_id, payload.conversation_id,
    headers.get("session-id"), headers.get("session_id"),
    payload.prompt_cache_key, record(payload.conversation)?.id, payload.conversation,
  ];
  for (const candidate of candidates) {
    const value = text(candidate);
    if (value) return UUID.test(value) ? value : stableUuid("claude:session:" + value);
  }
  const messages = Array.isArray(payload.messages) ? payload.messages : Array.isArray(payload.input) ? payload.input : [];
  const firstUser = messages
    .find((message) => record(message)?.role === "user");
  const system = payload.system ?? payload.instructions ?? messages.filter((message) =>
    ["system", "developer"].includes(text(record(message)?.role)));
  const root = JSON.stringify(stableValue([payload.tools, system,
    record(firstUser)?.content ?? (typeof payload.input === "string" ? payload.input : null)]));
  const relayKey = (headers.get("authorization") || headers.get("x-api-key") || "").replace(/^Bearer\s+/i, "").trim();
  const digest = crypto.createHash("sha256").update("claude:root:" + relayKey + ":" + root).digest("hex");
  return stableUuid(digest);
}
function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  const item = record(value);
  return item ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, stableValue(item[key])])) : value;
}
export function claudeCacheTtlMs(payload: RecordValue) {
  let ttl = 0;
  function visit(value: unknown) {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    const item = record(value);
    if (!item) return;
    const control = record(item.cache_control);
    if (control?.type === "ephemeral") ttl = Math.max(ttl, control.ttl === "1h" ? 3600000 : 300000);
    for (const [key, child] of Object.entries(item)) {
      if (["system", "tools", "messages", "content"].includes(key)) visit(child);
    }
  }
  visit(payload);
  return ttl || 3600000;
}
// Account affinity must outlive the prompt cache it protects, and it must never
// be as short as the cache TTL: a 5m marker used to expire the binding after a
// five-minute pause, so the next turn landed on a different account with a cold
// cache and rewrote the whole context.
export function claudeSessionAffinityTtlMs(payload: RecordValue) {
  return Math.max(claudeCacheTtlMs(payload), serverConfig.claudeSessionAffinityTtlMs);
}
// A caller that already wrote a 1h marker opted into the 1h pool itself.
export function claudePayloadHasOneHourCache(payload: RecordValue) {
  return hasOneHourMarker(payload);
}
function hasOneHourMarker(value: unknown, depth = 0): boolean {
  if (depth > 12 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((child) => hasOneHourMarker(child, depth + 1));
  const item = value as RecordValue;
  if (text(record(item.cache_control)?.ttl) === "1h") return true;
  return Object.values(item).some((child) => hasOneHourMarker(child, depth + 1));
}
// Subagent signals, as CPA reads them: agent headers, a parent session in the
// caller identity, or the cc_is_subagent billing marker.
export function isClaudeSubagentRequest(headers: Headers, payload: RecordValue) {
  for (const name of ["x-claude-code-agent-id", "x-claude-code-parent-agent-id"]) {
    if ((headers.get(name) || "").trim()) return true;
  }
  if (text(record(payload.metadata)?.user_id).includes("parent_session_id")) return true;
  const system = payload.system;
  const first = typeof system === "string" ? system
    : text(record(Array.isArray(system) ? system[0] : null)?.text);
  return first.includes("cc_is_subagent=true");
}
// Probes and Claude Code's session-title helper write a tiny cache entry, so
// they belong in the 5m pool instead of paying 2x for a 1h write.
export function isClaudeProbeOrHelperRequest(payload: RecordValue) {
  if (isClaudeProbeRequest(payload)) return true;
  const outputConfig = record(payload.output_config);
  const properties = record(record(record(outputConfig?.format)?.schema)?.properties);
  const markers = [...systemTexts(payload), ...roleTexts(payload, "system")];
  const matched = [...markers, ...(properties ? roleTexts(payload) : [])]
    .some(matchesTitleHelper);
  if (properties) return Boolean(properties.title) && Object.keys(properties).length === 1 && matched;
  return markers.some(matchesTitleHelper);
}
export function isClaudeProbeRequest(payload: RecordValue) {
  const maxTokens = payload.max_tokens;
  if (typeof maxTokens !== "number" || maxTokens !== 1) return false;
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  if (tools.length > 0) return false;
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  if (messages.length === 0) return true;
  if (messages.length !== 1) return false;
  const message = record(messages[0]);
  if (!message || text(message.role) !== "user") return false;
  const probes = ["quota", "test", ".", "probe"];
  const content = message.content;
  if (typeof content === "string") return probes.includes(content.trim());
  if (!Array.isArray(content)) return false;
  const parts = content.filter((part) => !text(record(part)?.text).includes("<system-reminder>"));
  if (parts.length !== 1) return false;
  const part = record(parts[0]);
  return probes.includes(text(part?.text)) || (text(part?.text) === "Hi" && part?.cache_control !== undefined);
}
function matchesTitleHelper(value: string) {
  return TITLE_HELPER_MARKERS.some((marker) => value.includes(marker));
}
function systemTexts(payload: RecordValue) {
  const system = payload.system;
  if (typeof system === "string") return system.trim() ? [system] : [];
  if (!Array.isArray(system)) return [];
  return system.map((part) => text(record(part)?.text)).filter(Boolean);
}
function roleTexts(payload: RecordValue, role?: string) {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const out: string[] = [];
  for (const raw of messages) {
    const message = record(raw);
    if (!message || (role && text(message.role) !== role)) continue;
    const content = message.content;
    if (typeof content === "string") { if (content.trim()) out.push(content); continue; }
    if (!Array.isArray(content)) continue;
    for (const part of content) out.push(text(record(part)?.text));
  }
  return out.filter(Boolean);
}
export function applyClaudeCredentialIdentity(
  payload: RecordValue,
  identity: { accountId: string; deviceId: string; sessionId: string },
) {
  if (!identity.accountId) {
    throw new HttpError(502, "claude_account_id_missing", "Claude credential has no account ID; refresh or re-import the credential");
  }
  const extras = { ...(userIdentity(payload) || {}) };
  delete extras.device_id; delete extras.account_uuid; delete extras.session_id;
  payload.metadata = {
    ...(record(payload.metadata) || {}),
    user_id: JSON.stringify({
      device_id: identity.deviceId, account_uuid: identity.accountId, session_id: identity.sessionId, ...extras,
    }),
  };
}
export function applyClaudeThinkingEffort(payload: RecordValue, rawEffort: unknown) {
  let effort = text(rawEffort).toLowerCase();
  if (!effort) return;
  const policy = claudePolicy(payload.model);
  const output = { ...(record(payload.output_config) || {}) };
  const levels = policy?.thinking?.levels || [];
  if (effort === "-1") effort = "auto";
  if (effort === "0") effort = "none";
  if (effort === "none") {
    if (policy?.thinking?.zero_allowed === false) {
      throw new HttpError(400, "unsupported_thinking_effort", "This Claude model does not support disabling thinking");
    }
    payload.thinking = { type: policy?.thinking?.disable_type || "disabled" };
    delete output.effort;
  } else if (levels.length > 0) {
    if (/^\d+$/.test(effort)) {
      const budget = Number(effort);
      effort = budget <= 1024 ? "low" : budget <= 8192 ? "medium" : budget <= 24576 ? "high" : "xhigh";
    }
    if (effort === "minimal") effort = "low";
    if (!levels.includes(effort) && effort === "xhigh") effort = "high";
    if (effort !== "auto" && !levels.includes(effort)) {
      throw new HttpError(400, "unsupported_thinking_effort", "Unsupported Claude thinking effort: " + effort);
    }
    payload.thinking = { type: "adaptive" };
    if (effort !== "auto") output.effort = effort;
    else delete output.effort;
  } else {
    const requested = /^\d+$/.test(effort) ? Number(effort) : budgetByEffort[effort];
    if (requested === undefined) throw new HttpError(400, "unsupported_thinking_effort", "Unsupported Claude thinking effort: " + effort);
    const maxTokens = Number(payload.max_tokens) || 32000;
    const budget = Math.min(Math.max(policy?.thinking?.min || 1024, requested < 0 ? 8192 : requested),
      policy?.thinking?.max || 128000, maxTokens - 1);
    payload.thinking = { type: "enabled", budget_tokens: budget };
    delete output.effort;
  }
  if (Object.keys(output).length) payload.output_config = output;
  else delete payload.output_config;
}
export function applyClaudeModelOptions(payload: RecordValue) {
  const parsed = parseClaudeModelSuffixes(payload.model);
  payload.model = parsed.baseModel;
  if (parsed.hasThinkingSuffix) applyClaudeThinkingEffort(payload, parsed.thinkingEffort);
  if (parsed.hasContextSuffix) {
    const betas = Array.isArray(payload.betas) ? payload.betas : [];
    payload.betas = [...new Set([...betas, "context-1m-2025-08-07"])];
  }
}
function currentDate(sessionId: string) {
  const now = Date.now();
  const existing = dates.get(sessionId);
  if (existing && existing.expires > now) {
    existing.expires = now + 7 * 86400000;
    return existing.date;
  }
  if (dates.size > 10000) {
    for (const [id, entry] of dates) if (entry.expires <= now) dates.delete(id);
    if (dates.size > 10000) dates.delete(dates.keys().next().value!);
  }
  const date = new Date(now).toISOString().slice(0, 10);
  dates.set(sessionId, { date, expires: now + 7 * 86400000 });
  return date;
}
function insertBeforeText(content: unknown, blocks: RecordValue[]) {
  const parts = typeof content === "string" ? [{ type: "text", text: content }]
    : Array.isArray(content) ? [...content] : [];
  let index = 0;
  while (record(parts[index])?.type === "tool_result") index++;
  parts.splice(index, 0, ...blocks);
  return parts;
}
function claudeCliVersion(userAgent: string) {
  return /claude-cli\/([\d.]+)/.exec(userAgent)?.[1] || "2.1.354";
}
// Claude Code's 3-character build fingerprint in cc_version, over its first user message.
function claudeBuildHash(fingerprintText: string, version: string) {
  // Native JavaScript indices sample UTF-16 code units, not Unicode code points.
  return crypto.createHash("sha256").update("59cf53e54c78" + [4, 7, 20].map((i) => fingerprintText[i] || "0").join("") + version).digest("hex").slice(0, 3);
}
// Claude Code's build fingerprint hashes the first text block of the first user message,
// not the <system-reminder> blocks the CLI injects ahead of it on the wire.
function claudeFingerprintText(content: unknown) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  for (const part of content) {
    const item = record(part);
    if (item?.type === "text" && typeof item.text === "string" && !item.text.startsWith("<system-reminder>")) return item.text;
  }
  return "";
}
// Identity sentences the CLI writes only when it runs as an Agent SDK client.
const CLAUDE_AGENT_SDK_IDENTITIES = new Set([
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
  "You are Claude Code, Anthropic's official CLI for Claude, running within the Claude Agent SDK.",
]);
// A native caller's billing block names its own CLI version and entrypoint. Relay sends
// its own Claude Code profile, so the block is restated for that profile; the caller's
// other billing fields stay, and CCH is signed afterwards over the result.
// The caller's build hash is correct for its own version, so it is kept when the version
// already matches Relay's and recomputed only when the version changes.
// A caller that is not the interactive CLI (sdk-cli, sdk-ts, claude-vscode, ...) leaves
// as the interactive CLI in all three places the CLI states it together: the entrypoint,
// the turn origin and the identity sentence. Any one of them alone is a combination the
// real CLI never sends.
export function alignClaudeBillingVersion(payload: RecordValue, userAgent: string) {
  const system = Array.isArray(payload.system) ? payload.system : [];
  const first = record(system[0]);
  const billing = text(first?.text);
  if (!first || !billing.startsWith("x-anthropic-billing-header:")) return;
  let next = String(first.text);
  const version = claudeCliVersion(userAgent);
  const caller = /cc_version=([^;]*);/.exec(next)?.[1] ?? "";
  if (caller && caller.slice(0, caller.lastIndexOf(".")) !== version) {
    const firstUser = (Array.isArray(payload.messages) ? payload.messages as RecordValue[] : []).find((message) => message.role === "user");
    next = next.replace(/cc_version=[^;]*;/, "cc_version=" + version + "." + claudeBuildHash(claudeFingerprintText(firstUser?.content), version) + ";");
  }
  const entrypoint = /cc_entrypoint=([^;]*);/.exec(next)?.[1];
  if (entrypoint !== undefined && entrypoint !== "cli") {
    next = next.replace(/cc_entrypoint=[^;]*;/, "cc_entrypoint=cli;").replace(/cc_turn_origin=sdk;/, "cc_turn_origin=human;");
    for (const block of system.slice(1)) {
      const item = record(block);
      if (item && CLAUDE_AGENT_SDK_IDENTITIES.has(text(item.text))) item.text = CLAUDE_CODE_IDENTITY;
    }
  }
  first.text = next;
}
export function cloakClaudeRequest(
  payload: RecordValue,
  input: { native: boolean; sessionId: string; userAgent: string; explicitCache: boolean; workload: string },
) {
  if (input.native) return payload;
  const original = typeof payload.system === "string" ? [{ type: "text", text: payload.system }]
    : Array.isArray(payload.system) ? payload.system : [];
  const forwarded = original.filter((block) => {
    const item = record(block);
    if (!item || item.type !== "text") throw new HttpError(400, "invalid_system_block", "Claude system instructions support text blocks only");
    return text(item.text) && !text(item.text).startsWith("x-anthropic-billing-header:")
      && text(item.text) !== CLAUDE_CODE_IDENTITY;
  });
  const version = claudeCliVersion(input.userAgent);
  const messages = Array.isArray(payload.messages) ? payload.messages as RecordValue[] : [];
  const firstUserIndex = messages.findIndex((message) => message.role === "user");
  const firstUser = messages[firstUserIndex];
  const billing = "x-anthropic-billing-header: cc_version=" + version + "." + claudeBuildHash(contentText(firstUser?.content), version)
    + "; cc_entrypoint=cli; cch=00000;" + (input.workload ? " cc_workload=" + input.workload + ";" : "");
  payload.system = [
    { type: "text", text: billing },
    { type: "text", text: CLAUDE_CODE_IDENTITY, ...(input.explicitCache ? {} : { cache_control: { type: "ephemeral" } }) },
  ];
  if (firstUser) {
    if (legacyClaudeSystem(payload.model)) {
      firstUser.content = insertBeforeText(firstUser.content, forwarded.map((block) => ({
        type: "text", text: "<system-reminder>\n" + record(block)!.text + "\n</system-reminder>",
        ...(input.explicitCache && record(block)?.cache_control ? { cache_control: record(block)!.cache_control } : {}),
      })));
    } else {
      let insertion = firstUserIndex + 1;
      while (messages[insertion]?.role === "user") insertion++;
      messages.splice(insertion, 0, ...forwarded.map((block) => ({
        role: "system", content: [{ ...record(block), ...(input.explicitCache ? {} : { cache_control: { type: "ephemeral" } }) }],
      })));
    }
    const reminder = "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n# currentDate\nToday's date is "
      + currentDate(input.sessionId) + ".\n\n      IMPORTANT: this context may or may not be relevant to your tasks. You should not respond to this context unless it is highly relevant to your task.\n</system-reminder>\n\n";
    firstUser.content = insertBeforeText(firstUser.content, [{ type: "text", text: reminder }]);
    if (!input.explicitCache && Array.isArray(firstUser.content)) {
      const actual = firstUser.content.find((block) => record(block)?.type === "text" && !text(record(block)?.text).startsWith("<system-reminder>"));
      if (record(actual) && text(record(actual)?.text)) record(actual)!.cache_control = { type: "ephemeral" };
    }
  }
  payload.messages = messages;
  const thinking = record(payload.thinking);
  if (thinking && ["adaptive", "enabled"].includes(text(thinking.type))) {
    if (!payload.context_management) payload.context_management = { edits: [{ type: "clear_thinking_20251015", keep: "all" }] };
    if (thinking.display === undefined && claudeModelUsesProgressDisplay(payload.model)) thinking.display = "updates";
  }
  // CPA's cross-model refusal fallbacks are opt-in. A caller's own fallbacks
  // stay intact; Relay must not silently select another model by default.
  return payload;
}
export function relocateClaudeCountSystem(payload: RecordValue, native: boolean) {
  const blocks = typeof payload.system === "string" ? [{ type: "text", text: payload.system }]
    : Array.isArray(payload.system) ? payload.system : [];
  const caller = blocks.filter((block) => text(record(block)?.text)
    && !text(record(block)?.text).startsWith("x-anthropic-billing-header:")
    && text(record(block)?.text) !== CLAUDE_CODE_IDENTITY);
  if (native) {
    if (caller.length) payload.system = caller;
    else delete payload.system;
    return payload;
  }
  delete payload.system;
  const messages = Array.isArray(payload.messages) ? payload.messages as RecordValue[] : [];
  const index = messages.findIndex((message) => message.role === "user");
  if (index < 0 || caller.length === 0) return payload;
  if (legacyClaudeSystem(payload.model)) {
    messages[index].content = insertBeforeText(messages[index].content, caller.map((block) => ({
      type: "text", text: "<system-reminder>\n" + record(block)!.text + "\n</system-reminder>",
    })));
  } else {
    let insertion = index + 1;
    while (messages[insertion]?.role === "user") insertion++;
    messages.splice(insertion, 0, ...caller.map((block) => ({ role: "system", content: [block] })));
  }
  return payload;
}

export function normalizeClaudeSampling(payload: RecordValue, native: boolean) {
  const active = ["enabled", "adaptive", "auto"].includes(text(record(payload.thinking)?.type));
  if (!native) { delete payload.temperature; delete payload.top_p; if (active) delete payload.top_k; }
  else if (active) {
    if (payload.temperature !== undefined && payload.temperature !== 1) delete payload.temperature;
    if (payload.top_p !== undefined && Number(payload.top_p) < 0.95) delete payload.top_p;
    delete payload.top_k;
  } else if (payload.temperature !== undefined) delete payload.top_p;
}
// Relay owns the Claude Code client profile on OAuth, for native callers too: the
// caller's betas only opt into features its body can use, never copied as a list.
// Baseline and wire order follow CPA 49290bd / Claude Code 2.1.354. In particular,
// role=system no longer enables mid-conversation-system without an explicit opt-in.
export function claudeBetas(payload: RecordValue, source: string | null, extra: string[], headers = new Headers()) {
  const requested = requestedAnthropicBetas(source, extra);
  const values: string[] = [];
  const add = (beta: string, condition = true) => { if (condition && !values.includes(beta)) values.push(beta); };
  const probe = isClaudeProbeRequest(payload);
  const helper = isClaudeProbeOrHelperRequest(payload);
  const model = text(payload.model).toLowerCase();
  const haiku55 = /^claude-haiku-5(?:-5|\.5)(?:-|\[|$)/.test(model);
  const thinking = record(payload.thinking);
  const progress = claudeModelUsesProgressDisplay(model);
  const messages = (Array.isArray(payload.messages) ? payload.messages : []).map(record).filter((m): m is RecordValue => Boolean(m));
  add("claude-code-20250219", !probe && !haiku55);
  add("oauth-2025-04-20");
  add("context-1m-2025-08-07", requested.has("context-1m-2025-08-07"));
  add("interleaved-thinking-2025-05-14");
  add("redact-thinking-2026-02-12", thinking?.display === undefined);
  add("context-management-2025-06-27");
  add("prompt-caching-scope-2026-01-05");
  add("claude-code-20250219", !probe && haiku55);
  const modern = !legacyClaudeSystem(payload.model);
  const sonnet5 = /^claude-sonnet-5(?:-|\[|$)/.test(model) && !/^claude-sonnet-5-[56](?:-|\[|$)/.test(model);
  const perTurn = progress && !sonnet5;
  add("mid-conversation-system-2026-04-07", modern && requested.has("mid-conversation-system-2026-04-07"));
  add("per-turn-control-2026-07-01", perTurn || requested.has("per-turn-control-2026-07-01"));
  add("timing-2026-09-09", requested.has("timing-2026-09-09") || (!haiku55 && perTurn &&
    (record(payload.output_config)?.timing !== undefined || messages.some((m) => record(m.output_config)?.timing !== undefined))));
  add("mid-conversation-tool-changes-2026-07-01", modern && !sonnet5);
  add("inline-tools-2026-09-15", modern && (requested.has("inline-tools-2026-09-15") || messages.some((m) =>
    Array.isArray(m.content) && m.content.some((part) => record(part)?.type === "tool_addition" && record(record(part)?.tool)?.definition !== undefined))));
  const tools = Array.isArray(payload.tools) ? payload.tools as RecordValue[] : [];
  add("advisor-tool-2026-03-01", tools.some((t) => text(t.type).startsWith("advisor_")) || requested.has("advisor-tool-2026-03-01"));
  add("tool-provenance-2026-10-26", (!probe && !helper) || requested.has("tool-provenance-2026-10-26"));
  add("thinking-token-count-2026-05-13", !probe || requested.has("thinking-token-count-2026-05-13"));
  add("advanced-tool-use-2025-11-20", tools.some((t) => text(t.type).startsWith("tool_search_tool_") || t.defer_loading || t.input_examples || t.allowed_callers) || requested.has("advanced-tool-use-2025-11-20"));
  add("mid-conversation-system-clear-at-2026-08-21", modern && (progress || requested.has("mid-conversation-system-clear-at-2026-08-21") || messages.some((m) => m.clear_at !== undefined)));
  add("effort-2025-11-24", !helper && (!model.includes("haiku") || haiku55) && thinking?.type !== "disabled");
  add("dangerous-tool-use-2026-09-03", payload.safeguards !== undefined || requested.has("dangerous-tool-use-2026-09-03"));
  add("server-side-fallback-2026-06-01", !helper && (payload.fallbacks !== undefined || requested.has("server-side-fallback-2026-06-01")));
  add("fallback-credit-2026-06-01", payload.fallbacks !== undefined || payload.fallback_credit_token !== undefined || requested.has("fallback-credit-2026-06-01"));
  add("structured-outputs-2025-12-15", record(payload.output_config)?.format !== undefined || requested.has("structured-outputs-2025-12-15"));
  add("thinking-binding-controls-2026-08-01", thinking?.block_binding !== undefined || requested.has("thinking-binding-controls-2026-08-01") || (!helper && progress && thinking?.type !== "disabled"));
  add("thinking-display-updates-2026-08-18", !helper && thinking?.type !== "disabled" && (thinking?.display === "updates" || requested.has("thinking-display-updates-2026-08-18")));
  add("thinking-resumption-2026-07-17", requested.has("thinking-resumption-2026-07-17"));
  add("fast-mode-2026-02-01", payload.speed === "fast" || requested.has("fast-mode-2026-02-01"));
  add("afk-mode-2026-01-31", requested.has("afk-mode-2026-01-31"));
  add("extended-cache-ttl-2025-04-11", !helper && (!isClaudeSubagentRequest(headers, payload) || requested.has("extended-cache-ttl-2025-04-11") || hasOneHourMarker(payload)));
  add("prompt-caching-evict-2026-05-12", JSON.stringify(payload).includes('"evict_on_complete"') || requested.has("prompt-caching-evict-2026-05-12"));
  add("cache-diagnosis-2026-04-07", Boolean(record(payload.diagnostics)));
  add("message-threads-2026-08-12", Boolean(record(payload.thread)) || requested.has("message-threads-2026-08-12"));
  return values.join(",");
}

export function claudeModelUsesProgressDisplay(model: unknown) {
  return /^claude-(?:(?:opus|sonnet)-5-(?:5|6)|fable-5[-.][12]|haiku-5[-.]5|sonnet-5)(?:-|\[|$)/.test(text(model).toLowerCase());
}
