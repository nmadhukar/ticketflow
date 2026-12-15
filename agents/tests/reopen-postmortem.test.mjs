/**
 * The reopen postmortem's decision, proven without a model, a store or the network.
 *
 * rules.ts is the whole judgement: the judges answer four yes/no questions, and this turns them into
 * exactly one cause and one next step. These tests pin that mapping - including the ORDER, which is
 * the part a future "small improvement" would break - and the honesty of `rulesOnly`.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  clipAnswer,
  decidePostmortem,
  postmortemNote,
  usedAReusableSource,
  MAX_ANSWER_CHARS,
} from '../src/mastra/postmortem/rules.ts';

/** A sound run: an answer, evidence, a precedent reused, nothing judged yet. */
const facts = (over = {}) => ({
  hasAnswer: true,
  toolNames: ['get_ticket', 'search_proven_solutions'],
  hasEvidence: true,
  problem: 'Invoice export fails',
  answer: 'Reapply the export template; TKT-2026-0151 shows the same cause.',
  ...over,
});

const pass = (reason = 'nothing wrong') => ({ score: 1, reason });
const fail = (reason = 'the criterion is not met') => ({ score: 0, reason });

const verdicts = (over = {}) => ({
  hallucination: pass(),
  grounding: pass(),
  tone: pass(),
  citesSource: true,
  ...over,
});

describe('the reopen postmortem decision', () => {
  test('a silent run is its own cause, and needs no judge', () => {
    const pm = decidePostmortem(facts({ hasAnswer: false, answer: '', hasEvidence: false }), verdicts({ hallucination: null }));
    assert.equal(pm.likelyCause, 'no-answer');
    assert.equal(pm.suggestedNextTool, 'next_best_action');
    assert.equal(pm.originalAnswerFindings[0].source, 'answer');
  });

  test('a fabricated claim outranks everything else, and points at a precedent', () => {
    const pm = decidePostmortem(
      facts(),
      verdicts({ hallucination: fail('stated a status the tools never returned'), grounding: fail(), citesSource: false }),
    );
    assert.equal(pm.likelyCause, 'fabricated');
    assert.equal(pm.suggestedNextTool, 'search_proven_solutions');
    assert.equal(pm.originalAnswerFindings[0].source, 'hallucination-judge');
  });

  test('ungrounded needs BOTH a grounding failure and nothing cited', () => {
    const ungrounded = decidePostmortem(facts(), verdicts({ grounding: fail('claims rest on nothing'), citesSource: false }));
    assert.equal(ungrounded.likelyCause, 'ungrounded');
    // The same failure WITH a citation is not "ungrounded": the fix was named, it just failed.
    const citedButWeak = decidePostmortem(facts(), verdicts({ grounding: fail('thin support'), citesSource: true }));
    assert.notEqual(citedButWeak.likelyCause, 'ungrounded');
  });

  test('a grounded answer that reused a real source and still failed is a wrong fix', () => {
    const pm = decidePostmortem(facts({ toolNames: ['get_ticket', 'get_knowledge_article'] }), verdicts());
    assert.equal(pm.likelyCause, 'wrong-fix');
    assert.equal(pm.suggestedNextTool, 'search_proven_solutions');
  });

  test('a sound answer that reused nothing is incomplete, and sends the agent to the knowledge base', () => {
    const pm = decidePostmortem(facts({ toolNames: ['get_ticket', 'get_ticket_history'], hasEvidence: true }), verdicts({ citesSource: false }));
    assert.equal(pm.likelyCause, 'incomplete');
    assert.equal(pm.suggestedNextTool, 'search_knowledge');
  });

  test('a run whose tools all failed is never called a wrong fix: there was no source', () => {
    // hasEvidence false means the judges could not grade grounding at all, so the "reused a source"
    // rule cannot fire and the honest answer is "incomplete", not "the fix was wrong".
    const pm = decidePostmortem(facts({ hasEvidence: false }), verdicts({ grounding: null, citesSource: false }));
    assert.equal(pm.likelyCause, 'incomplete');
  });

  test('no judges at all is reported as rulesOnly, never as a pass', () => {
    const pm = decidePostmortem(facts(), { hallucination: null, grounding: null, tone: null, citesSource: true });
    assert.equal(pm.rulesOnly, true);
    assert.match(postmortemNote(pm), /rules alone/i);
    const judged = decidePostmortem(facts(), verdicts());
    assert.equal(judged.rulesOnly, false);
    assert.match(postmortemNote(judged), /saved run only/i);
  });

  test('the same facts and verdicts always produce the same verdict', () => {
    const a = decidePostmortem(facts(), verdicts({ grounding: fail('x'), citesSource: false }));
    const b = decidePostmortem(facts(), verdicts({ grounding: fail('x'), citesSource: false }));
    assert.deepEqual(a, b);
  });

  test('every headline says nothing was changed, and no cause invents a write', () => {
    const runs = [
      decidePostmortem(facts({ hasAnswer: false }), verdicts()),
      decidePostmortem(facts(), verdicts({ hallucination: fail('x'), grounding: fail('y'), citesSource: false })),
      decidePostmortem(facts(), verdicts({ grounding: fail('x'), citesSource: false })),
      decidePostmortem(facts(), verdicts()),
      decidePostmortem(facts({ toolNames: ['get_ticket'] }), verdicts({ citesSource: false })),
    ];
    for (const pm of runs) {
      assert.equal(typeof pm.headline, 'string');
      assert.ok(pm.headline.length > 20);
      assert.match(postmortemNote(pm), /nothing was changed/i);
    }
  });
});

describe('the postmortem helpers', () => {
  test('clipAnswer bounds a judge prompt and leaves a short answer alone', () => {
    assert.equal(clipAnswer('  short  '), 'short');
    const long = 'x'.repeat(MAX_ANSWER_CHARS + 100);
    assert.equal(clipAnswer(long).length, MAX_ANSWER_CHARS + 3); // ... suffix
  });

  test('only a precedent or an article counts as "had something to reuse"', () => {
    assert.equal(usedAReusableSource(['search_proven_solutions']), true);
    assert.equal(usedAReusableSource(['get_knowledge_article']), true);
    assert.equal(usedAReusableSource(['search_knowledge']), true);
    // Reading the ticket restates the problem; it is not an answer to have been wrong about.
    assert.equal(usedAReusableSource(['get_ticket', 'get_ticket_history']), false);
    assert.equal(usedAReusableSource(['list_activity', 'get_stats']), false);
    assert.equal(usedAReusableSource([]), false);
  });
});
