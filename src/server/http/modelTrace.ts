import "server-only";
import { createHmac, createSecretKey, type KeyObject } from "node:crypto";
import { randomId } from "@/src/server/services/crypto";
import { hostname } from "node:os";
import { getEncryptionSecret } from "@/src/server/config/env";
import type { StageTimer } from "@/src/server/http/stageTimer";
import { observations } from "@/src/server/repositories/observationQueue";

type Value = Record<string, unknown>;
export type ModelMatchStatus = "match" | "mismatch" | "missing" | "unknown";
type Context = { account: string; channel: string; route: string; protocol: string; session?: unknown };
const obj = (v: unknown) => v && typeof v === "object" ? v as Value : undefined;
const model = (v: unknown) => typeof v === "string" && !/^(sk-|bearer|eyJ)/i.test(v.trim()) && /^[\w.:/()+-]{1,128}$/.test(v.trim()) ? v.trim() : null;
const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
const nodeId = process.env.RELAY_OBSERVATION_NODE || hostname();
const stableRefs = new Map<string,string>();
let activeSecret: string | undefined;
let observationKey: KeyObject | undefined;
function ref(domain: string, value: unknown) {
  if (!value || typeof value !== "string" || value.length > 512) return null;
  const stable = domain === "account" || domain === "channel" || domain === "key" || domain === "node";
  const label = `${domain}:${value}`;
  const cached = stable && stableRefs.get(label);
  if (cached) return cached;
  const key = observationKey ??= createSecretKey(activeSecret ? Buffer.from(activeSecret) :
    createHmac("sha256", getEncryptionSecret()).update("relay:model-observation:v1").digest());
  const result = createHmac("sha256", key).update(label).digest("hex").slice(0, 24);
  if (stable) {
    if (stableRefs.size >= 512) stableRefs.clear();
    stableRefs.set(label,result);
  }
  return result;
}

class Gaps {
  bins?: Uint32Array;
  zero = 0;
  short = 0;
  n = 0;
  pauses = 0;
  add(ms: number) {
    this.n++;
    if (ms === 0) { this.zero++; return; }
    if (ms <= .125) { this.short++; return; }
    if (ms > 250) this.pauses++;
    if (ms <= 60000) {
      const i = 1 + Math.ceil(Math.log(ms * 8) / Math.log(1.2));
      (this.bins ??= new Uint32Array(74))[i]++;
    }
  }
  percentile(p: number, merged: number) {
    let left = Math.ceil((this.n + merged) * p) - merged - this.zero;
    if (left <= 0) return 0;
    if ((left -= this.short) <= 0) return .125;
    if (this.bins) for (let i = 2; i < 74; i++) if ((left -= this.bins[i]) <= 0) return i === 73 ? 60000 : 0.125 * 1.2 ** (i - 1);
    return null;
  }
  stats(merged = 0) {
    return this.n + merged ? [this.percentile(.5,merged), this.percentile(.9,merged), this.pauses] : null;
  }
}

// The timer belongs to one downstream request. A fallback gets a fresh clock and parser state.
export function startAttempt(timer: StageTimer | undefined, payload: Value, context: Context) {
  const mode = process.env.RELAY_MODEL_OBSERVATION_MODE ?? "identity";
  if (!timer || !["collect", "shadow", "drift", "identity"].includes(mode)) return;
  try {
    const previous = timer.modelTrace;
    previous?.finish("retry");
    const trace = new ModelTrace(payload, timer.requestModel, timer.keyRef, context,
      previous?.id ?? randomId("reqlog"), (previous?.attempt ?? 0) + 1);
    timer.modelTrace = trace;
    return trace;
  } catch { observations.errors++; }
}

export class ModelTrace {
  readonly id: string;
  readonly attempt: number;
  private readonly started = Date.now();
  private readonly now: () => number;
  private readonly meta;
  private readonly changes: [string,string | null,string,number][] = [];
  private declared?: string;
  private conflict = false;
  private readonly last = new Map<string, string>();
  readonly flags = new Set<string>();
  private readonly reads = new Gaps();
  private toolGaps?: Gaps;
  private status: number | null = null;
  private safety: string | null = null;
  private requestRef: string | null = null;
  private responseRef: string | null = null;
  private header: number | null = null;
  private firstByte: number | null = null;
  private firstEvent: number | null = null;
  private firstTool: number | null = null;
  private firstSummary: number | null = null;
  private firstText: number | null = null;
  private lastText: number | null = null;
  private firstBytes = 0;
  private bytes = 0;
  private readAt = 0;
  private toolReads = 0;
  private lastToolRead = 0;
  private lastTool = 0;
  private readId = 0;
  private lastTextRead = 0;
  private textReads = 0;
  private textEvents = 0;
  private summaryEvents = 0;
  private toolEvents = 0;
  private metadataEvents = 0;
  private outputIndex: number | null = null;
  private usage: (number | null)[] = [null,null,null,null];
  private ended = false;
  private terminal?: string;
  private terminalMs?: number;

  constructor(payload: Value, requested: unknown, key: unknown, ctx: Context, id: string, attempt: number, clock = () => performance.now()) {
    this.id = id;
    this.attempt = attempt;
    const secret = process.env.RELAY_OBSERVATION_SECRET;
    if (activeSecret !== secret) { activeSecret = secret; observationKey = undefined; stableRefs.clear(); }
    const tools = Array.isArray(payload.tools) ? payload.tools.length : 0;
    let effort = obj(payload.reasoning)?.effort ?? payload.reasoning_effort;
    let image = false;
    const items = payload.input ?? payload.messages;
    let budget = 512;
    if (Array.isArray(items)) for (const item of items) {
      if (--budget < 0) break;
      if (item?.type === "configuration_update") effort = item.reasoning?.effort ?? effort;
      if (item?.type === "input_image") image = true;
      if (!image && Array.isArray(item?.content)) for (const part of item.content) {
        if (--budget < 0) break;
        if (part?.type === "input_image" || part?.type === "image_url") { image = true; break; }
      }
    }
    if (budget < 0) { this.flags.add("input_truncated"); effort = null; }
    this.meta = {
      account: ref("account", ctx.account) ?? "unknown", channel: ref("channel", ctx.channel),
      node: ref("node", nodeId), protocol: ctx.protocol,
      requested: model(requested), forwarded: model(payload.model),
      effort: typeof effort === "string" && /^(none|disabled|auto|minimal|low|medium|high|xhigh|max)$/.test(effort) ? effort : null,
      dimensions: { key_ref: ref("key", key), session_ref: ref("session", ctx.session), route_class: ctx.route,
        service_tier: typeof payload.service_tier === "string" && /^(default|auto|flex|priority|scale)$/.test(payload.service_tier) ? payload.service_tier : null,
        task_class: budget < 0 ? "unknown" : image ? tools ? "mixed" : "image" : tools ? "tools" : "text",
        tool_count_bin: !tools ? "0" : tools <= 8 ? "1-8" : "9+", parser_version: 1 },
    };
    if (ctx.protocol === "unsupported") this.flags.add("unsupported");
    const origin = clock();
    this.now = () => clock() - origin;
  }

  http(headers: Headers | Value, status: number) {
    try {
      this.header = this.now();
      this.status = status;
      if (headers instanceof Headers) {
        this.requestRef = ref("request", headers.get("x-request-id") || headers.get("request-id"));
        this.safety = model(headers.get("x-codex-safety-buffering-faster-model"));
        for (const key of ["openai-model", "x-openai-model"]) {
          const value = headers.get(key);
          if (value) this.headers({[key]:value}, "http", "http", this.header);
        }
      } else this.headers(headers, "http", "http", this.header);
      if (status >= 300) this.finish("http_error");
    } catch { this.disable(); }
  }

  resumeRead() {
    if (this.readId && this.now() - this.readAt > 250) this.flags.add("backpressure");
  }

  readChunk() {
    if (this.ended) return;
    this.readId++;
    this.readAt = this.now();
    this.firstByte ??= this.readAt;
  }

  private add(value: unknown, source: string, event: string, ms: number) {
    const name = model(value);
    if (!name || this.last.get(source) === name) return;
    this.declared ??= name;
    if (this.declared !== name) this.conflict = true;
    if (this.last.has(source) && event !== "http") this.flags.add("stream_changed");
    this.last.set(source, name);
    if (this.changes.length === 16) this.flags.add("trace_truncated");
    else this.changes.push([source, name === this.meta.forwarded ? null : name, event, Math.round(ms * 1000)]);
  }

  private headers(headers: Value | undefined, prefix: string, event: string, ms: number) {
    if (!headers) return;
    let budget = 64;
    for (const key in headers) {
      if (--budget < 0) { this.flags.add("trace_truncated"); break; }
      if (!Object.hasOwn(headers,key)) continue;
      const entry = headers[key];
      let field = key, raw = entry;
      if (Array.isArray(headers)) {
        if (Array.isArray(entry)) [field, raw] = entry;
        else {
          const item = obj(entry);
          if (!item) continue;
          if (typeof item.name === "string") { field = item.name; raw = item.value; }
          else { this.headers(item, prefix, event, ms); continue; }
        }
        if (typeof field !== "string") continue;
      }
      const name = field.toLowerCase();
      if (name === "x-request-id" || name === "request-id") this.requestRef ??= ref("request", raw);
      if (name === "x-codex-safety-buffering-faster-model") this.safety ??= model(raw);
      if (name !== "openai-model" && name !== "x-openai-model") continue;
      for (const item of Array.isArray(raw) ? raw : [raw]) if (typeof item === "string") {
        if (item.length > 4096) { this.flags.add("trace_truncated"); return; }
        for (const part of item.split(",",65)) {
          if (--budget < 0) { this.flags.add("trace_truncated"); return; }
          this.add(part, `${prefix}.${name}`, event, ms);
        }
      }
    }
  }

  observe(event: Value, kind = "sse") {
    if (this.ended || this.terminal) return;
    try {
      const t = this.readId ? this.readAt : this.now();
      this.firstEvent ??= t;
      if (event.type === "response.output_text.delta" && kind === "sse" && this.readId &&
        typeof event.delta === "string" && event.delta && !event.headers && !event.model && !event.response &&
        !event.error && !event.status && !event.request_id && !event.id && !event.item) {
        this.text(event.delta, t, event.output_index);
        return;
      }
      this.observeMetadata(event,kind,t);
    } catch { this.disable(); }
  }

  private observeMetadata(event: Value, kind: string, t: number) {
      const response = obj(event.response);
      const type = typeof event.type === "string" && /^(response\.[a-z_.]{1,64}|error)$/.test(event.type) ? event.type : kind;
      this.headers(obj(response?.headers), "response.headers", type, t);
      this.headers(obj(event.headers), "headers", type, t);
      this.add(response?.model, "response.model", type, t);
      this.add(event.model, "model", type, t);
      this.requestRef ??= ref("request", event.request_id ?? response?.request_id);
      this.responseRef ??= ref("response", response?.id ?? event.id);
      const chat = this.meta.protocol.startsWith("chat");
      const choices = chat && Array.isArray(event.choices) ? event.choices : [];
      if (choices.length > 1 || choices[0]?.index > 0) this.flags.add("multi_output");
      const delta = choices[0]?.delta;
      const text = chat ? delta?.content : type === "response.output_text.delta" ? event.delta : null;
      if (typeof text === "string" && text.length && this.readId) {
        this.text(text, t, event.output_index);
      } else if (/^response\.reasoning_summary.*\.delta$/.test(type)) {
        this.summaryEvents++;
        this.firstSummary ??= t;
      } else this.metadataEvents++;
      if (this.readId && (((type === "response.function_call_arguments.delta" || type === "response.custom_tool_call_input.delta") && event.delta) ||
        delta?.tool_calls?.some((c: Value) => obj(c?.function)?.arguments))) {
        this.toolEvents++;
        this.firstTool ??= t;
        if (this.lastToolRead !== this.readId) {
          if (this.toolReads) (this.toolGaps ??= new Gaps()).add(t - this.lastTool);
          this.toolReads++;
          this.lastToolRead = this.readId;
          this.lastTool = t;
        }
      }
      if (delta?.tool_calls || /_call$/.test(model(obj(event.item)?.type) ?? "") || this.toolEvents) this.flags.add("tool_output");
      const usage = obj(response?.usage ?? event.usage);
      if (usage && (chat || kind === "json" || /^response\.(completed|failed|incomplete|done)$/.test(type))) {
        this.usage = [count(usage.input_tokens ?? usage.prompt_tokens), count(obj(usage.input_tokens_details ?? usage.prompt_tokens_details)?.cached_tokens),
          count(usage.output_tokens ?? usage.completion_tokens), count(obj(usage.output_tokens_details ?? usage.completion_tokens_details)?.reasoning_tokens)];
      }
      if (type === "error" || event.error || /\.(failed|incomplete|cancelled)$/.test(type) || ["failed","incomplete","cancelled"].includes(String(response?.status ?? event.status))) this.terminal = "failed";
      else if (kind === "json" || type === "response.completed" || type === "response.done") this.terminal = "completed";
      if (this.terminal) this.terminalMs = t;
  }

  private text(delta: string, t: number, output: unknown) {
    const index = count(output) ?? 0;
    this.outputIndex ??= index;
    if (index !== this.outputIndex) this.flags.add("multi_output");
    const size = Buffer.byteLength(delta);
    if (this.lastText === null) {
      this.firstText = t;
      this.firstBytes = size;
    } else if (this.lastTextRead !== this.readId) {
      this.reads.add(t - this.lastText);
    }
    if (this.lastTextRead !== this.readId) this.textReads++;
    this.lastTextRead = this.readId;
    this.lastText = t;
    this.textEvents++;
    this.bytes += size;
  }

  private disable() { this.ended = true; observations.errors++; }

  modelEvidence() {
    const requestedModel = this.meta.requested;
    const actualModel = this.conflict ? null : this.declared ?? null;
    const status: ModelMatchStatus = this.conflict || this.flags.has("parse_error") ? "unknown" : !actualModel ? "missing"
      : !requestedModel ? "unknown" : requestedModel === actualModel ? "match" : "mismatch";
    const evidence = this.changes.map(([source, name, event]) => ({ source, model: name ?? this.meta.forwarded, event }));
    return { requestedModel, actualModel, status, evidence };
  }

  finish(reason: string) {
    if (this.ended) return;
    this.ended = true;
    try {
      const m = this.meta;
      const terminal = reason !== "success" ? reason : this.terminal ?? (m.protocol === "chat_sse" ? "completed" : "incomplete");
      const name = this.declared;
      const state = !name ? "missing" : this.conflict ? "conflict" : !m.forwarded ? "unresolved" : name === m.forwarded ? "match" :
        /(?:-latest|-\d{4}-\d\d-\d\d)$/.test(name) || /(?:-latest|-\d{4}-\d\d-\d\d)$/.test(m.forwarded) ? "unresolved" : "mismatch";
      const [input,cached,output,reasoning] = this.usage;
      const uncached = input !== null && cached !== null && cached <= input ? input - cached : null;
      const share = output && reasoning !== null && reasoning <= output ? reasoning / output : null;
      if (uncached === null || share === null) this.flags.add("partial_usage");
      const task = m.dimensions.task_class;
      const toolFlow = this.flags.has("tool_output");
      const span = this.firstText !== null && this.lastText !== null ? this.lastText - this.firstText : null;
      const toolSpan = this.firstTool === null ? null : this.lastTool - this.firstTool;
      const enoughActivity = toolFlow
        ? this.toolReads >= 4 && toolSpan !== null && toolSpan >= 250
        : (task === "text" || task === "tools") && this.textEvents >= 32 && this.textReads >= 16 && span !== null && span >= 500;
      const eligible = terminal === "completed" && m.protocol.endsWith("_sse") &&
        enoughActivity && !["multi_output","parse_error","backpressure"].some(flag => this.flags.has(flag));
      // Keep text fields unchanged. Tool timing is measured only on argument-bearing reads.
      const us = (n:number|null) => n === null ? null : Math.round(n * 1000);
      // Events in the same read share its timestamp. Only those extra zero gaps differ.
      const merged = this.textEvents - this.textReads;
      const readStats = this.reads.stats();
      const features = [eligible,us(this.firstByte),us(this.header),us(this.firstEvent),us(this.terminalMs ?? this.now()),
        us(this.firstTool),us(this.firstSummary),this.bytes,this.firstBytes,merged ? this.reads.stats(merged) : readStats,readStats,
        this.toolEvents,this.summaryEvents,this.metadataEvents];
      if (toolFlow) features.push(this.toolReads,us(toolSpan),this.toolGaps?.stats() ?? null);
      const d = m.dimensions;
      const taskClass = toolFlow ? `${task}:${this.textEvents ? 'text+tool' : 'tool'}` : task;
      const dimensions = [d.key_ref,this.status,this.requestRef,d.session_ref,d.route_class,d.service_tier,taskClass,
        d.tool_count_bin,d.parser_version,this.safety,this.responseRef,this.readId ? "read" : "parser"];
      observations.enqueue([this.id,this.attempt,this.started,m.account,m.node,m.channel,m.protocol,m.requested,m.forwarded,state,
        this.changes,m.effort,terminal,...this.usage,this.firstText,this.textEvents,this.textReads,span,
        dimensions,features,[...this.flags],toolFlow || task === "tools" ? 3 : 2], 1536 + this.changes.length * 320);
    } catch { this.disable(); }
  }
}
