import { TokenLimiter } from '@mastra/core/processors';

/**
 * Mastra's TokenLimiter with a `description`, so Studio's Processors page shows what it does
 * instead of a blank cell. Behaviour is unchanged: it only adds the field Studio reads (the
 * `Processor` interface in @mastra/core declares `description?: string`; the base class does not set it).
 *
 * Used in both agents (support-assistant.ts, ticket-assistant.ts) for the input cap (30k) and the
 * output cap (8k). A subclass rather than a wrapper keeps every phase (input, step, stream, result)
 * exactly as TokenLimiter implements them.
 */
export class DescribedTokenLimiter extends TokenLimiter {
  readonly description =
    'Caps prompt size (30k tokens in) and reply size (8k tokens out) so one huge ticket cannot flood the prompt or the cost.';
}
