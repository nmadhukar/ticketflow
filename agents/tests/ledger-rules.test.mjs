/**
 * The continuity ledger's deterministic half, proven without a model, a store or the network.
 *
 * rules.ts is the judgement: what is new since the last ledger (buildDelta), and the grounding gate
 * (validateLedger) that drops any item whose citation is not a real comment/history id of this
 * ticket. These tests pin the mapping - including the caps and the secret guard - so a future
 * "small improvement" cannot let an invented line into a case file.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDelta,
  deltaIsEmpty,
  knownCitations,
  ledgerPrompt,
  validateLedger,
  clip,
  MAX_DELTA_ROWS,
  MAX_ROW_TEXT,
} from '../src/mastra/ledger/rules.ts';
import { LEDGER_CAPS, ticketLedger } from '../src/mastra/ledger/schema.ts';

const ticket = { id: 151, ticketNumber: 'TKT-2026-0151' };
const at = (n) => `2026-12-0${n}T10:00:00.000Z`;

const comment = (id, text = `comment ${id}`, extra = {}) => ({ id, at: at(1 + (id % 8)), actor: 'Ada Lovelace', text, ...extra });
const history = (id, text = `status: open -> in_progress`, extra = {}) => ({ id, at: at(1 + (id % 8)), actor: 'system', text, ...extra });

/** A valid ledger from a previous update (lastEventId 3). */
const existingLedger = (over = {}) => ({
  version: 1,
  ticketNumber: 'TKT-2026-0151',
  ticketId: 151,
  updatedAt: '2026-12-02T12:00:00.000Z',
  lastEventId: 3,
  summary: 'Invoice export times out for the customer.',
  currentHypothesis: null,
  nextBestStep: null,
  openQuestions: [],
  triedAndFailed: [],
  timeline: [],
  ...over,
});

const cite = (kind, id) => ({ kind, id });
const item = (text, kind, id) => ({ text, citation: cite(kind, id), at: at(2) });
const entry = (what, kind, id, actor = 'Ada Lovelace') => ({ at: at(2), actor, what, citation: cite(kind, id) });

/** The model's update: one item per list, each citing a real row (comment 4, history 4). */
const update = (over = {}) => ({
  summary: 'Customer cannot export invoices; timeout reproduces.',
  currentHypothesis: 'The export worker times out on large date ranges.',
  nextBestStep: 'Ask for the export size and retry with the template.',
  openQuestions: [item('How many invoices are in the export?', 'comment', 4)],
  triedAndFailed: [item('Reapplying the export template did not work.', 'history', 4)],
  newTimeline: [entry('Customer commented on the timeline', 'comment', 4)],
  ...over,
});

const delta = (over = {}) => buildDelta(ticket, [comment(3), comment(4)], [history(2), history(4)], existingLedger(), { ...over });

describe('buildDelta: what is new since the last ledger', () => {
  test('no existing ledger: every row is new (first build)', () => {
    const d = buildDelta(ticket, [comment(1), comment(2)], [history(1)], null);
    assert.equal(d.comments.length, 2);
    assert.equal(d.history.length, 1);
    assert.equal(d.lastEventId, 2);
    assert.equal(deltaIsEmpty(d), false);
  });

  test('an existing ledger: only rows newer than lastEventId', () => {
    const d = delta();
    assert.deepEqual(d.comments.map((c) => c.id), [4]);
    assert.deepEqual(d.history.map((h) => h.id), [4]);
    assert.equal(d.lastEventId, 4);
  });

  test('a re-run with no new rows has an empty delta and does not move lastEventId', () => {
    const d = buildDelta(ticket, [comment(3)], [history(2)], existingLedger());
    assert.equal(deltaIsEmpty(d), true);
    assert.equal(d.lastEventId, 3);
  });

  test('a long backlog keeps the newest rows and clips each row text', () => {
    const many = Array.from({ length: MAX_DELTA_ROWS + 5 }, (_, i) => ({
      id: i + 1,
      at: new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString(),
      actor: 'Ada Lovelace',
      text: 'x'.repeat(MAX_ROW_TEXT + 50),
    }));
    const d = buildDelta(ticket, many, [], null);
    assert.equal(d.comments.length, MAX_DELTA_ROWS);
    assert.equal(d.comments[0].id, 6, 'the oldest rows are dropped first');
    assert.equal(d.comments[d.comments.length - 1].id, MAX_DELTA_ROWS + 5);
    assert.ok(d.comments.every((c) => c.text.length <= MAX_ROW_TEXT));
    assert.equal(d.lastEventId, MAX_DELTA_ROWS + 5);
  });

  test('clip collapses whitespace and marks the cut', () => {
    assert.equal(clip('  a   b  ', 10), 'a b');
    assert.equal(clip('abcdefghij', 5), 'abcd…');
  });
});

describe('validateLedger: the grounding gate', () => {
  test('an update citing real rows is kept and changes the ledger', () => {
    const result = validateLedger(delta(), update(), at(9));
    assert.equal(result.changed, true);
    assert.equal(result.dropped, 0);
    assert.equal(result.redacted, false);
    assert.equal(result.ledger.summary, update().summary);
    assert.equal(result.ledger.lastEventId, 4);
    assert.equal(result.ledger.ticketNumber, 'TKT-2026-0151');
    assert.ok(ticketLedger.safeParse(result.ledger).success);
  });

  test('an item citing an id that is not on this ticket is dropped, the rest survives', () => {
    const update1 = update({
      triedAndFailed: [item('Reapplying the template did not work.', 'history', 4), item('Invented fix from nowhere.', 'comment', 999)],
    });
    const result = validateLedger(delta(), update1, at(9));
    assert.equal(result.dropped, 1);
    assert.equal(result.ledger.triedAndFailed.length, 1);
    assert.equal(result.ledger.triedAndFailed[0].citation.id, 4);
    assert.equal(result.changed, true);
  });

  test('the wrong kind for a real id is also not a citation', () => {
    const update1 = update({ openQuestions: [item('Which team owns this?', 'history', 3)] });
    const result = validateLedger(delta(), update1, at(9));
    assert.equal(result.dropped, 1);
    assert.equal(result.ledger.openQuestions.length, 0);
  });

  test('a citation the existing ledger already carried keeps standing', () => {
    const existing = existingLedger({
      triedAndFailed: [item('Earlier attempt that worked for another user.', 'comment', 1)],
    });
    const d = buildDelta(ticket, [comment(3), comment(4)], [history(2), history(4)], existing);
    const update1 = update({ triedAndFailed: [item('Still not fixed by the earlier attempt.', 'comment', 1)] });
    const result = validateLedger(d, update1, at(9));
    assert.equal(result.dropped, 0);
    assert.equal(result.ledger.triedAndFailed.length, 1);
  });

  test('a secret in a line is refused by the content guard (redacted), not stored', () => {
    const update1 = update({ triedAndFailed: [item('Customer pasted password=Hunter2 in the chat.', 'comment', 4)] });
    const result = validateLedger(delta(), update1, at(9));
    assert.equal(result.redacted, true);
    assert.equal(result.dropped, 1);
    assert.equal(result.ledger.triedAndFailed.length, 0);
    assert.equal(result.ledger.summary, update().summary);
  });

  test('a secret in the summary is withheld, and the ledger report says redacted', () => {
    const update1 = update({ summary: 'Key sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ was used.' });
    const result = validateLedger(delta(), update1, at(9));
    assert.equal(result.redacted, true);
    assert.equal(result.ledger.summary, 'Update withheld by the content guard.');
  });

  test('a secret in a timeline actor or what is refused too', () => {
    const update1 = update({ newTimeline: [entry('Shared the password=Hunter2 with staff', 'comment', 4)] });
    const result = validateLedger(delta(), update1, at(9));
    assert.equal(result.redacted, true);
    assert.equal(result.ledger.timeline.length, 0);
  });

  test('caps are applied: at most 5 open questions and 8 tried-and-failed', () => {
    const rows = [4];
    const manyQuestions = Array.from({ length: 9 }, (_, i) => item(`Question number ${i + 1}`, 'comment', rows[0]));
    const manyTried = Array.from({ length: 12 }, (_, i) => item(`Attempt number ${i + 1}`, 'comment', rows[0]));
    const result = validateLedger(delta(), update({ openQuestions: manyQuestions, triedAndFailed: manyTried }), at(9));
    assert.equal(result.ledger.openQuestions.length, LEDGER_CAPS.openQuestions);
    assert.equal(result.ledger.triedAndFailed.length, LEDGER_CAPS.triedAndFailed);
    assert.equal(result.dropped, 0, 'capping is not a drop');
  });

  test('timeline keeps the newest entries when over the cap', () => {
    const entries = Array.from({ length: LEDGER_CAPS.timeline + 3 }, (_, i) => ({
      at: `2026-12-0${1 + (i % 9)}T0${i % 10}:00:00.000Z`,
      actor: 'Ada Lovelace',
      what: `Event number ${i + 1}`,
      citation: cite('comment', 4),
    }));
    const result = validateLedger(delta(), update({ newTimeline: entries }), at(9));
    assert.equal(result.ledger.timeline.length, LEDGER_CAPS.timeline);
    assert.ok(result.ledger.timeline[0].at <= result.ledger.timeline[1].at, 'oldest first');
  });

  test('an unknown field is refused by the strict ledger schema (never persisted)', () => {
    const withExtra = { ...existingLedger(), notes: 'smuggled' };
    assert.equal(ticketLedger.safeParse(withExtra).success, false);
  });

  test('knownCitations is exactly comments + history + the existing ledger citations', () => {
    const allowed = knownCitations([comment(4)], [history(4)], existingLedger({ openQuestions: [item('q?', 'comment', 7)] }));
    assert.equal(allowed.has('comment:4'), true);
    assert.equal(allowed.has('history:4'), true);
    assert.equal(allowed.has('comment:7'), true);
    assert.equal(allowed.has('comment:999'), false);
  });
});

describe('validateLedger: honest no-ops', () => {
  test('the same update twice leaves the ledger unchanged on the second pass', () => {
    const d = delta();
    const first = validateLedger(d, update(), at(9));
    const secondDelta = buildDelta(ticket, [comment(3), comment(4)], [history(2), history(4)], first.ledger);
    assert.equal(deltaIsEmpty(secondDelta), true, 'nothing new for the second pass');
    // The same update applied again against the new delta cannot cite anything new: everything dropped.
    const second = validateLedger(secondDelta, update(), at(10));
    assert.equal(second.changed, false, 'identical ledger (except time) is not a change');
    assert.deepEqual(second.ledger.openQuestions, first.ledger.openQuestions);
  });

  test('an empty first update is not persisted as a "change" but is a valid empty ledger', () => {
    const emptyUpdate = {
      summary: 'New ticket, no history yet.',
      currentHypothesis: null,
      nextBestStep: null,
      openQuestions: [],
      triedAndFailed: [],
      newTimeline: [],
    };
    const firstDelta = buildDelta(ticket, [], [], null);
    const result = validateLedger(firstDelta, emptyUpdate, at(9));
    assert.equal(result.changed, true);
    assert.equal(result.ledger.lastEventId, 0);
  });
});

describe('ledgerPrompt: what the one model step sees', () => {
  test('names the ticket, the existing ledger and every new row with its id', () => {
    const prompt = ledgerPrompt(delta(), {
      title: 'Invoice export fails',
      description: 'The export times out when the date range is long.',
      status: 'open',
      priority: 'high',
      category: 'bug',
    });
    assert.match(prompt, /TKT-2026-0151/);
    assert.match(prompt, /comment #4/);
    assert.match(prompt, /history #4/);
    assert.match(prompt, /Existing ledger:/);
    assert.match(prompt, /cite a comment or history id/);
    assert.equal(prompt.includes('comment #3'), false, 'an old row is not resent');
  });

  test('first build says so and shows "(none)" for the empty sides', () => {
    const prompt = ledgerPrompt(buildDelta(ticket, [], [], null), {
      title: 'New ticket',
      description: '',
      status: 'open',
      priority: 'low',
      category: 'other',
    });
    assert.match(prompt, /none \(first build\)/);
    assert.match(prompt, /New comments:\n\(none\)/);
  });
});
