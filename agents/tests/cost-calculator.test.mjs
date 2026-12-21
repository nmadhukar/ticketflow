/**
 * Cost per Ticket: the pure pricing helper and the span processor that attaches it to Mastra's
 * traces. No model, no database, no network: the math is exact and the processor's mutations are
 * checked against the same span shapes Mastra exports.
 */
import assert from 'node:assert/strict';
import { test, describe } from 'node:test';
import {
  DEFAULT_PRICING,
  FALLBACK_PRICING,
  estimateCostUsd,
  normalizeModelId,
  parsePricingOverrides,
  resolvePricing,
} from '../src/mastra/cost-calculator.ts';
import { costSpanProcessor, COST_METADATA_KEY } from '../src/mastra/cost-span-processor.ts';

describe('model id normalization', () => {
  test('strips router and vendor prefixes and keeps the bare model id', () => {
    assert.equal(normalizeModelId('openrouter/openai/gpt-4o-mini'), 'gpt-4o-mini');
    assert.equal(normalizeModelId('openai/gpt-4o-mini'), 'gpt-4o-mini');
    assert.equal(normalizeModelId('  OpenAI/GPT-4o-mini '), 'gpt-4o-mini');
    assert.equal(normalizeModelId('anthropic/claude-haiku-5.5'), 'claude-haiku-5.5');
    assert.equal(normalizeModelId('gpt-4o-mini@2026-01'), 'gpt-4o-mini');
  });

  test('an empty or missing model is "unknown"', () => {
    assert.equal(normalizeModelId(''), '');
    assert.equal(normalizeModelId(null), '');
    assert.equal(normalizeModelId(undefined), '');
    assert.equal(estimateCostUsd({ model: '', inputTokens: 10, outputTokens: 10 }).model, 'unknown');
  });
});

describe('pricing resolution', () => {
  test('finds the configured model and reports it as known', () => {
    const { rate, known } = resolvePricing('openrouter/openai/gpt-4o-mini');
    assert.equal(known, true);
    assert.deepEqual(rate, DEFAULT_PRICING['gpt-4o-mini']);
  });

  test('finds a dated snapshot and a suffixed alias of a configured model', () => {
    assert.equal(resolvePricing('gpt-4o-mini-2024-07-18').known, true);
    assert.deepEqual(resolvePricing('gpt-4o-mini-2024-07-18').rate, DEFAULT_PRICING['gpt-4o-mini']);
    assert.equal(resolvePricing('gpt-4o-mini-latest').known, true);
  });

  test('an unknown model falls back to the conservative default rate', () => {
    const { rate, known } = resolvePricing('some-vendor/never-heard-of-it');
    assert.equal(known, false);
    assert.deepEqual(rate, FALLBACK_PRICING);
  });

  test('overrides win over the built-in table', () => {
    const overrides = { 'gpt-4o-mini': { input: 10, output: 20 } };
    const { rate, known } = resolvePricing('openai/gpt-4o-mini', overrides);
    assert.equal(known, true);
    assert.deepEqual(rate, { input: 10, output: 20 });
  });
});

describe('estimateCostUsd: exact math', () => {
  test('input and output tokens multiplied by the per-1M rates', () => {
    // gpt-4o-mini: $0.15 / 1M in, $0.60 / 1M out.
    // 1,000,000 in -> $0.15; 500,000 out -> $0.30; total $0.45.
    const cost = estimateCostUsd({ model: 'gpt-4o-mini', inputTokens: 1_000_000, outputTokens: 500_000 });
    assert.equal(cost.inputTokens, 1_000_000);
    assert.equal(cost.outputTokens, 500_000);
    assert.equal(cost.totalTokens, 1_500_000);
    assert.equal(cost.estimatedCostUsd, 0.45);
    assert.equal(cost.pricingKnown, true);
  });

  test('a real small ticket call is exact to six decimals', () => {
    // 12,345 in * 0.15/1e6 = 0.00185175 ; 678 out * 0.6/1e6 = 0.0004068 ; sum 0.00225855
    const cost = estimateCostUsd({ model: 'openrouter/openai/gpt-4o-mini', inputTokens: 12_345, outputTokens: 678 });
    assert.equal(cost.estimatedCostUsd, 0.002259); // rounded to 6 decimals
    assert.equal(cost.model, 'gpt-4o-mini');
  });

  test('another configured model uses its own rate', () => {
    // gpt-4.1-mini: $0.40 / 1M in, $1.60 / 1M out. 250,000 in -> $0.10, 125,000 out -> $0.20.
    const cost = estimateCostUsd({ model: 'gpt-4.1-mini', inputTokens: 250_000, outputTokens: 125_000 });
    assert.equal(cost.estimatedCostUsd, 0.3);
  });
});

describe('estimateCostUsd: fallback and missing inputs', () => {
  test('an unknown model uses the fallback rate and is flagged pricingKnown=false', () => {
    // fallback: $1.00 in / $4.00 out per 1M. 1M in -> $1.00, 1M out -> $4.00.
    const cost = estimateCostUsd({ model: 'brand-new-model', inputTokens: 1_000_000, outputTokens: 1_000_000 });
    assert.equal(cost.estimatedCostUsd, 5.0);
    assert.equal(cost.pricingKnown, false);
  });

  test('missing tokens count as zero, never NaN', () => {
    const none = estimateCostUsd({ model: 'gpt-4o-mini' });
    assert.equal(none.inputTokens, 0);
    assert.equal(none.outputTokens, 0);
    assert.equal(none.totalTokens, 0);
    assert.equal(none.estimatedCostUsd, 0);
  });

  test('zero tokens cost zero even for an unknown model', () => {
    const cost = estimateCostUsd({ model: 'gpt-4o-mini', inputTokens: 0, outputTokens: 0 });
    assert.equal(cost.totalTokens, 0);
    assert.equal(cost.estimatedCostUsd, 0);
  });

  test('negative and non-finite token values are ignored', () => {
    const cost = estimateCostUsd({ model: 'gpt-4o-mini', inputTokens: -50, outputTokens: Number.NaN });
    assert.equal(cost.inputTokens, 0);
    assert.equal(cost.outputTokens, 0);
    assert.equal(cost.estimatedCostUsd, 0);
  });

  test('only one side present still computes that side', () => {
    const cost = estimateCostUsd({ model: 'gpt-4o-mini', outputTokens: 1_000_000 });
    assert.equal(cost.inputTokens, 0);
    assert.equal(cost.estimatedCostUsd, 0.6);
  });
});

describe('ASSISTANT_COST_RATES overrides', () => {
  test('valid JSON overrides are parsed and normalised; junk is ignored', () => {
    const parsed = parsePricingOverrides('{"openai/GPT-4o-mini":{"input":2,"output":4},"bad":1,"neg":{"input":-1,"output":1}}');
    assert.deepEqual(parsed, { 'gpt-4o-mini': { input: 2, output: 4 } });
    assert.deepEqual(parsePricingOverrides('not json'), {});
    assert.deepEqual(parsePricingOverrides(undefined), {});
  });

  test('an override changes the estimate', () => {
    const overrides = { 'gpt-4o-mini': { input: 1, output: 2 } };
    const cost = estimateCostUsd({ model: 'gpt-4o-mini', inputTokens: 1_000_000, outputTokens: 1_000_000 }, overrides);
    assert.equal(cost.estimatedCostUsd, 3);
  });
});

describe('cost span processor: what lands on the trace', () => {
  const modelSpan = (overrides = {}) => ({
    type: 'model_generation',
    traceId: 'trace-1',
    attributes: {
      provider: 'openai',
      model: 'gpt-4o-mini',
      usage: { inputTokens: 1_000_000, outputTokens: 500_000 },
    },
    metadata: {},
    ...overrides,
  });

  const runSpan = (overrides = {}) => ({
    type: 'agent_run',
    traceId: 'trace-1',
    metadata: {},
    ...overrides,
  });

  test('a model call gets cost metadata and a costContext that Mastra metrics read', () => {
    const processor = costSpanProcessor({});
    const span = modelSpan();
    const out = processor.process(span);
    assert.equal(out, span); // same instance, as the processor contract requires
    assert.deepEqual(span.attributes.costContext, {
      provider: 'openai',
      model: 'gpt-4o-mini',
      estimatedCost: 0.45,
      costUnit: 'USD',
    });
    assert.equal(span.metadata.estimatedCostUsd, 0.45);
    assert.equal(span.metadata.inputTokens, 1_000_000);
    assert.equal(span.metadata.outputTokens, 500_000);
    assert.equal(span.metadata.totalTokens, 1_500_000);
    assert.equal(span.metadata.model, 'gpt-4o-mini');
    assert.equal(span.metadata.pricingKnown, true);
  });

  test('the agent run rolls up every model call of the trace', () => {
    const processor = costSpanProcessor({});
    processor.process(modelSpan());
    processor.process(
      modelSpan({
        attributes: { provider: 'openai', model: 'gpt-4o-mini', usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 } },
      }),
    );
    const run = runSpan();
    processor.process(run);
    const totals = run.metadata[COST_METADATA_KEY];
    assert.equal(totals.inputTokens, 2_000_000);
    assert.equal(totals.outputTokens, 1_500_000);
    assert.equal(totals.totalTokens, 3_500_000);
    // 2M in * 0.15/1M = 0.30 ; 1.5M out * 0.6/1M = 0.90 ; total 1.20.
    assert.equal(totals.estimatedCostUsd, 1.2);
    assert.equal(totals.modelCalls, 2);
  });

  test('a trace with no model calls leaves the run metadata untouched', () => {
    const processor = costSpanProcessor({});
    const run = runSpan({ traceId: 'trace-empty', metadata: { existing: true } });
    processor.process(run);
    assert.deepEqual(run.metadata, { existing: true });
  });

  test('a run without usage gets no cost fields (zero-token model call is still zero, not NaN)', () => {
    const processor = costSpanProcessor({});
    const span = modelSpan({ attributes: { provider: 'openai', model: 'gpt-4o-mini' } });
    processor.process(span);
    assert.equal(span.metadata.estimatedCostUsd, 0);
    assert.equal(span.metadata.totalTokens, 0);
  });

  test('responseModel wins over the requested model name', () => {
    const processor = costSpanProcessor({});
    const span = modelSpan({ attributes: { provider: 'openai', model: 'gpt-4o-mini', responseModel: 'gpt-4o', usage: { inputTokens: 1_000_000, outputTokens: 0 } } });
    processor.process(span);
    assert.equal(span.metadata.model, 'gpt-4o');
    assert.equal(span.metadata.estimatedCostUsd, 2.5);
  });

  test('an unknown span shape or a broken span is returned untouched, never throws', () => {
    const processor = costSpanProcessor({});
    const generic = { type: 'tool_call', traceId: 't', metadata: {} };
    assert.equal(processor.process(generic), generic);
    assert.deepEqual(generic.metadata, {});
    assert.doesNotThrow(() => processor.process(undefined));
  });
});

/**
 * End to end through Mastra's real trace pipeline with a scripted model (no network, no key): the
 * cost fields must be on the exported spans - the model_generation span's costContext + metadata and
 * the agent_run's rolled-up totals - which is exactly what MastraStorageExporter stores and Studio
 * reads.
 */
test('a real agent run stores cost on the model span and the run span', async () => {
  const { Agent } = await import('@mastra/core/agent');
  const { InMemoryStore } = await import('@mastra/core/storage');
  const { Mastra } = await import('@mastra/core');
  const { Observability, MastraStorageExporter } = await import('@mastra/observability');

  const model = {
    specificationVersion: 'v2',
    provider: 'openai',
    modelId: 'gpt-4o-mini',
    supportedUrls: {},
    doGenerate: async () => ({
      content: [{ type: 'text', text: 'Hello ticket' }],
      finishReason: 'stop',
      usage: { inputTokens: 1_000_000, outputTokens: 500_000, totalTokens: 1_500_000 },
      warnings: [],
      request: { body: '{}' },
      response: { id: 'r', timestamp: new Date(), modelId: 'gpt-4o-mini' },
    }),
  };
  const agent = new Agent({ id: 'cost-probe', name: 'Cost probe', instructions: 'one line', model });

  const stored = [];
  const observability = new Observability({
    configs: {
      default: {
        serviceName: 'cost-probe',
        exporters: [new MastraStorageExporter()],
        spanOutputProcessors: [
          costSpanProcessor({}),
          {
            name: 'capture',
            process(span) {
              if (span?.type === 'model_generation' || span?.type === 'agent_run') stored.push(span);
              return span;
            },
            async shutdown() {},
          },
        ],
      },
    },
  });
  new Mastra({ agents: { 'cost-probe': agent }, storage: new InMemoryStore(), observability });

  await agent.generate([{ role: 'user', content: 'hello' }]);
  await new Promise((resolve) => setTimeout(resolve, 300));

  const modelSpan = stored.find((s) => s.type === 'model_generation');
  assert.ok(modelSpan, 'the model_generation span is exported');
  assert.equal(modelSpan.attributes.costContext.estimatedCost, 0.45);
  assert.equal(modelSpan.attributes.costContext.costUnit, 'USD');

  const runSpan = stored.find((s) => s.type === 'agent_run');
  assert.ok(runSpan, 'the agent_run span is exported');
  const totals = runSpan.metadata?.[COST_METADATA_KEY];
  assert.ok(totals, 'the run span carries the rolled-up cost metadata');
  assert.equal(totals.inputTokens, 1_000_000);
  assert.equal(totals.outputTokens, 500_000);
  assert.equal(totals.totalTokens, 1_500_000);
  assert.equal(totals.estimatedCostUsd, 0.45);
});
