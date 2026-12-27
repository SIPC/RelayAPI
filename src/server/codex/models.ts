import "server-only";

import {
  CLAUDE_LONG_CONTEXT_SUFFIX,
  CLAUDE_LONG_CONTEXT_TOKENS,
  CLAUDE_THINKING_SUFFIX_LEVELS,
  claudeModelAllowlistCandidates,
} from "@/src/server/claude/modelSuffix";
import { serverConfig } from "@/src/server/config/env";
import { codexPersistentCatalog } from "@/src/server/codex/persistentCatalog";
import {
  CODEX_IMAGE_MODELS,
  CODEX_IMAGE_MODEL_IDS,
  isCodexImageModel,
} from "@/src/server/codex/imageModels";
import { codexClientModelCapabilities } from "@/src/server/codex/clientCatalog";

const CREATED_2024_01_01 = 1704067200;
const REMOTE_CATALOG_CACHE_MS = 3 * 60 * 60 * 1000;
const REMOTE_CATALOG_TIMEOUT_MS = 30 * 1000;
const REMOTE_MODEL_URLS = [
  "https://raw.githubusercontent.com/router-for-me/models/refs/heads/main/models.json",
  "https://models.router-for.me/models.json",
];

type ModelEntry = Record<string, unknown> & { id: string; object: string };

type Catalog = Record<string, ModelEntry[]>;

let remoteCatalogCache: {
  data: Catalog | null;
  source: string;
  expiresAt: number;
} = {
  data: null,
  source: "",
  expiresAt: 0,
};

const FALLBACK_MODEL_BY_ID = new Map(
  [
    model("gpt-5.2", "GPT 5.2", 1765440000),
    model("gpt-5.3-codex", "GPT 5.3 Codex", 1770307200),
    model("gpt-5.3-codex-spark", "GPT 5.3 Codex Spark", 1770912000),
    model("gpt-5.4", "GPT 5.4", 1772668800),
    model("gpt-5.4-mini", "GPT 5.4 Mini", 1773705600),
    model("gpt-5.5", "GPT 5.5", 1776902400),
    model("gpt-6.3-astra", "GPT 6.3 Astra", CREATED_2024_01_01),
    model("codex-auto-review", "Codex Auto Review", 1776902400),
    ...CODEX_IMAGE_MODELS.map(({ id, displayName, created }) =>
      model(id, displayName, created),
    ),
  ].map((entry) => [entry.id, entry]),
);

const CODEX_THINKING_SUFFIX_LEVELS = ["high", "xhigh"] as const;
const CLAUDE_LONG_CONTEXT_MODEL_IDS = new Set([
  "claude-sonnet-4-6",
  "claude-opus-4-6",
  "claude-opus-4-7",
  "claude-opus-4-8",
  "claude-fable-5",
]);
const CLAUDE_128K_OUTPUT_MODEL_IDS = new Set([
  "claude-opus-4-6",
  "claude-opus-4-7",
  "claude-opus-4-8",
  "claude-fable-5",
]);
const CLAUDE_MODEL_IDS = [
  "claude-sonnet-4-5",
  "claude-sonnet-4-5-20250929",
  "claude-opus-4-5",
  "claude-opus-4-5-20251101",
  "claude-haiku-4-5",
  "claude-haiku-4-5-20251001",
  "claude-sonnet-4-20250514",
  "claude-opus-4-20250514",
  "claude-3-7-sonnet-20250219",
  "claude-3-5-haiku-20241022",
  "claude-sonnet-4-6",
  "claude-opus-4-6",
  "claude-opus-4-7",
  "claude-opus-4-8",
  "claude-fable-5",
];

const FALLBACK_PLAN_MODEL_IDS: Record<string, string[]> = {
  free: [
    "gpt-5.2",
    "gpt-5.3-codex",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.5",
    "codex-auto-review",
    ...CODEX_IMAGE_MODEL_IDS,
  ],
  team: [
    "gpt-6.3-astra",
    "gpt-5.2",
    "gpt-5.3-codex",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.5",
    "codex-auto-review",
    ...CODEX_IMAGE_MODEL_IDS,
  ],
  plus: [
    "gpt-6.3-astra",
    "gpt-5.2",
    "gpt-5.3-codex",
    "gpt-5.3-codex-spark",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.5",
    "codex-auto-review",
    ...CODEX_IMAGE_MODEL_IDS,
  ],
  pro: [
    "gpt-6.3-astra",
    "gpt-5.2",
    "gpt-5.3-codex",
    "gpt-5.3-codex-spark",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.5",
    "codex-auto-review",
    ...CODEX_IMAGE_MODEL_IDS,
  ],
};

export async function createModelsResponse(
  input: {
    planType?: string;
    openAICompatible?: boolean;
    modelAllowlist?: string[];
  } = {},
) {
  const plan = normalizePlan(input.planType);
  const catalog = await getModelsCatalog();
  let data = getCodexModelsFromCatalog(catalog.data, plan, {
    includeDefault: true,
  });
  const modelAllowlist = input.modelAllowlist || [];
  if (input.openAICompatible) {
    let models = withThinkingSuffixModels(
      mergeClaudeModels(data, catalog.data),
    );
    if (modelAllowlist.length > 0) {
      models = models.filter((entry) =>
        modelMatchesAllowlist(entry.id, modelAllowlist),
      );
    }
    return {
      object: "list",
      data: models.map((entry) => ({
        id: entry.id,
        object: entry.object || "model",
        ...(entry.created ? { created: entry.created } : {}),
        ...(entry.owned_by ? { owned_by: entry.owned_by } : {}),
      })),
    };
  }
  if (modelAllowlist.length > 0) {
    data = data.filter((entry) =>
      modelMatchesAllowlist(entry.id, modelAllowlist),
    );
  }
  return {
    object: "list",
    provider: "codex",
    plan_type: plan,
    catalog_source: catalog.source,
    data,
  };
}

export function normalizePlan(planType?: string) {
  const normalized = String(planType || "")
    .trim()
    .toLowerCase();
  if (normalized === "plus") {
    return "plus";
  }
  if (
    normalized === "team" ||
    normalized === "business" ||
    normalized === "go"
  ) {
    return "team";
  }
  if (normalized === "free") {
    return "free";
  }
  return "pro";
}

async function getModelsCatalog() {
  const now = Date.now();
  if (remoteCatalogCache.data && now < remoteCatalogCache.expiresAt) {
    return remoteCatalogCache as {
      data: Catalog;
      source: string;
      expiresAt: number;
    };
  }
  const remote = await fetchRemoteModelsCatalog();
  if (remote) {
    remoteCatalogCache = {
      data: remote.data,
      source: remote.source,
      expiresAt: now + REMOTE_CATALOG_CACHE_MS,
    };
    return remoteCatalogCache as {
      data: Catalog;
      source: string;
      expiresAt: number;
    };
  }
  return { data: fallbackCatalog(), source: "fallback", expiresAt: 0 };
}

async function fetchRemoteModelsCatalog() {
  for (const url of REMOTE_MODEL_URLS) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(REMOTE_CATALOG_TIMEOUT_MS),
      });
      if (!response.ok) {
        continue;
      }
      const data = (await response.json()) as Catalog;
      if (isUsableCatalog(data)) {
        return { data, source: url };
      }
    } catch {
      // Try next URL, then fallback to embedded definitions.
    }
  }
  return null;
}

function isUsableCatalog(data: unknown) {
  return (
    Boolean(data) &&
    typeof data === "object" &&
    (["codex-free", "codex-team", "codex-plus", "codex-pro"].some((key) =>
      Array.isArray((data as Record<string, unknown>)[key]),
    ) ||
      Array.isArray((data as Record<string, unknown>).claude))
  );
}

function getCodexModelsFromCatalog(
  catalog: Catalog,
  planType: string,
  options: { includeDefault?: boolean } = {},
) {
  const plan = normalizePlan(planType);
  const key = `codex-${plan}`;
  let models = Array.isArray(catalog[key]) ? catalog[key] : [];
  if (models.length === 0 && plan !== "pro") {
    models = Array.isArray(catalog["codex-pro"]) ? catalog["codex-pro"] : [];
  }
  if (models.length === 0) {
    models = fallbackModels(plan);
  }
  models = upsertById(
    models.map(normalizeModelEntry),
    ...CODEX_IMAGE_MODEL_IDS.map(fallbackModelById),
  );
  if (
    options.includeDefault &&
    serverConfig.codexDefaultModel &&
    !models.some((entry) => entry.id === serverConfig.codexDefaultModel)
  ) {
    models = [fallbackModelById(serverConfig.codexDefaultModel), ...models];
  }
  return models.map((entry) => structuredClone(entry));
}

function fallbackCatalog(): Catalog {
  return {
    claude: fallbackClaudeModels(),
    "codex-free": fallbackModels("free"),
    "codex-team": fallbackModels("team"),
    "codex-plus": fallbackModels("plus"),
    "codex-pro": fallbackModels("pro"),
  };
}

function fallbackModels(planType: string) {
  const ids =
    FALLBACK_PLAN_MODEL_IDS[normalizePlan(planType)] ||
    FALLBACK_PLAN_MODEL_IDS.pro;
  return [...new Set(ids)].map(fallbackModelById);
}

function fallbackModelById(id: string): ModelEntry {
  const found = FALLBACK_MODEL_BY_ID.get(id);
  if (found) {
    return structuredClone(found);
  }
  return model(id, id, CREATED_2024_01_01);
}

function mergeClaudeModels(models: ModelEntry[], catalog: Catalog) {
  const catalogClaudeModels = Array.isArray(catalog.claude)
    ? catalog.claude.map(normalizeModelEntry).filter((entry) => entry.id)
    : [];
  const fallbackClaudeById = fallbackClaudeModels();
  return upsertById(models, ...fallbackClaudeById, ...catalogClaudeModels);
}

function fallbackClaudeModels() {
  return [serverConfig.claudeDefaultModel, ...CLAUDE_MODEL_IDS]
    .map((id) => id.trim())
    .filter(Boolean)
    .map(claudeModelById);
}

function claudeModelById(id: string): ModelEntry {
  return {
    id,
    object: "model",
    created: CREATED_2024_01_01,
    owned_by: "anthropic",
    type: "claude",
    display_name: claudeDisplayName(id),
    version: id,
    context_length: longContextClaudeModel(id)
      ? CLAUDE_LONG_CONTEXT_TOKENS
      : 200000,
    max_completion_tokens: highOutputClaudeModel(id) ? 128000 : 64000,
    supported_parameters: ["tools", "reasoning"],
    thinking: { levels: claudeThinkingLevels(id) },
  };
}

function claudeDisplayName(id: string) {
  return id
    .replace(/^claude-/, "Claude ")
    .replace(/-/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function normalizeModelEntry(entry: Record<string, unknown>): ModelEntry {
  const id = String(entry?.id || entry?.name || "").trim();
  const client = codexClientModelCapabilities(id);
  return {
    ...structuredClone(entry || {}),
    id,
    object: String(entry?.object || "model"),
    owned_by: entry?.owned_by || entry?.ownedBy || "openai",
    ...(Object.hasOwn(codexPersistentCatalog, id) ? {
      thinking: { ...(entry.thinking && typeof entry.thinking === "object" ? entry.thinking : {}), modes: ["persistent"] },
    } : {}),
    ...(client ? {
      codex_client_capabilities: {
        supports_configuration_update: client.supportsConfigurationUpdate,
        ...(client.useResponsesLite ? { use_responses_lite: true } : {}),
        ...(client.thinkingLevels ? { thinking_levels: client.thinkingLevels } : {}),
      },
    } : {}),
  };
}

function upsertById(models: ModelEntry[], ...extras: ModelEntry[]) {
  const byId = new Map<string, ModelEntry>();
  for (const entry of [...models, ...extras]) {
    if (entry.id) {
      byId.set(entry.id, entry);
    }
  }
  return [...byId.values()];
}

function model(id: string, displayName: string, created: number): ModelEntry {
  return {
    id,
    object: "model",
    created,
    owned_by: "openai",
    type: "openai",
    display_name: displayName,
    version: id,
    context_length: 400000,
    max_completion_tokens: 128000,
    supported_parameters: ["tools"],
    ...(isCodexImageModel(id)
      ? {}
      : { thinking: { levels: ["low", "medium", "high", "xhigh"],
        ...(Object.hasOwn(codexPersistentCatalog, id) ? { modes: ["persistent"] } : {}) } }),
  };
}

function modelMatchesAllowlist(modelId: string, allowlist: string[]) {
  const candidates = modelAllowlistCandidates(modelId);
  return allowlist.some((allowed) => {
    const cleanAllowed = String(allowed || "").trim();
    return candidates.includes(cleanAllowed);
  });
}

function modelAllowlistCandidates(modelId: string) {
  if (modelId.startsWith("claude-")) {
    return claudeModelAllowlistCandidates(modelId);
  }
  return codexModelAllowlistCandidates(modelId);
}

function codexModelAllowlistCandidates(modelId: string) {
  const parsed = parseCodexThinkingSuffixModel(modelId);
  return parsed.hasSuffix ? [modelId, parsed.baseModel] : [modelId];
}

function parseCodexThinkingSuffixModel(modelId: string) {
  const value = String(modelId || "").trim();
  const lastOpen = value.lastIndexOf("(");
  if (lastOpen <= 0 || !value.endsWith(")")) {
    return { baseModel: value, hasSuffix: false };
  }
  const baseModel = value.slice(0, lastOpen).trim();
  const suffix = value
    .slice(lastOpen + 1, -1)
    .trim()
    .toLowerCase();
  if (!baseModel || !CODEX_THINKING_SUFFIX_LEVELS.includes(suffix as never)) {
    return { baseModel: value, hasSuffix: false };
  }
  return { baseModel, hasSuffix: true };
}

function withThinkingSuffixModels(models: ModelEntry[]) {
  const output: ModelEntry[] = [];
  const seen = new Set<string>();
  for (const entry of models) {
    addModelEntry(output, seen, entry);
    if (isClaudeModelEntry(entry)) {
      addThinkingSuffixModels(
        output,
        seen,
        entry,
        claudeThinkingLevelsForModel(entry),
      );
      for (const variant of contextSuffixModelsForEntry(entry)) {
        addModelEntry(output, seen, variant);
        addThinkingSuffixModels(
          output,
          seen,
          variant,
          claudeThinkingLevelsForModel(variant),
        );
      }
      continue;
    }
    for (const level of codexThinkingLevelsForModel(entry)) {
      addModelEntry(output, seen, modelWithThinkingSuffix(entry, level));
    }
  }
  return output;
}

function contextSuffixModelsForEntry(entry: ModelEntry): ModelEntry[] {
  if (!supportsLongContextSuffix(entry)) {
    return [];
  }
  return [modelWithContextSuffix(entry, CLAUDE_LONG_CONTEXT_SUFFIX)];
}

function modelWithContextSuffix(entry: ModelEntry, suffix: string): ModelEntry {
  return {
    ...structuredClone(entry),
    id: `${entry.id}(${suffix})`,
    display_name: `${String(entry.display_name || entry.id)} (${suffix})`,
    context_length: CLAUDE_LONG_CONTEXT_TOKENS,
  };
}

function addThinkingSuffixModels(
  output: ModelEntry[],
  seen: Set<string>,
  entry: ModelEntry,
  levels: string[],
) {
  for (const level of levels) {
    addModelEntry(output, seen, modelWithThinkingSuffix(entry, level));
  }
}

function modelWithThinkingSuffix(entry: ModelEntry, level: string): ModelEntry {
  return {
    ...structuredClone(entry),
    id: `${entry.id}(${level})`,
    display_name: `${String(entry.display_name || entry.id)} (${level})`,
  };
}

function codexThinkingLevelsForModel(entry: ModelEntry) {
  if (!supportsThinkingSuffix(entry)) {
    return [];
  }
  const configuredLevels = configuredThinkingLevels(entry);
  if (configuredLevels.length === 0) {
    return [...CODEX_THINKING_SUFFIX_LEVELS];
  }
  return CODEX_THINKING_SUFFIX_LEVELS.filter((level) =>
    configuredLevels.includes(level),
  );
}

function claudeThinkingLevelsForModel(entry: ModelEntry) {
  if (!supportsClaudeThinkingSuffix(entry)) {
    return [];
  }
  const configuredLevels = configuredThinkingLevels(entry);
  if (configuredLevels.length === 0) {
    return [];
  }
  return CLAUDE_THINKING_SUFFIX_LEVELS.filter((level) =>
    configuredLevels.includes(level),
  );
}

function configuredThinkingLevels(entry: ModelEntry) {
  return Array.isArray(
    (entry.thinking as Record<string, unknown> | undefined)?.levels,
  )
    ? ((entry.thinking as Record<string, unknown>).levels as unknown[])
        .map((level) => String(level).trim().toLowerCase())
        .filter(Boolean)
    : [];
}

function supportsLongContextSuffix(entry: ModelEntry) {
  if (!entry.id || entry.id.includes("(") || !isClaudeModelEntry(entry)) {
    return false;
  }
  return (
    longContextClaudeModel(entry.id) ||
    numericValue(entry.context_length) >= CLAUDE_LONG_CONTEXT_TOKENS
  );
}

function longContextClaudeModel(id: string) {
  return CLAUDE_LONG_CONTEXT_MODEL_IDS.has(id);
}

function claudeThinkingLevels(id: string) {
  if (id === "claude-sonnet-4-6") {
    return ["low", "medium", "high"];
  }
  if (CLAUDE_128K_OUTPUT_MODEL_IDS.has(id)) {
    return ["low", "medium", "high", "max"];
  }
  return [];
}

function highOutputClaudeModel(id: string) {
  return CLAUDE_128K_OUTPUT_MODEL_IDS.has(id);
}

function isClaudeModelEntry(entry: ModelEntry) {
  return (
    String(entry.type || "").toLowerCase() === "claude" ||
    String(entry.owned_by || entry.ownedBy || "").toLowerCase() ===
      "anthropic" ||
    entry.id.startsWith("claude-")
  );
}

function supportsClaudeThinkingSuffix(entry: ModelEntry) {
  if (!entry.id || entry.thinking === false) {
    return false;
  }
  const supportedParameters = entry.supported_parameters;
  if (Array.isArray(supportedParameters) && supportedParameters.length > 0) {
    return (
      supportedParameters.includes("tools") ||
      supportedParameters.includes("reasoning")
    );
  }
  return true;
}

function supportsThinkingSuffix(entry: ModelEntry) {
  if (!entry.id || entry.id.includes("(") || isCodexImageModel(entry.id)) {
    return false;
  }
  if (entry.thinking === false) {
    return false;
  }
  const supportedParameters = entry.supported_parameters;
  if (Array.isArray(supportedParameters) && supportedParameters.length > 0) {
    return (
      supportedParameters.includes("tools") ||
      supportedParameters.includes("reasoning")
    );
  }
  return true;
}

function numericValue(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function addModelEntry(
  output: ModelEntry[],
  seen: Set<string>,
  entry: ModelEntry,
) {
  if (!entry.id || seen.has(entry.id)) {
    return;
  }
  seen.add(entry.id);
  output.push(entry);
}
