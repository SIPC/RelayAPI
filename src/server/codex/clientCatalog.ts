import "server-only";

import { HttpError } from "@/src/server/http/errors";

/**
 * The Codex client catalog is deliberately separate from the public model
 * catalog.  It describes what the native client accepts on a live turn.
 */
export type CodexClientModelCapabilities = {
  supportsConfigurationUpdate: boolean;
  useResponsesLite: boolean;
  thinkingLevels: string[];
};

const CATALOG_URLS = [
  "https://raw.githubusercontent.com/router-for-me/models/refs/heads/main/codex_client_models.json",
  "https://models.router-for.me/codex_client_models.json",
];
const CACHE_MS = 3 * 60 * 60 * 1000;
const MAX_CATALOG_BYTES = 8 << 20;

// Capability-only snapshot of CPA 41c5a7007's validated client catalog. No
// instructions/templates are executed here; persistent conversion has its own
// explicit complete-template gate in persistentCatalog.ts.
const baseLevels = ["low", "medium", "high", "xhigh", "max"];
const embedded = new Map<string, CodexClientModelCapabilities>([
  ["gpt-6.3-astra", capability(true, true, [...baseLevels, "ultra", "persistent"])],
  ["gpt-6.2-sol", capability(true, true)],
  ["gpt-6.2-astra", capability(true, true)],
  ["gpt-reserve", capability(false, true, baseLevels)],
  ["gpt-6.1-terra", capability(true, true)],
  ["gpt-6.1-sol", capability(true, true)],
  ["gpt-6-astra", capability(true, true)],
  ["gpt-6-sol", capability(true, true)],
  ["gpt-6-luna", capability(true, true, baseLevels)],
  ["gpt-5.6-sol", capability(false, true)],
  ["gpt-5.6-terra", capability(false, true)],
  ["gpt-5.6-luna", capability(false, true, baseLevels)],
  ["codex-auto-review", capability(false, true, baseLevels)],
  ["gpt-5.5", capability(false, false, [...baseLevels, "ultra", "persistent"])],
]);
let active = embedded;
let expiresAt = 0;
let pending: Promise<{ source: string; count: number } | null> | null = null;

function capability(supportsConfigurationUpdate: boolean, useResponsesLite: boolean, thinkingLevels = [...baseLevels, "ultra"]): CodexClientModelCapabilities {
  return { supportsConfigurationUpdate, useResponsesLite, thinkingLevels: [...thinkingLevels] };
}

/** Validate the entire candidate before publication, as CPA's shared parser does. */
export function parseCodexClientCatalog(value: unknown) {
  const models = new Map<string, CodexClientModelCapabilities>();
  if (!value || typeof value !== "object") throw new Error("Codex client catalog must be an object");
  const entries = (value as { models?: unknown }).models;
  if (!Array.isArray(entries) || !entries.length) throw new Error("Codex client catalog has no models");
  for (const raw of entries) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Codex client model must be an object");
    const item = raw as Record<string, unknown>;
    const stringField = (field: string) => {
      const value = item[field];
      if (typeof value !== "string" || !value.trim()) throw new Error(`Codex client model field ${field} must be a non-empty string`);
      return value.trim();
    };
    const slug = stringField("slug");
    if (models.has(slug)) throw new Error(`Duplicate Codex client model slug ${slug}`);
    for (const field of ["display_name", "description", "base_instructions", "minimal_client_version", "visibility", "default_reasoning_level"]) stringField(field);
    for (const field of ["context_window", "max_context_window", "priority"]) {
      const value = item[field];
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (field === "priority" ? 0 : 1)) throw new Error(`Codex client model field ${field} must be a valid integer`);
    }
    if (Number(item.context_window) > Number(item.max_context_window)) throw new Error("Codex client model context_window exceeds max_context_window");
    if (!Array.isArray(item.supported_reasoning_levels) || !item.supported_reasoning_levels.length) throw new Error("Codex client model has no reasoning levels");
    const levels = item.supported_reasoning_levels.map((level: unknown) => {
      if (!level || typeof level !== "object" || !("effort" in level) || typeof level.effort !== "string" || !level.effort.trim()) throw new Error("Codex client model reasoning effort must be a non-empty string");
      return level.effort.trim();
    });
    if (new Set(levels).size !== levels.length) throw new Error("Codex client model has duplicate reasoning efforts");
    if (!levels.includes(stringField("default_reasoning_level"))) throw new Error("Codex client model default reasoning level is unsupported");
    if (Object.hasOwn(item, "supports_reasoning_effort_updates") && typeof item.supports_reasoning_effort_updates !== "boolean") throw new Error("Codex client model supports_reasoning_effort_updates must be boolean");
    models.set(slug, {
      supportsConfigurationUpdate: item.supports_reasoning_effort_updates === true,
      useResponsesLite: item.use_responses_lite === true,
      thinkingLevels: levels,
    });
  }
  return models;
}

export function codexClientModelCapabilities(model: string): CodexClientModelCapabilities | undefined {
  const key = String(model || "").trim();
  // Effort updates use exact upstream IDs. Lite and levels use case-insensitive
  // lookup, matching CPA. Always return a private copy to preserve snapshots.
  const matched = [...active.entries()].find(([slug]) => slug.toLowerCase() === key.toLowerCase())?.[1];
  return matched ? { ...matched, supportsConfigurationUpdate: codexSupportsConfigurationUpdate(key), thinkingLevels: [...matched.thinkingLevels] } : undefined;
}

export function codexSupportsConfigurationUpdate(model: string, provider = "codex") {
  return provider === "codex" && active.get(String(model || "").trim())?.supportsConfigurationUpdate === true;
}

type CodexConfigurationUpdateOptions = {
  model: string;
  provider?: string;
  siwc?: boolean;
  // A recognized model suffix has already resolved the operator override.
  keepTopLevelEffort?: boolean;
};

/**
 * Apply CPA's Responses effort boundary to the current translated payload, not
 * an earlier source copy (plugin/update edits are authoritative). This mutates
 * only the payload root and copies any changed reasoning/update objects.
 * No catalog refresh or network I/O occurs on this inference path.
 */
export function normalizeCodexConfigurationUpdates(
  payload: Record<string, unknown>,
  options: CodexConfigurationUpdateOptions,
) {
  if (String(options.provider || "codex").trim().toLowerCase() !== "codex") return payload;
  const input = Array.isArray(payload.input) ? payload.input : [];
  const isUpdate = (item: unknown): item is Record<string, unknown> =>
    Boolean(item) && typeof item === "object" && !Array.isArray(item) && (item as Record<string, unknown>).type === "configuration_update";
  const reasoning = (item: Record<string, unknown>) => {
    const value = item.reasoning;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  };
  const capabilities = codexClientModelCapabilities(options.model);
  // Client templates also list modes. CPA's thinking validator treats those
  // separately from ranked efforts; persistent uses "disabled" on the wire.
  const levels = capabilities?.thinkingLevels.filter(level => !["ultra", "persistent"].includes(level)) || [];
  const normalizeEffort = (effort: unknown): unknown => {
    if (typeof effort !== "string" || !effort.trim() || !levels.length) return effort;
    // HasLevel is case-insensitive but does not trim the requested value:
    // already-supported raw strings are preserved rather than reformatted.
    if (levels.some(level => level.toLowerCase() === effort.toLowerCase())) return effort;
    const normalized = effort.trim().toLowerCase();
    if (normalized === "disabled" && capabilities?.thinkingLevels.includes("persistent")) return normalized;
    if (normalized === "none") {
      return baseLevels.find(level => levels.includes(level)) || levels[0];
    }
    if (normalized === "auto") {
      const ranked = ["minimal", ...baseLevels];
      return [...levels].filter(level => ranked.includes(level)).sort((a, b) =>
        Math.abs(ranked.indexOf(a) - ranked.indexOf("medium")) - Math.abs(ranked.indexOf(b) - ranked.indexOf("medium")) || ranked.indexOf(a) - ranked.indexOf(b))[0] || normalized;
    }
    if (!levels.some(level => level.toLowerCase() === normalized)) {
      throw new HttpError(400, "invalid_reasoning_effort", `Level ${JSON.stringify(normalized)} not supported for ${options.model}; valid levels: ${levels.join(", ")}`);
    }
    return normalized;
  };
  const normalizeItem = (item: Record<string, unknown>) => {
    const current = reasoning(item);
    if (!current) return item;
    const effort = normalizeEffort(current.effort);
    return effort === current.effort ? item : { ...item, reasoning: { ...current, effort } };
  };
  const supported = codexSupportsConfigurationUpdate(options.model);
  if (supported && !options.siwc) {
    const baseline = options.keepTopLevelEffort ? payload : normalizeItem(payload);
    const normalized = input.map(item => isUpdate(item) ? normalizeItem(item) : item);
    if (baseline !== payload) payload.reasoning = baseline.reasoning;
    if (normalized.some((item, i) => item !== input[i])) payload.input = normalized;
    return payload;
  }

  // CPA's collapse helper ignores non-string, null, and blank efforts, then
  // promotes the last usable string. It deletes the complete update item, but
  // leaves top-level summary/unknown reasoning fields untouched.
  let promoted = "";
  for (const update of input) {
    if (!isUpdate(update)) continue;
    const effort = reasoning(update)?.effort;
    if (typeof effort === "string" && effort.trim()) promoted = effort.trim().toLowerCase();
  }
  const kept = input.filter(item => !isUpdate(item));
  if (kept.length !== input.length) payload.input = kept;
  if (promoted && !options.keepTopLevelEffort) {
    // CollapseConfigurationUpdates intentionally does not validate the
    // promoted string: the target rejected update items, so it must preserve
    // the caller's last nonblank effort rather than invent a clamp.
    payload.reasoning = { ...reasoning(payload), effort: promoted };
  }
  return payload;
}

async function fetchCatalog() {
  for (const url of CATALOG_URLS) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) continue;
      if (!response.body) continue;
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_CATALOG_BYTES) {
            await reader.cancel();
            throw new Error("Codex client catalog exceeds size limit");
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const models = parseCodexClientCatalog(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      // Publish once, never merge removed slugs with an old snapshot.
      active = models;
      return { source: url, count: models.size };
    } catch {
      // Keep the last valid catalog and try the next mirror.
    }
  }
  return null;
}

/** Explicit refresh; concurrent requests share one fetch and retain last good data on error. */
export function refreshCodexClientCatalog() {
  if (!pending) {
    const startedAt = Date.now();
    pending = fetchCatalog().finally(() => {
      // Refresh at the next three-hour startup tick, not one tick later just
      // because the previous network request took time to complete.
      expiresAt = startedAt + CACHE_MS;
      pending = null;
    });
  }
  return pending;
}

export async function ensureCodexClientCatalog() {
  if (expiresAt <= Date.now()) await refreshCodexClientCatalog();
}

export async function getCodexClientModelCapabilities(model: string) {
  await ensureCodexClientCatalog();
  return codexClientModelCapabilities(model);
}
