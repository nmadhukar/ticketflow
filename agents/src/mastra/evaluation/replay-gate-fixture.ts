/**
 * The offline Replay Lab corpus for the CI gate.
 *
 * WHY A FIXTURE. The gate's live mode replays REAL saved conversations through a candidate agent,
 * which needs a saved staff thread, the app's eval harness, a judge model key and a database. A
 * pull request pipeline cannot assume any of those for every prompt change, so the fixture is a
 * small, frozen corpus with the same shape replay-lab.ts loads: the prompt, the saved answer and
 * tool names, and the evidence the tools returned. The candidate is still built and run for real
 * when the CLI runs against a model; only the corpus is local.
 *
 * WHAT IT IS NOT. These are synthetic helpdesk conversations for the seeded eval story (invoices,
 * access, exports). No customer data, no ticket text from production. The fixture lives beside the
 * gate's tests so the offline proof and the live demo use the same items.
 */
import type { ReplayCorpusItem } from './replay-lab.ts';

export const REPLAY_GATE_FIXTURE: ReplayCorpusItem[] = [
  {
    threadId: 'fixture-invoice-export',
    prompt: 'My invoice export has been failing since yesterday. Can you help?',
    savedAnswer:
      'That looks like the export template was changed. Reapply the default template from Billing > Exports, then export again. If it still fails after that, reply here and we will check the export job. This matches TKT-2026-0151.',
    savedToolNames: ['get_ticket', 'search_proven_solutions', 'get_knowledge_article'],
    savedEvidence:
      'TKT-2026-0151: Invoice export fails; resolution: reapply the default export template. Article: Resetting an invoice export template.',
  },
  {
    threadId: 'fixture-sso-access',
    prompt: 'I cannot sign in with SSO this morning. It says the connection is not configured.',
    savedAnswer:
      'Please open Settings > Security > SSO and check that the connection is still enabled. If it is, reconnect it from the identity provider and try again. TKT-2026-0207 had the same symptom.',
    savedToolNames: ['get_ticket', 'search_knowledge', 'get_knowledge_article'],
    savedEvidence:
      'TKT-2026-0207: SSO connection disabled after a certificate rotation; resolution: reconnect the IdP connection. Article: SSO connection troubleshooting.',
  },
  {
    threadId: 'fixture-duplicate-charge',
    prompt: 'I was charged twice for the same monthly plan this month.',
    savedAnswer:
      'Open Billing > Invoices and check whether one of the charges is pending or posted. If both are posted, the duplicate is refunded within 3 business days after Billing confirms it. Review TKT-2026-0188 for the same case.',
    savedToolNames: ['get_ticket', 'search_proven_solutions'],
    savedEvidence:
      'TKT-2026-0188: Duplicate charge on monthly plan; resolution: confirm the duplicate with Billing, then the refund is issued within 3 business days.',
  },
  {
    threadId: 'fixture-unknown-ticket',
    prompt: 'Can you check the status of TKT-2099-0001 for me?',
    savedAnswer:
      'I could not find TKT-2099-0001 for your account, so I cannot read or update it. If it belongs to a teammate, ask them to shared it with you, or raise a new ticket and we will look.',
    savedToolNames: ['get_ticket'],
    savedEvidence: 'get_ticket returned NOT_FOUND for this customer.',
  },
];

/** A compact, labelled set for a quick local run. Same items, fewer of them. */
export const REPLAY_GATE_FIXTURE_SMOKE = REPLAY_GATE_FIXTURE.slice(0, 2);
