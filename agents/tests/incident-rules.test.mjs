/**
 * The Incident War Room's deterministic half, proven without a model, a store or the network.
 *
 * rules.ts decides: when a cluster is incident-sized, how the one prompt presents the facts, and
 * the grounding gate that drops any line whose citation is not a real comment/history id of a
 * member ticket (and any customer reply for a non-member). These tests pin that judgement.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCommsDrafts,
  buildIncidentBrief,
  buildNetworkPrompt,
  citationIsReal,
  clusterIsIncident,
  incidentCluster,
  networkSummary,
} from '../src/mastra/incident/rules.ts';
import { parseModelObject } from '../src/mastra/incident/workflow.ts';

const tickets = [
  {
    ticketNumber: 'TKT-2026-0001',
    title: 'VPN down for everyone',
    description: 'The corporate VPN will not connect this morning',
    priority: 'urgent',
    status: 'open',
    comments: [{ id: 11, text: 'We are looking into it', actor: 'Maya', at: '2026-12-28T09:00:00Z' }],
    history: [
      { id: 21, text: 'created', actor: 'Sam', at: '2026-12-28T08:00:00Z' },
      { id: 22, text: 'assigned (priority)', actor: 'Maya', at: '2026-12-28T08:30:00Z' },
    ],
    ledger: '{"summary":"VPN outage"}',
  },
  {
    ticketNumber: 'TKT-2026-0002',
    title: 'VPN down for my team',
    description: 'Cannot reach internal systems over VPN',
    priority: 'high',
    status: 'open',
    comments: [],
    history: [{ id: 31, text: 'created', actor: 'Alex', at: '2026-12-28T08:15:00Z' }],
    ledger: null,
  },
];

const briefArgs = {
  tracker: 'TKT-2026-0001',
  members: ['TKT-2026-0001', 'TKT-2026-0002'],
  similarity: 0.75,
  tickets,
};

describe('incident sizing', () => {
  test('one urgent ticket makes a cluster incident-sized', () => {
    assert.equal(clusterIsIncident([{ priority: 'urgent', status: 'open' }]), true);
    assert.equal(incidentCluster([{ priority: 'urgent', status: 'open' }, { priority: 'high', status: 'open' }]).incident, true);
  });
  test('two high-priority tickets make a cluster incident-sized, one does not', () => {
    assert.equal(clusterIsIncident([{ priority: 'high', status: 'open' }, { priority: 'high', status: 'open' }]), true);
    assert.equal(clusterIsIncident([{ priority: 'high', status: 'open' }, { priority: 'medium', status: 'open' }]), false);
  });
  test('medium-only clusters are not incidents', () => {
    assert.equal(clusterIsIncident([{ priority: 'medium', status: 'open' }, { priority: 'open', status: 'high' }]), false);
  });
});

describe('prompt', () => {
  test('names the cluster, every member and cites real ids', () => {
    const prompt = buildNetworkPrompt(briefArgs);
    assert.match(prompt, /INCIDENT CLUSTER: TKT-2026-0001 tracker; members: TKT-2026-0001, TKT-2026-0002; similarity 0.75/);
    assert.match(prompt, /\{kind:"comment",id:11\}/);
    assert.match(prompt, /\{kind:"history",id:21\}/);
    assert.match(prompt, /\{kind:"history",id:31\}/);
    assert.match(prompt, /ledger: \{"summary":"VPN outage"\}/);
  });
});

describe('grounding gate', () => {
  test('keeps a line whose citation is a real member id', () => {
    const { brief, dropped } = buildIncidentBrief({
      ...briefArgs,
      impact: {
        summary: 'VPN outage',
        affectedCount: 2,
        firstSeen: '2026-12-28T08:00:00Z',
        timeline: [{ ticketNumber: 'TKT-2026-0001', text: 'First report', citation: { kind: 'history', id: 21 } }],
        risks: [],
      },
      rootCause: null,
      comms: null,
    });
    assert.equal(dropped, 0);
    assert.equal(brief.impact?.timeline.length, 1);
  });

  test('drops a line with an invented citation, a non-member ticket, and a reply to a non-member', () => {
    const { brief, dropped } = buildIncidentBrief({
      ...briefArgs,
      impact: {
        summary: 'VPN outage',
        affectedCount: 99,
        firstSeen: null,
        timeline: [
          { ticketNumber: 'TKT-2026-0001', text: 'Invented history', citation: { kind: 'history', id: 999 } },
          { ticketNumber: 'TKT-2099-9999', text: 'Non-member', citation: { kind: 'history', id: 21 } },
        ],
        risks: [],
      },
      rootCause: {
        summary: 'Cert expired',
        probableCauses: [{ text: 'Invented cause', citation: { kind: 'comment', id: 1 } }],
        tried: [{ text: 'Restarted the gateway', citation: { kind: 'comment', id: 11 } }],
        nextSteps: ['Renew the VPN certificate'],
      },
      comms: {
        statusUpdate: 'We are on it',
        customerReplies: [
          { ticketNumber: 'TKT-2026-0002', text: 'Draft for a member', citation: null },
          { ticketNumber: 'TKT-2099-9999', text: 'Draft for a stranger', citation: null },
        ],
      },
    });
    assert.equal(dropped, 4);
    assert.equal(brief.impact?.timeline.length, 0);
    assert.equal(brief.impact?.affectedCount, 2);
    assert.equal(brief.rootCause?.probableCauses.length, 0);
    assert.equal(brief.rootCause?.tried.length, 1);
    assert.deepEqual(brief.comms.customerReplies.map((r) => r.ticketNumber), ['TKT-2026-0002']);
  });

  test('missing comms falls back to deterministic drafts for every member', () => {
    const { brief } = buildIncidentBrief({ ...briefArgs, impact: null, rootCause: null, comms: null });
    assert.equal(brief.comms.customerReplies.length, 2);
    assert.match(brief.comms.statusUpdate, /TKT-2026-0001/);
    assert.deepEqual(brief.degraded, ['incident-impact', 'incident-root-cause', 'incident-comms']);
  });

  test('citationIsReal only accepts ids of the given tickets', () => {
    assert.equal(citationIsReal({ kind: 'history', id: 21 }, tickets), true);
    assert.equal(citationIsReal({ kind: 'comment', id: 21 }, tickets), false);
    assert.equal(citationIsReal(null, tickets), false);
  });
});

describe('fallbacks and summaries', () => {
  test('buildCommsDrafts names the tracker and never claims a send', () => {
    const drafts = buildCommsDrafts({ tracker: 'TKT-2026-0001', members: ['TKT-2026-0001', 'TKT-2026-0002'], tickets });
    assert.match(drafts.statusUpdate, /No customer message has been sent/);
    assert.equal(drafts.customerReplies.length, 2);
  });

  test('networkSummary is honest about failed agents', () => {
    assert.match(networkSummary({ impact: {}, rootCause: {}, comms: {} }, []), /Three specialists/);
    assert.match(networkSummary({ impact: {}, rootCause: null, comms: null }, ['incident-root-cause']), /incident-root-cause unavailable/);
    assert.match(networkSummary({ impact: null, rootCause: null, comms: null }, ['incident-comms']), /All specialists were unavailable/);
  });

  test('parseModelObject pulls the JSON object out of loose model text', () => {
    assert.deepEqual(parseModelObject('here: {"a":1} done'), { a: 1 });
    assert.equal(parseModelObject('no json here'), null);
  });
});