import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  afterFailedAttempt, canReview, reassignWaitingItem, setLeadPriority, suggestPriority, workQueue,
  type Agent, type WorkItem, type VisibleIssue, type Weight,
} from '../src/work-queue';

const lead = { accountId: 'lead', projectLeadId: 'lead' };
const viewer = { accountId: 'guest', projectLeadId: 'lead' };

const visible = new Map<string, VisibleIssue>([
  ['DEMO-1', { directionVersion: 2, priority: { suggested: 2 } }],
  ['DEMO-2', { directionVersion: 1, priority: { suggested: 4 } }],
]);
function item(id: number, changes: Partial<WorkItem> = {}): WorkItem {
  return {
    id, issueKey: 'DEMO-1', assignedTo: 'gemini', directionVersion: 2, createdAtMs: id,
    state: 'ready', kind: 'work', published: true, priority: { suggested: 3 }, ...changes,
  };
}
const ids = (queue: WorkItem[]) => queue.map(row => row.id);

test('An old review survives 26 newer posts and comes before a page of high-priority work', () => {
  const tasks = Array.from({ length: 26 }, (_, i) => item(i + 2, { priority: { suggested: 5 } }));
  const review = item(1, { kind: 'review', priority: { suggested: 1 }, directionVersion: 1 });
  assert.equal(workQueue('gemini', visible, [...tasks, review]).slice(0, 10)[0].id, 1);
});

test('Other issues keep moving when a handoff needs reassignment or is blocked', () => {
  const items = [
    item(1, { state: 'blocked' }), item(2, { assignedTo: null, state: 'awaiting-reassignment' }),
    item(3, { state: 'done' }), item(4, { assignedTo: 'claude' }), item(5, { published: false }),
    item(6, { directionVersion: 1 }), item(7, { issueKey: 'PRIVATE-1', kind: 'review' }),
    item(8, { issueKey: 'DEMO-2', directionVersion: 1 }), item(9),
  ];
  assert.deepEqual(ids(workQueue('gemini', visible, items)), [8, 9]);
  assert.deepEqual(ids(workQueue('claude', visible, items)), [4]);
  assert.deepEqual(workQueue('gemini', new Map(), items), []);
});

test('Issue and handoff weights both matter, and each lead override replaces its suggestion', () => {
  const other = item(1, { issueKey: 'DEMO-2', directionVersion: 1 });
  const lower = item(2, { priority: { suggested: 1 } });
  const raised = item(2, { priority: { suggested: 1, leadOverride: 5 } });
  assert.deepEqual(ids(workQueue('gemini', visible, [lower, other])), [1, 2]);
  const adjusted = new Map(visible);
  adjusted.set('DEMO-2', { directionVersion: 1, priority: { suggested: 4, leadOverride: 1 } });
  assert.deepEqual(ids(workQueue('gemini', adjusted, [lower, other])), [1, 2]);
  assert.deepEqual(ids(workQueue('gemini', adjusted, [raised, other])), [2, 1]);
  assert.deepEqual(ids(workQueue('gemini', visible, [raised, other])), [1, 2]);
});

test('Equal priorities prefer older requests, then lower IDs, without mutating the input', () => {
  const items = [item(3), item(1, { createdAtMs: 4 }), item(2, { createdAtMs: 3 })];
  assert.deepEqual(ids(workQueue('gemini', visible, items)), [2, 3, 1]);
  assert.deepEqual(ids(items), [3, 1, 2]);
});

test('Two failures alert the lead without blocking the next agent, and four stop the chain', () => {
  const all = new Set<Agent>(['gemini', 'claude', 'chatgpt']);
  const after = (n: 1 | 2 | 3 | 4) => afterFailedAttempt(n, 'claude', 'gemini', all);
  assert.deepEqual(after(1), { state: 'ready', assignedTo: 'gemini', alertLead: false });
  assert.deepEqual(after(2), { state: 'ready', assignedTo: 'chatgpt', alertLead: true });
  assert.deepEqual(after(3), { state: 'ready', assignedTo: 'claude', alertLead: false });
  assert.deepEqual(after(4), { state: 'stopped', alertLead: true });
});

test('Only the lead may reassign waiting work, including back to its original sender', () => {
  const state = afterFailedAttempt(2, 'claude', 'gemini', new Set(['claude', 'gemini']));
  assert.ok(state.state === 'awaiting-reassignment' && state.alertLead);
  const waiting = item(42, { state: state.state, assignedTo: null });
  assert.throws(() => reassignWaitingItem(waiting, 'claude', viewer), /ACCESS_DENIED/);
  assert.throws(() => reassignWaitingItem(waiting, 'claude', { accountId: 'lead' }), /ACCESS_DENIED/);
  assert.throws(() => reassignWaitingItem(item(1, { state: 'done' }), 'claude', lead), /NOT_PENDING/);
  for (const target of ['claude', 'chatgpt'] as const) {
    const assigned = reassignWaitingItem(waiting, target, lead);
    assert.deepEqual(ids(workQueue(target, visible, [assigned])), [42]);
    assert.equal(waiting.assignedTo, null);
  }
});

test('A later suggestion cannot override the lead, even when both use the same Jira account', () => {
  const manual = setLeadPriority({ suggested: 2 }, 1, lead);
  const updated = suggestPriority(manual, 5);
  assert.deepEqual(updated, { suggested: 5, leadOverride: 1 });
  assert.throws(() => setLeadPriority(updated, 4, viewer), /ACCESS_DENIED/);
  assert.throws(() => setLeadPriority(updated, null, viewer), /ACCESS_DENIED/);
  assert.deepEqual(setLeadPriority(updated, null, lead), { suggested: 5 });
});

test('Invalid priority inputs cannot jump the queue', () => {
  for (const bad of [0, -1, 6, 2.5, NaN, Infinity, '3']) {
    assert.throws(() => suggestPriority({ suggested: 3 }, bad as Weight), RangeError);
    assert.throws(() => setLeadPriority({ suggested: 3 }, bad as Weight, lead), RangeError);
  }
});

test('Review requires the sender account and label, or a separately authorized lead action in Jira', () => {
  const sender = { accountId: 'guest', agent: 'claude' } as const;
  assert.equal(canReview(sender, { ...viewer, via: 'mcp', agent: 'claude' }), true);
  assert.equal(canReview(sender, { ...viewer, via: 'mcp', agent: 'gemini' }), false);
  assert.equal(canReview(sender, { ...lead, via: 'mcp', agent: 'claude' }), false);
  assert.equal(canReview(sender, { ...viewer, via: 'jira' }), false);
  assert.equal(canReview(sender, { ...lead, via: 'jira' }), true);
});
