// Standard USD per million tokens, 2026-12-21. Logs have no write TTL, so
// estimate the short cache duration (OpenAI 30 minutes, Claude 5 minutes).
// https://developers.openai.com/api/docs/pricing
// https://platform.claude.com/docs/en/about-claude/pricing
type Rates = [input: number, read: number, output: number, write?: number];
const openaiLong = new Map<string, Rates>([
  ["gpt-6.3-astra", [8, 0.4, 40, 10]],
  ["gpt-6.2-astra", [8, 0.4, 40, 10]],
  ["gpt-6.2-sol", [2, 0.1, 10, 2.5]],
  ["gpt-6.1-sol", [2, 0.1, 10, 2.5]],
  ["gpt-6.1-terra", [1, 0.05, 5, 1.25]],
  ["gpt-6-astra", [10, 1, 50, 12.5]],
  ["gpt-6-sol", [2, 0.2, 10, 2.5]],
  ["gpt-6-luna", [0.1, 0.01, 0.5, 0.125]],
  ["gpt-5.6-sol", [5, 0.5, 30, 6.25]],
  ["gpt-5.6-terra", [2, 0.2, 12, 2.5]],
  ["gpt-5.6-luna", [0.2, 0.02, 1.2, 0.25]],
  ["gpt-5.5", [5, 0.5, 30]],
  ["gpt-5.4", [2.5, 0.25, 15]],
]);
const flat = new Map<string, Rates>([
  ["gpt-5.4-mini", [0.75, 0.075, 4.5]],
  ["gpt-5.4-nano", [0.2, 0.02, 1.25]],
  ["gpt-5.3-codex", [1.75, 0.175, 14]],
  ["gpt-5.2", [1.75, 0.175, 14]],
  ["gpt-5.1", [1.25, 0.125, 10]],
  ["gpt-5", [1.25, 0.125, 10]],
  ["gpt-4.1", [2, 0.5, 8]],
  ["gpt-4.1-mini", [0.4, 0.1, 1.6]],
  ["gpt-4o", [2.5, 1.25, 10]],
  ["gpt-4o-mini", [0.15, 0.075, 0.6]],
  ["claude-fable-5-2", [8, 0.2, 40, 10]],
  ["claude-fable-5-1", [10, 0.25, 50, 12.5]],
  ["claude-opus-5-5", [4, 0.2, 20, 5]],
  ["claude-opus-5", [5, 0.5, 25, 6.25]],
  ["claude-opus-4-8", [5, 0.5, 25, 6.25]],
  ["claude-opus-4-7", [5, 0.5, 25, 6.25]],
  ["claude-opus-4-6", [5, 0.5, 25, 6.25]],
  ["claude-opus-4-5", [5, 0.5, 25, 6.25]],
  ["claude-opus-4-1", [15, 1.5, 75, 18.75]],
  ["claude-opus-4", [15, 1.5, 75, 18.75]],
  ["claude-sonnet-5-5", [2, 0.1, 10, 2.5]],
  ["claude-sonnet-5", [2, 0.2, 10, 2.5]],
  ["claude-sonnet-4-6", [3, 0.3, 15, 3.75]],
  ["claude-sonnet-4-5", [3, 0.3, 15, 3.75]],
  ["claude-sonnet-4", [3, 0.3, 15, 3.75]],
  ["claude-haiku-4-5", [1, 0.1, 5, 1.25]],
]);

function standardRates(model: string, promptLength: number): Rates | undefined {
  // Clients append request options such as "(xhigh)" or "(1m)"; the price is the base model's.
  const id = model.trim().toLowerCase().replace(/^(openai|anthropic)\//, "").replace(/\s*\([^)]*\)$/, "")
    .replace(/-\d{4}-?\d{2}-?\d{2}$/, "");
  if (id === "claude-haiku-5-5") {
    return promptLength > 100_000 ? [0.5, 0.05, 2.5, 0.625] : [0.1, 0.01, 0.5, 0.125];
  }
  const rates = openaiLong.get(id);
  if (!rates) return flat.get(id);
  if (promptLength <= 272_000) return rates;
  const [input, read, output, write] = rates;
  return [input * 2, read * 2, output * 1.5, write && write * 2];
}

// Split requests before summing. The largest prompt in each band selects
// the same price as every other request in it, even with cached input.
export const PRICE_BANDS = "model, prompt_tokens > 100000, prompt_tokens > 272000";
export const PRICE_COLUMNS = `MAX(prompt_tokens) AS max_prompt,
  SUM(MAX(0, prompt_tokens - COALESCE(cached_tokens, 0) - COALESCE(cache_write_tokens, 0))) AS input,
  COALESCE(SUM(cached_tokens), 0) AS cached, COALESCE(SUM(cache_write_tokens), 0) AS cache_write,
  SUM(completion_tokens) AS output, SUM(total_tokens) AS total`;

export type PriceGroup = {
  model: string; max_prompt: number; input: number; cached: number; cache_write: number; output: number; total: number;
};

export function standardCost(group: PriceGroup) {
  const rates = standardRates(group.model, group.max_prompt);
  const [base, read, out, write] = rates ?? [0, 0, 0];
  return {
    costUsd: (group.input * base + group.cached * read + group.cache_write * (write ?? 0) + group.output * out) / 1e6,
    missingPrice: (!rates && group.total > 0) || (group.cache_write > 0 && write === undefined),
  };
}
