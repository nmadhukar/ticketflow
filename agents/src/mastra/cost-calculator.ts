/**
 * Deterministic Cost per Ticket calculator: token counts + model name -> USD.
 *
 * No model call, no network, no pricing API: a small rate table (per 1M tokens) for the models
 * this repo uses, a safe fallback for anything else, and plain arithmetic. The result is attached
 * to the trace (cost-span-processor.ts) so Studio's Observability / Traces pages show the cost of
 * every agent run.
 *
 * Rates are list prices in USD per 1 million tokens (input / output), updated 2026-12 and meant for
 * an estimate, not a bill. Override any rate with `ASSISTANT_COST_RATES` (JSON: {"model": {"input":
 * n, "output": n}} per 1M tokens) or pass a `pricing` map to estimateCostUsd().
 */

export interface ModelRate {
  /** USD per 1,000,000 input (prompt) tokens. */
  input: number;
  /** USD per 1,000,000 output (completion) tokens. */
  output: number;
}

export type PricingTable = Record<string, ModelRate>;

/** Per-1M-token rates (USD) for the models used in this repo. Keys are bare model ids. */
export const DEFAULT_PRICING: PricingTable = {
  // OpenAI
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  'gpt-5-mini': { input: 0.25, output: 2.0 },
  'gpt-4o': { input: 2.5, output: 10.0 },
  'gpt-4.1': { input: 2.0, output: 8.0 },
  'gpt-5': { input: 1.25, output: 10.0 },
  // Anthropic
  'claude-haiku-5.5': { input: 1.0, output: 5.0 },
  'claude-haiku-4-5': { input: 1.0, output: 5.0 },
  'claude-sonnet-4-5': { input: 3.0, output: 15.0 },
  'claude-opus-4-1': { input: 15.0, output: 75.0 },
  // Other common vendors (a router may serve them)
  'llama-3.3-70b-instruct': { input: 0.12, output: 0.3 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5 },
};

/**
 * Used when the model is unknown, so the cost is still a bounded, deterministic number instead of
 * zero or NaN. Deliberately on the pricier side of the table: an unknown model should over- rather
 * than under-estimate.
 */
export const FALLBACK_PRICING: ModelRate = { input: 1.0, output: 4.0 };

/**
 * Normalise a model id to the lookup key: lowercase, strip provider prefixes ("openrouter/openai/",
 * "openai/"), strip a "@date" version suffix, and keep everything after the last "/" when the
 * prefix is a vendor path. Examples:
 *   "openrouter/openai/gpt-4o-mini" -> "gpt-4o-mini"
 *   "openai/gpt-4o-mini"            -> "gpt-4o-mini"
 *   "gpt-4o-mini-2024-07-18"        -> "gpt-4o-mini-2024-07-18" (exact first, then dated fallback)
 */
export function normalizeModelId(model: string | null | undefined): string {
  if (!model) return '';
  const raw = String(model).trim().toLowerCase();
  if (!raw) return '';
  // "openai/gpt-4o-mini" or "openrouter/openai/gpt-4o-mini": the last segment is the model id.
  const last = raw.split('/').filter(Boolean).pop() ?? raw;
  return last.split('@')[0].replace(/[:\s]+$/, '');
}

/**
 * Look up the rate for a model: exact key, then the bare id without a dated suffix
 * ("gpt-4o-mini-2024-07-18" -> "gpt-4o-mini"), then the fallback. `overrides` are checked first
 * (normalised the same way), so an operator's `ASSISTANT_COST_RATES` always wins.
 */
export function resolvePricing(
  model: string | null | undefined,
  overrides: PricingTable = {},
  table: PricingTable = DEFAULT_PRICING,
): { rate: ModelRate; known: boolean; key: string } {
  const id = normalizeModelId(model);
  const lookup = (source: PricingTable): ModelRate | undefined => {
    if (!id) return undefined;
    if (source[id]) return source[id];
    // A dated snapshot: "gpt-4o-mini-2024-07-18" -> "gpt-4o-mini".
    const dated = id.replace(/-\d{4}-\d{2}-\d{2}$/, '');
    if (dated !== id && source[dated]) return source[dated];
    // A longer alias ("gpt-4o-mini-latest"): match the longest key it starts with.
    const prefix = Object.keys(source)
      .filter((key) => key.length >= 4 && id.startsWith(`${key}-`))
      .sort((a, b) => b.length - a.length)[0];
    return prefix ? source[prefix] : undefined;
  };
  const override = lookup(overrides);
  if (override) return { rate: override, known: true, key: id };
  const known = lookup(table);
  if (known) return { rate: known, known: true, key: id };
  return { rate: FALLBACK_PRICING, known: false, key: id || 'unknown' };
}

/**
 * Parse `ASSISTANT_COST_RATES`: JSON of {"model": {"input": n, "output": n}} (USD per 1M tokens).
 * Anything invalid is ignored (a bad env value must never break a run).
 */
export function parsePricingOverrides(raw: string | undefined): PricingTable {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: PricingTable = {};
    for (const [model, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const { input, output } = value as { input?: unknown; output?: unknown };
      const inRate = Number(input);
      const outRate = Number(output);
      if (Number.isFinite(inRate) && inRate >= 0 && Number.isFinite(outRate) && outRate >= 0) {
        out[normalizeModelId(model)] = { input: inRate, output: outRate };
      }
    }
    return out;
  } catch {
    return {};
  }
}

/** A non-negative finite token count; anything else counts as zero. */
export function safeTokens(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export interface UsageInput {
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
}

export interface CostResult {
  model: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  /** False when the model was not in the table and the fallback rate was used. */
  pricingKnown: boolean;
}

/** Round to 6 decimals, the smallest unit Studio shows cleanly ("$0.000123"). */
function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

/**
 * The whole calculator: usage -> cost. Exact arithmetic:
 *   cost = (inputTokens / 1e6) * inputRate + (outputTokens / 1e6) * outputRate
 * Missing/negative/non-finite tokens count as 0; an unknown or empty model uses the fallback rate.
 */
export function estimateCostUsd(
  usage: UsageInput,
  overrides: PricingTable = {},
  table: PricingTable = DEFAULT_PRICING,
): CostResult {
  const model = normalizeModelId(usage.model) || 'unknown';
  const inputTokens = safeTokens(usage.inputTokens);
  const outputTokens = safeTokens(usage.outputTokens);
  const { rate, known } = resolvePricing(usage.model, overrides, table);
  const raw = (inputTokens / 1_000_000) * rate.input + (outputTokens / 1_000_000) * rate.output;
  return {
    model,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    estimatedCostUsd: roundUsd(raw),
    pricingKnown: known,
  };
}

/** The rate table with env overrides applied, once per call (cheap). */
export function pricingFromEnv(env: NodeJS.ProcessEnv = process.env): PricingTable {
  return parsePricingOverrides(env.ASSISTANT_COST_RATES);
}
