/**
 * Cost per Ticket, attached to Mastra's traces (Studio's Observability / Traces tab).
 *
 * This is a Mastra `SpanOutputProcessor` (the same contract as SensitiveDataFilter): it runs on
 * every span just before export and mutates it in place. No custom UI and no extra exporter: the
 * fields land in the span's own metadata/attributes, which MastraStorageExporter stores and Studio
 * already renders.
 *
 * WHAT IT WRITES, and why each field is where it is:
 *   - On a MODEL_GENERATION span (one model call, carries `attributes.usage` and `attributes.model`):
 *       * `attributes.costContext = { provider, model, estimatedCost, costUnit: 'USD' }` —
 *         Mastra's own auto-extraction reads this and stamps `estimatedCost` onto the token metrics
 *         it emits for the span (`mastra_model_total_input_tokens` / output). Studio's Traces table
 *         computes its "Estimated cost" and "Total tokens" columns from those metric aggregates, so
 *         the trace list shows the cost without any Studio change.
 *       * `metadata.inputTokens / outputTokens / totalTokens / model / estimatedCostUsd` — the span
 *         detail panel renders `metadata` as JSON, so the breakdown is readable on the span itself.
 *   - On the AGENT_RUN root span: the same totals rolled up across the trace's model calls, so
 *     opening an agent run shows the ticket's whole cost (metadata only: adding `attributes.usage`
 *     or `attributes.costContext` here would make Mastra's auto-extraction attribute the same
 *     tokens a second time, because its token metrics are emitted from model spans).
 *
 * Safety: the numbers are deterministic (cost-calculator.ts), no model call, no network. The
 * processor never throws and never changes anything but those two fields; a run without usage
 * simply gets none. It runs BEFORE SensitiveDataFilter, so everything it adds is filtered too (the
 * keys are numeric/model-name only, and none is a sensitive field name).
 */
import type { AnySpan, SpanOutputProcessor } from '@mastra/core/observability';
import { estimateCostUsd, parsePricingOverrides, pricingFromEnv, type CostResult, type PricingTable } from './cost-calculator.ts';

/** The metadata key prefix, so a reader can tell our fields apart from any other metadata. */
export const COST_METADATA_KEY = 'ticketflowCost';

/** How many traces' partial totals to remember before the oldest is evicted (bounded memory). */
const MAX_TRACKED_TRACES = 1000;

interface UsageLike {
  inputTokens?: number;
  outputTokens?: number;
  inputDetails?: { cacheRead?: number; cacheWrite?: number; text?: number; audio?: number; image?: number };
  outputDetails?: { reasoning?: number; text?: number; audio?: number; image?: number };
}

interface SpanLike {
  type?: string;
  traceId?: string;
  parent?: unknown;
  attributes?: Record<string, unknown> & {
    usage?: UsageLike;
    model?: string;
    responseModel?: string;
    provider?: string;
    costContext?: Record<string, unknown>;
  };
  metadata?: Record<string, unknown>;
}

interface TraceTotals {
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  model: string;
  provider?: string;
  pricingKnown: boolean;
  modelCalls: number;
}

/** Read input/output tokens from a span's `usage` (UsageStats), tolerating missing fields. */
function usageTokens(usage: UsageLike | undefined): { input: number; output: number } {
  const input = Number.isFinite(Number(usage?.inputTokens)) ? Math.max(0, Number(usage?.inputTokens)) : 0;
  const output = Number.isFinite(Number(usage?.outputTokens)) ? Math.max(0, Number(usage?.outputTokens)) : 0;
  return { input, output };
}

/**
 * The cost fields attached to a span's metadata. Kept flat (numbers + strings) so Studio's JSON
 * view and any log reader can show them directly. `prefix` namespaces them under one object on the
 * agent-run rollup; model-call spans use the same shape.
 */
export function costMetadata(cost: CostResult): Record<string, unknown> {
  return {
    model: cost.model,
    inputTokens: cost.inputTokens,
    outputTokens: cost.outputTokens,
    totalTokens: cost.totalTokens,
    estimatedCostUsd: cost.estimatedCostUsd,
    pricingKnown: cost.pricingKnown,
  };
}

/**
 * The processor. `pricing` is the env override table (ASSISTANT_COST_RATES), read once when the
 * processor is built: configuration, not per-span work.
 */
export function costSpanProcessor(pricing: PricingTable = pricingFromEnv()): SpanOutputProcessor & { name: string } {
  const totalsByTrace = new Map<string, TraceTotals>();

  const remember = (traceId: string, totals: TraceTotals) => {
    totalsByTrace.delete(traceId);
    totalsByTrace.set(traceId, totals);
    // Bounded: evict the oldest trace's partial totals (the map keeps insertion order = LRU).
    while (totalsByTrace.size > MAX_TRACKED_TRACES) {
      const oldest = totalsByTrace.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      totalsByTrace.delete(oldest);
    }
  };

  return {
    name: 'ticketflow-cost-calculator',
    process(span?: AnySpan): AnySpan | undefined {
      try {
        const s = span as unknown as SpanLike | undefined;
        if (!s || typeof s !== 'object') return span;

        if (s.type === 'model_generation') {
          const attrs = (s.attributes ??= {});
          const usage = attrs.usage;
          const { input, output } = usageTokens(usage);
          // Prefer the model that actually answered (responseModel) over the requested one.
          const modelName = attrs.responseModel ?? attrs.model ?? 'unknown';
          const cost = estimateCostUsd({ model: modelName, inputTokens: input, outputTokens: output }, pricing);

          // 1. Mastra's auto-extracted token metrics read this and carry estimatedCost to Studio.
          attrs.costContext = {
            provider: attrs.provider,
            model: cost.model,
            estimatedCost: cost.estimatedCostUsd,
            costUnit: 'USD',
          };

          // 2. The span detail view renders metadata: the full breakdown for this call.
          s.metadata = { ...(s.metadata ?? {}), ...costMetadata(cost) };

          // 3. Roll the call up onto the trace so the agent run can show the whole ticket cost.
          const traceId = s.traceId ?? '';
          if (traceId) {
            const prev = totalsByTrace.get(traceId);
            remember(traceId, {
              inputTokens: (prev?.inputTokens ?? 0) + cost.inputTokens,
              outputTokens: (prev?.outputTokens ?? 0) + cost.outputTokens,
              estimatedCostUsd: (prev?.estimatedCostUsd ?? 0) + cost.estimatedCostUsd,
              model: cost.model,
              provider: attrs.provider ?? prev?.provider,
              pricingKnown: (prev?.pricingKnown ?? true) && cost.pricingKnown,
              modelCalls: (prev?.modelCalls ?? 0) + 1,
            });
          }
          return span;
        }

        if (s.type === 'agent_run') {
          const traceId = s.traceId ?? '';
          const totals = traceId ? totalsByTrace.get(traceId) : undefined;
          if (totals && totals.modelCalls > 0) {
            const estimatedCostUsd = Math.round(totals.estimatedCostUsd * 1e6) / 1e6;
            s.metadata = {
              ...(s.metadata ?? {}),
              [COST_METADATA_KEY]: {
                model: totals.model,
                ...(totals.provider ? { provider: totals.provider } : {}),
                inputTokens: totals.inputTokens,
                outputTokens: totals.outputTokens,
                totalTokens: totals.inputTokens + totals.outputTokens,
                estimatedCostUsd,
                pricingKnown: totals.pricingKnown,
                modelCalls: totals.modelCalls,
              },
            };
            // The run has been reported: forget the trace's partials (a fresh run gets fresh totals).
            totalsByTrace.delete(traceId);
          }
          return span;
        }

        return span;
      } catch {
        // A cost estimate must never drop or break a trace.
        return span;
      }
    },
    async shutdown(): Promise<void> {
      totalsByTrace.clear();
    },
  };
}

/** Re-export for tests: the env parser that builds the override table. */
export { parsePricingOverrides };
