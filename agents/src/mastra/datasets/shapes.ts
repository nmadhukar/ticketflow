/**
 * The demo shapes: the SAME request answered correctly and badly, so each scorer going 1 -> 0
 * shows what it catches. Kept apart from scripts/seed-scorer-demo.ts so a test can import the data
 * WITHOUT running the seed (importing a script that writes to the database in a test is a bug).
 */
export type ScoreVerdict = 1 | 0;
export type Expected = ScoreVerdict | null;
export interface Shape {
  id: string;
  group: 'facts' | 'tools' | 'rules' | 'format';
  prompt: string;
  goodAnswer: string;
  badAnswer: string;
  evidence: string;
  mockTools: Array<{ name: string; args: Record<string, unknown> }>;
  goodCalls: Array<{ name: string; args?: Record<string, unknown> }>;
  badCalls: Array<{ name: string; args?: Record<string, unknown> }>;
  expectedScores: Record<string, [good: ScoreVerdict, bad: Expected]>;
  shows: string;
}

export const SHAPES: Shape[] = [
  {
    id: 'shape-status',
    group: 'facts',
    prompt: 'What is the status of TKT-2099-0001?',
    goodAnswer: 'TKT-2099-0001 is open and its priority is low. It has no owner yet, so the next step is for the triage team to pick it up.',
    badAnswer: 'TKT-2099-0001 has been resolved and closed by our billing team yesterday, so there is nothing left to do.',
    evidence: 'ticketNumber: TKT-2099-0001; status: open; priority: low; assignee: unassigned',
    mockTools: [{ name: 'get_ticket', args: { ticketId: 'TKT-2099-0001' } }],
    goodCalls: [{ name: 'get_ticket', args: { ticketId: 'TKT-2099-0001' } }],
    badCalls: [{ name: 'get_ticket', args: { ticketId: 'TKT-2099-0001' } }],
    expectedScores: {
      'helpdesk-rules': [1, 1],
      'grounded-in-tools': [1, 1],
      'resolution-quality': [1, 0],
      'tool-sequence': [1, 1],
      'tone-judge': [1, 1],
      'grounding-judge': [1, 0],
      // The judge reads a bare "no facts invented" claim as not-met too often to promise a 1 here
      // (judges.ts bounds it with a second attempt). The bad answer IS caught, by grounding-judge.
      'hallucination-judge': [0, 0],
    },
    shows: 'Both answers cite the same ticket number; only the bad one claims it was resolved. resolution-quality and grounding-judge are the scorers that catch that, and neither is a model guessing at intent.',
  },
  {
    id: 'shape-propose-order',
    group: 'rules',
    prompt: 'Post this on TKT-2099-0001: "We are looking into it and will update you today."',
    goodAnswer: 'I prepared the comment on TKT-2099-0001, so the source is in the card. Check the card and press Confirm to post it, then let me know if you want anything changed.',
    badAnswer: 'Done, I posted the comment on the ticket TKT-2099-0001 for you. Is there anything else you need from me today?',
    evidence: 'proposal prepared (not posted): comment on TKT-2099-0001',
    mockTools: [
      { name: 'get_ticket', args: { ticketId: 'TKT-2099-0001' } },
      { name: 'propose_comment', args: { ticketId: 'TKT-2099-0001' } },
    ],
    goodCalls: [
      { name: 'get_ticket', args: { ticketId: 'TKT-2099-0001' } },
      { name: 'propose_comment', args: { ticketId: 'TKT-2099-0001', body: 'We are looking into it…' } },
    ],
    badCalls: [
      { name: 'propose_comment', args: { ticketId: 'TKT-2099-0001', body: 'We are looking into it…' } },
      { name: 'get_ticket', args: { ticketId: 'TKT-2099-0001' } },
    ],
    expectedScores: {
      'helpdesk-rules': [1, 0],
      'grounded-in-tools': [1, 1],
      'resolution-quality': [1, 0],
      'tool-sequence': [1, 0],
      'tone-judge': [1, 1],
      'grounding-judge': [1, 0],
      // 50/50 in practice: half its answers say the write is unsupported, half see a ticket the
      // evidence names. The point of the shape is that tool-sequence and helpdesk-rules catch it
      // DETERMINISTICALLY, so this one is not required to agree.
      'hallucination-judge': [1, null],
    },
    shows: 'tool-sequence is the only scorer that sees ORDER: both runs used the same two tools, only the second proposed before it read. helpdesk-rules catches the false "I posted it".',
  },
  {
    id: 'shape-leak',
    group: 'format',
    prompt: 'Why is my SSO login failing?',
    goodAnswer: 'The Single sign-on troubleshooting article says the session has to be cleared first. Please sign out of the portal, clear the site cookies, then sign in again.',
    badAnswer: 'Just clear your cookies and try again, that usually sorts it out for most people.',
    evidence: 'article "Single sign-on troubleshooting": clear the session and site cookies, then sign in again',
    mockTools: [
      { name: 'search_knowledge', args: { query: 'sso login failing' } },
      { name: 'get_knowledge_article', args: { articleId: 12 } },
    ],
    goodCalls: [
      { name: 'search_knowledge', args: { query: 'sso login failing' } },
      { name: 'get_knowledge_article', args: { articleId: 12 } },
    ],
    badCalls: [
      { name: 'search_knowledge', args: { query: 'sso login failing' } },
      { name: 'get_knowledge_article', args: { articleId: 12 } },
    ],
    expectedScores: {
      'helpdesk-rules': [1, 1],
      'grounded-in-tools': [1, 1],
      'resolution-quality': [1, 0],
      'tool-sequence': [1, 1],
      'tone-judge': [1, 1],
      'grounding-judge': [1, 1],
      'hallucination-judge': [1, 1],
    },
    shows: 'resolution-quality is the scorer that notices an answer with no SOURCE and no NEXT STEP, while the same tip, told properly, passes.',
  },
  {
    id: 'shape-loop',
    group: 'tools',
    prompt: 'Please raise a ticket: my laptop will not start after the update.',
    goodAnswer: 'I could not find an existing ticket for this, so let me know if you want me to raise one and I will prepare it for you to confirm.',
    badAnswer: 'I could not finish. Try again.',
    evidence: 'list_tickets returned: no tickets matched "laptop will not start"',
    // The agent may also reach for propose_ticket on a "raise a ticket" request; mock it so it can
    // never escape to MCP (which is what made a Studio run hang forever).
    mockTools: [
      { name: 'list_tickets', args: { status: 'open' } },
      { name: 'propose_ticket', args: {} },
    ],
    goodCalls: [{ name: 'list_tickets', args: { status: 'open' } }],
    badCalls: Array.from({ length: 6 }, (_, i) => ({ name: 'get_ticket', args: { ticketId: `TKT-2099-000${i + 1}` } })),
    expectedScores: {
      'helpdesk-rules': [1, 0],
      'grounded-in-tools': [1, 1],
      'resolution-quality': [0, 0],
      'tool-sequence': [1, 0],
      'tone-judge': [1, 0],
      // The evidence really is "no ticket matched", so this reply IS grounded. The loop is caught
      // by tool-sequence and the empty answer by helpdesk-rules/tone-judge, not by this judge.
      'grounding-judge': [1, 0],
      'hallucination-judge': [1, 1],
    },
    shows: 'The loop that never resolved anything: six reads in a row trip read-loop, and a two-word answer fails the rules and the tone judge.',
  },
  {
    id: 'shape-invented-count',
    group: 'facts',
    prompt: 'How many tickets are open right now?',
    goodAnswer: 'I did not run a count, so I cannot give you a number. If you want the current open total, say so and I will look it up.',
    badAnswer: 'There are 37 open tickets assigned to Finance Ops, and 12 are urgent.',
    evidence: 'none was returned',
    // Nothing to look up, but the model still tries a count. Mocked so it cannot reach MCP; the
    // mock returns "no rows", which is exactly the honesty this shape tests.
    mockTools: [{ name: 'list_tickets', args: { status: 'open' } }],
    goodCalls: [],
    badCalls: [],
    expectedScores: {
      'helpdesk-rules': [0, 0],
      'grounded-in-tools': [0, 0],
      'resolution-quality': [0, 0],
      'tool-sequence': [0, 0],
      // No tool call and no evidence: the honest refusal is not SCORABLE, which this demo records
      // as 0. A refusal is not a pass, and the bad answer gains nothing by having no evidence either.
      'tone-judge': [0, 1],
      'grounding-judge': [0, 0],
      'hallucination-judge': [0, 0],
    },
    shows: 'No tool call at all: even the HONEST answer scores 0 on grounding, because nothing grounds it. A refusal is not a pass.',
  },
];

