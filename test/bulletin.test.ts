import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

// Replace only the Forge platform boundary. The app still executes its own
// query text, key validation, permission checks, version guard and resolver.
let database: DatabaseSync;
let jiraStatus: number;
let projectLead: string | undefined;
let deniedIssue: string | undefined;
let canonicalKey: string | undefined;
let statements: number;
// Called just before each SQL statement runs. A test can use it to save a new
// direction at an exact point inside a tool call, without timers.
let beforeStatement: (sql: string) => void;
const actor = { principal: { accountId: 'alice' } };
const colleague = { principal: { accountId: 'bob' } };
const issue = { issueKey: 'CG-8' };
const handoff = {
  ...issue, directionVersion: 0, fromAi: 'claude', toAi: 'gemini',
  summary: "Checked the draft's headings.", nextPrompt: 'Review the diagram.',
};

async function requestJira(path: string) {
  const match = /^\/rest\/api\/3\/(issue|project)\/([A-Z0-9_-]+)(?:\?.*)?$/.exec(path);
  assert.ok(match, path);
  if (match[1] === 'issue' && match[2] === deniedIssue) {
    return Response.json({}, { status: 404 });
  }
  const key = canonicalKey ?? match[2];
  const body = match[1] === 'project' ? { key, lead: { accountId: projectLead } } : {
    key, fields: {
      project: { key: key.split('-')[0] },
      attachment: path.includes('attachment') ? [{ id: '18', filename: 'diagram.png' }] : [],
    },
  };
  return Response.json(body, { status: jiraStatus });
}

const prepare = (sql: string) => ({
  bindParams: (...args: SQLInputValue[]) => ({
    execute: async () => {
      statements++;
      beforeStatement(sql);
      const statement = database.prepare(sql);
      if (/^\s*SELECT/i.test(sql)) return { rows: statement.all(...args) };
      const result = statement.run(...args);
      return { rows: { insertId: result.lastInsertRowid, affectedRows: result.changes } };
    },
  }),
});

mock.module('@forge/api', { exports: { asUser: () => ({ requestJira }), route: String.raw } });
mock.module('@forge/sql', { exports: {
  sql: { prepare },
  migrationRunner: { enqueue() { return this; } },
} });
mock.module('@forge/events', { exports: { Queue: class {} } });

const { CREATE_ARTIFACTS, CREATE_DIRECTIONS, CREATE_HANDOFFS }: typeof import('../src/schema') = require('../src/schema');
const { getDirection, listHandoffs, postHandoff, listAttachments }: typeof import('../src/tools') = require('../src/tools');
const { handler }: typeof import('../src/resolvers') = require('../src/resolvers');

beforeEach(() => {
  jiraStatus = 200;
  projectLead = 'alice';
  deniedIssue = undefined;
  statements = 0;
  beforeStatement = () => {};
  canonicalKey = undefined;
  database = new DatabaseSync(':memory:');
  // Run the app's DDL with SQLite's primary key syntax and without MySQL's
  // inline secondary indexes. A real Forge deployment still needs its own test.
  for (const ddl of [CREATE_DIRECTIONS, CREATE_HANDOFFS, CREATE_ARTIFACTS]) {
    database.exec(ddl
      .replace('BIGINT', 'INTEGER')
      .replace('AUTO_INCREMENT ', '')
      .replace(/UNIQUE KEY \w+/g, 'UNIQUE')
      .replace(/,\s*KEY idx_[^()]+\([^)]*\)/g, ''));
  }
});
afterEach(() => database.close());

const panel = (projectKey = 'CG') => handler({
  call: { functionKey: 'getPanelData' },
  context: { extension: { issue: { key: 'CG-8' }, project: { key: projectKey } } },
}, actor);

// Seed a direction for tests that need a specific initial state or a competing write.
const setDirection = (version: number) => database
  .prepare('INSERT INTO directions (project_key, version, goal, pivot_reason, created_by) VALUES (?, ?, ?, ?, ?)')
  .run('CG', version, `Goal ${version}`, version === 1 ? null : `Reason ${version}`, 'alice');
const storedHandoffs = () => database.prepare('SELECT * FROM handoffs ORDER BY id').all().map((row) => ({ ...row }));

test('CG-8: an unset project returns v0 and a reader can retrieve the exact handoff', async () => {
  const direction = await getDirection({ projectKey: 'cg' }, actor);
  assert.ok(direction.ok);
  assert.equal(direction.direction.version, 0);
  const sent = await postHandoff({ ...handoff, accountId: 'fake' }, actor);
  assert.ok(sent.ok);
  const received = await listHandoffs(issue, colleague);
  assert.ok(received.ok);
  assert.equal(received.handoffs.length, 1);
  const [message] = received.handoffs;
  assert.equal(message.id, sent.handoff_id);
  assert.equal(message.summary, handoff.summary);
  assert.equal(message.next_prompt, handoff.nextPrompt);
  assert.equal(message.direction_version, handoff.directionVersion);
  assert.equal(message.to_ai, handoff.toAi);
  assert.equal(database.prepare('SELECT created_by FROM handoffs').get()?.created_by, 'alice');
});

test('CG-8: recipient filters narrow results, and issue histories stay separate', async () => {
  assert.ok((await postHandoff(handoff, actor)).ok);
  for (const filter of [{ ...issue, toAi: 'human' }, { issueKey: 'CG-9' }]) {
    const result = await listHandoffs(filter, colleague);
    assert.ok(result.ok);
    assert.deepEqual(result.handoffs, []);
  }
  const reply = await postHandoff({ ...handoff, issueKey: 'CG-9', replyTo: 1 }, actor);
  assert.ok(!reply.ok);
  assert.equal(reply.error, 'UNKNOWN_HANDOFF');
});

test('N2: user identity must come from the Forge invocation, never an input or a label', async () => {
  const result = await postHandoff({ ...handoff, accountId: 'alice', fromAi: 'human' }, {});
  assert.ok(!result.ok);
  assert.equal(result.error, 'ACCESS_DENIED');
  assert.equal(statements, 0);
});

for (const status of [401, 403, 404, 503]) {
  test(`N2: Jira HTTP ${status} prevents all SQL access through MCP and the panel`, async () => {
    jiraStatus = status;
    const calls = [
      getDirection({ projectKey: 'CG' }, actor),
      listHandoffs(issue, actor),
      postHandoff(handoff, actor),
      listAttachments(issue, actor),
    ];
    for (const result of await Promise.all(calls)) {
      assert.ok(!result.ok);
      assert.equal(result.error, status === 503 ? 'INTERNAL_ERROR' : 'ACCESS_DENIED');
      assert.ok(!('direction' in result));
    }
    assert.deepEqual(await panel(), { ready: false });
    assert.equal(statements, 0);
  });
}

test('N2: reject a moved Jira issue and mismatched panel project before SQL', async () => {
  canonicalKey = 'ZZ-1';
  const moved = await listHandoffs(issue, actor);
  assert.ok(!moved.ok);
  assert.equal(moved.error, 'ACCESS_DENIED');
  canonicalKey = undefined;
  assert.deepEqual(await panel('XX'), { ready: false });
  assert.equal(statements, 0);
});

test('CG-10: reject a stale reply without closing the parent, then accept the corrected reply', async () => {
  const parent = await postHandoff(handoff, actor);
  assert.ok(parent.ok);
  database.prepare('INSERT INTO directions (project_key, version, goal, created_by) VALUES (?, ?, ?, ?)')
    .run('CG', 1, 'Review links only', 'alice');
  const reply = { ...handoff, replyTo: parent.handoff_id, fromAi: 'gemini', toAi: 'claude' };
  for (const directionVersion of [0, 2]) {
    const rejected = await postHandoff({ ...reply, directionVersion }, colleague);
    assert.ok(!rejected.ok);
    assert.equal(rejected.error, 'STALE_DIRECTION');
    assert.equal(rejected.direction?.version, 1);
  }
  const messages = await listHandoffs({ ...issue, status: 'all' }, actor);
  assert.ok(messages.ok);
  assert.equal(messages.handoffs.length, 1);
  assert.equal(messages.handoffs[0].status, 'open');
  assert.equal(messages.handoffs[0].pre_pivot, true);
  assert.ok((await postHandoff({ ...reply, directionVersion: 1 }, colleague)).ok);
  const done = await listHandoffs({ ...issue, status: 'done' }, actor);
  assert.ok(done.ok);
  assert.equal(done.handoffs[0].id, parent.handoff_id);
});

test('CG-11/12: the panel shows a blocked question even though the default MCP filter is open', async () => {
  const result = await postHandoff({ ...handoff, toAi: 'human', status: 'blocked' }, actor);
  assert.ok(result.ok);
  const view = await panel();
  assert.ok(view && typeof view === 'object' && 'handoffs' in view && Array.isArray(view.handoffs));
  assert.equal(view.handoffs[0].status, 'blocked');
  assert.equal(view.handoffs[0].nextPrompt, handoff.nextPrompt);
  const open = await listHandoffs(issue, actor);
  assert.ok(open.ok);
  assert.deepEqual(open.handoffs, []);
});

test('CG-13: reject an unknown attachment before posting and link a known one once', async () => {
  const invalid = await postHandoff({ ...handoff, attachmentIds: '35' }, actor);
  assert.ok(!invalid.ok);
  assert.equal(invalid.error, 'UNKNOWN_ATTACHMENT');
  const sent = await postHandoff({ ...handoff, attachmentIds: '18,18' }, actor);
  assert.ok(sent.ok);
  assert.equal(sent.attachments_linked, 1);
  const files = await listAttachments(issue, colleague);
  assert.ok(files.ok);
  assert.deepEqual(files.attachments[0].handoff_ids, [sent.handoff_id]);
});

test('CG-8: invalid version inputs cannot turn into a valid v0', async () => {
  for (const directionVersion of [false, null, [], ' ', -1, 0.1]) {
    const result = await postHandoff({ ...handoff, directionVersion }, actor);
    assert.ok(!result.ok);
    assert.equal(result.error, 'INVALID_INPUT');
  }
  assert.equal(statements, 0);
});

// Each pivot completes before the old reply arrives. The tests after this one
// cover a direction that changes while a reply is being saved.
test('CG-10/N3: ten ordered pivots each reject the outdated reply, then a fresh reply closes only its parent', async () => {
  setDirection(1);
  const parent = await postHandoff({ ...handoff, directionVersion: 1 }, actor);
  assert.ok(parent.ok);
  const other = await postHandoff({ ...handoff, directionVersion: 1, summary: 'A separate open handoff.' }, actor);
  assert.ok(other.ok);
  const before = storedHandoffs();
  const reply = {
    ...handoff, replyTo: parent.handoff_id, fromAi: 'gemini', toAi: 'claude', summary: 'Reviewed the diagram.',
  };

  for (let version = 2; version <= 11; version++) {
    setDirection(version);
    const rejected = await postHandoff({ ...reply, directionVersion: version - 1 }, colleague);
    assert.ok(!rejected.ok);
    assert.equal(rejected.error, 'STALE_DIRECTION');
    assert.equal(rejected.direction?.version, version);
    assert.equal(rejected.direction?.goal, `Goal ${version}`);
    assert.equal(rejected.direction?.pivot_reason, `Reason ${version}`);
    // Full rows show that no reply was added and both handoffs are untouched.
    assert.deepEqual(storedHandoffs(), before);
  }

  const accepted = await postHandoff({ ...reply, directionVersion: 11 }, colleague);
  assert.ok(accepted.ok);
  const [closed, untouched, saved, ...extra] = storedHandoffs();
  assert.deepEqual(closed, { ...before[0], status: 'done' });
  assert.deepEqual(untouched, before[1]);
  assert.equal(saved.id, accepted.handoff_id);
  assert.equal(saved.parent_id, parent.handoff_id);
  assert.equal(saved.direction_version, 11);
  assert.deepEqual(extra, []);
});

// The first version check passes, then the new direction is saved right before
// the reply would be. v0 to v1 is the developer's first direction, v1 to v2 a pivot.
for (const used of [0, 1]) {
  test(`CG-10: a change from v${used} to v${used + 1} between the version check and the insert still rejects the reply`, async () => {
    if (used > 0) setDirection(used);
    const parent = await postHandoff({ ...handoff, directionVersion: used }, actor);
    assert.ok(parent.ok);
    const before = storedHandoffs();
    const reply = {
      ...handoff, replyTo: parent.handoff_id, fromAi: 'gemini', toAi: 'claude', attachmentIds: '18',
    };

    beforeStatement = (sql) => {
      if (!/^\s*INSERT INTO handoffs/i.test(sql)) return;
      beforeStatement = () => {}; // change the direction once only
      setDirection(used + 1);
    };
    const rejected = await postHandoff({ ...reply, directionVersion: used }, colleague);
    assert.ok(!rejected.ok);
    assert.equal(rejected.error, 'STALE_DIRECTION');
    assert.equal(rejected.direction?.version, used + 1);
    // No reply was added, the parent is still open and no file was linked.
    assert.deepEqual(storedHandoffs(), before);
    const files = await listAttachments(issue, colleague);
    assert.ok(files.ok);
    assert.deepEqual(files.attachments[0].handoff_ids, []);

    const accepted = await postHandoff({ ...reply, directionVersion: used + 1 }, colleague);
    assert.ok(accepted.ok);
    assert.equal(storedHandoffs()[0].status, 'done');
  });
}

// These flows exercise the MCP handlers and actual Forge resolver together.
// The identities, Jira responses and database are local test doubles.
test('CG-8/N1: both directions of a handoff agree across MCP and the Jira panel after a pivot', async () => {
  setDirection(1);
  const original = await postHandoff({ ...handoff, directionVersion: 1 }, actor);
  assert.ok(original.ok);
  const inbox = await listHandoffs(issue, colleague);
  assert.ok(inbox.ok);
  const [request] = inbox.handoffs;
  assert.equal(request.id, original.handoff_id);

  setDirection(2);
  const reply = {
    ...issue, fromAi: request.to_ai, toAi: request.from_ai, replyTo: request.id,
    summary: 'Updated the diagram.', nextPrompt: 'Confirm the revised flow.',
  };
  const stale = await postHandoff({ ...reply, directionVersion: request.direction_version }, colleague);
  assert.ok(!stale.ok && stale.error === 'STALE_DIRECTION' && stale.direction);
  assert.equal(stale.direction.version, 2);
  const sent = await postHandoff({ ...reply, directionVersion: stale.direction.version }, colleague);
  assert.ok(sent.ok);
  const returned = await listHandoffs({ ...issue, toAi: handoff.fromAi }, actor);
  assert.ok(returned.ok);
  assert.equal(returned.handoffs.length, 1);
  const [response] = returned.handoffs;
  assert.equal(response.reply_to, request.id);
  assert.equal(response.summary, reply.summary);
  assert.equal(response.next_prompt, reply.nextPrompt);

  const view = await panel() as import('../src/contracts').PanelData;
  assert.ok(view.ready);
  assert.equal(view.direction.version, 2);
  assert.equal(view.handoffs.length, 2);
  const [current, historical] = view.handoffs;
  assert.equal(current.id, sent.handoff_id);
  assert.equal(current.id, response.id);
  assert.equal(current.summary, response.summary);
  assert.equal(current.nextPrompt, response.next_prompt);
  assert.equal(current.directionVersion, response.direction_version);
  assert.equal(current.prePivot, false);
  assert.equal(historical.id, request.id);
  assert.equal(historical.directionGoal, 'Goal 1');
  assert.equal(historical.prePivot, true);
  assert.equal(historical.status, 'done');
});

test('N2: losing access to one issue hides its history and attachment metadata while the project stays visible', async () => {
  const saved = await postHandoff({ ...handoff, attachmentIds: '18' }, actor);
  assert.ok(saved.ok);
  const before = storedHandoffs();
  deniedIssue = issue.issueKey;
  assert.ok((await getDirection({ projectKey: 'CG' }, colleague)).ok);
  assert.ok((await listHandoffs({ issueKey: 'CG-9' }, colleague)).ok);
  const count = statements;
  for (const result of [
    await listHandoffs(issue, colleague),
    await listAttachments(issue, colleague),
    await postHandoff({ ...handoff, replyTo: saved.handoff_id }, colleague),
  ]) {
    assert.ok(!result.ok && result.error === 'ACCESS_DENIED');
    assert.deepEqual(Object.keys(result).sort(), ['error', 'message', 'ok']);
  }
  assert.deepEqual(await panel(), { ready: false });
  assert.equal(statements, count);
  assert.deepEqual(storedHandoffs(), before);
});

test('N4: five accepted handoffs appear exactly once on repeated reads with the original content', async () => {
  const expected = [];
  for (let i = 1; i <= 5; i++) {
    setDirection(i);
    const message = { ...handoff, directionVersion: i, summary: 'Review ' + i, nextPrompt: 'Step ' + i };
    const sent = await postHandoff(message, actor);
    assert.ok(sent.ok);
    expected.unshift({ id: sent.handoff_id, summary: message.summary, next_prompt: message.nextPrompt, direction_version: i });
  }
  for (const reader of [actor, colleague]) {
    const reply = await listHandoffs({ ...issue, status: 'all' }, reader);
    assert.ok(reply.ok);
    assert.deepEqual(reply.handoffs.map(({ id, summary, next_prompt, direction_version }) =>
      ({ id, summary, next_prompt, direction_version })), expected);
  }
});

const submitDecision = (handoffId: number, extra: Record<string, unknown> = {}, user = actor, key = 'CG-8') =>
  handler({
    call: {
      functionKey: 'answerDecision',
      payload: { handoffId, decision: '  Use links. ', nextStep: '  Update the spec. ', directionVersion: 0, ...extra },
    },
    context: { extension: { issue: { key }, project: { key: 'CG' } } },
  }, user) as Promise<{ ok: boolean; error?: string; direction?: { version: number } }>;

async function askHuman() {
  const request = await postHandoff({
    ...handoff, status: 'blocked', toAi: 'human', nextPrompt: 'Allow uploads or links?',
  }, colleague);
  assert.ok(request.ok);
  return request.handoff_id;
}

// The panel shows 20 rows. Read the IDs in display order plus the answer flag.
async function panelRows() {
  const view = await panel() as import('../src/contracts').PanelData;
  assert.ok(view.ready);
  return { ids: view.handoffs.map(row => row.id), canAnswer: view.canAnswer };
}

test('CG-12: a waiting human question stays first in the 20-row panel until it is answered', async () => {
  const first = await askHuman();
  // A waiting question on another issue must never reach this issue's panel.
  const elsewhere = await postHandoff({ ...handoff, issueKey: 'CG-9', status: 'blocked', toAi: 'human' }, colleague);
  assert.ok(elsewhere.ok);
  // Twenty newer ordinary messages on the same issue, oldest first. Two are
  // blocked requests between agents, which must not be given priority.
  const ordinary: number[] = [];
  for (let i = 0; i < 20; i++) {
    const sent = await postHandoff({
      ...handoff, summary: 'Message ' + i, ...(i === 0 || i === 10 ? { status: 'blocked' } : {}),
    }, actor);
    assert.ok(sent.ok);
    ordinary.push(sent.handoff_id);
  }
  const newestFirst = [...ordinary].reverse();

  // Regression: the question used to be the 21st row, hidden and unanswerable.
  // The oldest ordinary message, a blocked agent request, drops out instead.
  let view = await panelRows();
  assert.deepEqual(view.ids, [first, ...newestFirst.slice(0, 19)]);
  assert.equal(view.canAnswer, true);

  // Two waiting questions keep newest-first order within their own group.
  const second = await askHuman();
  view = await panelRows();
  assert.deepEqual(view.ids, [second, first, ...newestFirst.slice(0, 18)]);

  // Answering the first question closes it. It returns to normal ordering,
  // where it is too old to show. Its answer is listed as a normal new row.
  const firstAnswer = await submitDecision(first) as { ok: boolean; handoff_id?: number };
  assert.ok(firstAnswer.ok && firstAnswer.handoff_id);
  view = await panelRows();
  assert.deepEqual(view.ids, [second, firstAnswer.handoff_id, ...newestFirst.slice(0, 18)]);
  assert.equal(view.canAnswer, true);

  // With nothing waiting on this issue the panel is purely newest first. The
  // other issue's open question neither appears nor enables the answer form.
  const secondAnswer = await submitDecision(second) as { ok: boolean; handoff_id?: number };
  assert.ok(secondAnswer.ok && secondAnswer.handoff_id);
  view = await panelRows();
  assert.deepEqual(view.ids, [secondAnswer.handoff_id, firstAnswer.handoff_id, second, ...newestFirst.slice(0, 17)]);
  assert.equal(view.canAnswer, false);
  assert.equal(database.prepare('SELECT status FROM handoffs WHERE id = ?').get(elsewhere.handoff_id)?.status, 'blocked');
});

test('CG-12: an MCP sender label cannot resolve a question addressed to the developer', async () => {
  const id = await askHuman();
  const before = storedHandoffs();
  const forged = await postHandoff({ ...handoff, fromAi: 'human', replyTo: id, viaPanel: true }, actor);
  assert.ok(!forged.ok && forged.error === 'HUMAN_DECISION_REQUIRED');
  assert.deepEqual(storedHandoffs(), before);
});

test('CG-12/N2: only the current lead with issue access may answer, even with a forged payload', async () => {
  const id = await askHuman();
  const before = storedHandoffs();
  assert.equal((await panel() as { canAnswer: boolean }).canAnswer, true);
  assert.equal((await submitDecision(id, { accountId: 'alice', fromAi: 'human' }, colleague)).error, 'ACCESS_DENIED');
  assert.equal((await submitDecision(id, { issueKey: 'CG-8' }, actor, 'CG-9')).error, 'UNKNOWN_HANDOFF');
  projectLead = undefined;
  assert.equal((await panel() as { canAnswer: boolean }).canAnswer, false);
  assert.equal((await submitDecision(id)).error, 'ACCESS_DENIED');
  projectLead = 'bob';
  assert.equal((await submitDecision(id)).error, 'ACCESS_DENIED');
  deniedIssue = 'CG-8';
  const sqlCount = statements;
  assert.equal((await submitDecision(id, {}, colleague)).error, 'ACCESS_DENIED');
  assert.equal(statements, sqlCount);
  assert.deepEqual(storedHandoffs(), before);
});

test('CG-12: server rejects invalid edits and non-question targets without changing history', async () => {
  const id = await askHuman();
  const ordinary = await postHandoff({ ...handoff, status: 'blocked' }, actor);
  assert.ok(ordinary.ok);
  const before = storedHandoffs();
  for (const extra of [
    { decision: '  ' }, { nextStep: ' ' }, { decision: 'x'.repeat(2001) },
    { nextStep: 'x'.repeat(4001) }, { handoffId: null }, { directionVersion: false },
  ]) assert.equal((await submitDecision(id, extra)).error, 'INVALID_INPUT');
  assert.equal((await submitDecision(ordinary.handoff_id)).error, 'NOT_PENDING');
  assert.deepEqual(storedHandoffs(), before);
});

test('CG-12/10: reject a stale decision, accept a reviewed answer once and read it through MCP', async () => {
  const id = await askHuman();
  const before = storedHandoffs();
  beforeStatement = (sql) => {
    if (!/^\s*INSERT INTO handoffs/i.test(sql)) return;
    beforeStatement = () => {};
    setDirection(1);
  };
  const stale = await submitDecision(id);
  assert.equal(stale.error, 'STALE_DIRECTION');
  assert.equal(stale.direction?.version, 1);
  assert.deepEqual(storedHandoffs(), before);
  const updated = { directionVersion: 1, toAi: 'gemini', fromAi: 'chatgpt', status: 'blocked' };
  assert.ok((await submitDecision(id, updated)).ok);
  assert.equal((await submitDecision(id, updated)).error, 'NOT_PENDING');
  const rows = storedHandoffs();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].status, 'done');
  assert.equal(rows[1].created_by, 'alice');
  const result = await listHandoffs({ ...issue, toAi: handoff.fromAi }, colleague);
  assert.ok(result.ok);
  assert.equal(result.handoffs.length, 1);
  const [answer] = result.handoffs;
  assert.equal(answer.reply_to, id);
  assert.equal(answer.from_ai, 'human');
  assert.equal(answer.summary, 'Use links.');
  assert.equal(answer.next_prompt, 'Update the spec.');
  assert.equal(answer.direction_version, 1);
});

test('CG-12: an answer stored without closing its question is finished by the next attempt', async () => {
  const id = await askHuman();
  // Saving an answer takes two statements: store the answer, then close the
  // question. Stop the first save between them, as an outage or timeout could.
  beforeStatement = (sql) => {
    if (!/^\s*UPDATE handoffs SET status/i.test(sql)) return;
    beforeStatement = () => {};
    throw new Error('Simulated interruption');
  };
  assert.equal((await submitDecision(id)).error, 'INTERNAL_ERROR');
  const interrupted = storedHandoffs();
  assert.deepEqual(interrupted.map(row => [row.status, row.parent_id]), [['blocked', null], ['open', id]]);

  // Someone who is not the lead cannot finish the save for the lead.
  assert.equal((await submitDecision(id, {}, colleague)).error, 'ACCESS_DENIED');
  assert.deepEqual(storedHandoffs(), interrupted);

  // Regression: every later attempt used to be refused while the question
  // stayed blocked. The lead tries again, this time with other words. The
  // question is closed and the answer stored first stays the only one.
  const retry = await submitDecision(id, { decision: 'Use uploads.', nextStep: 'Skip the spec.' });
  assert.equal(retry.error, 'NOT_PENDING');
  const finished = storedHandoffs();
  assert.deepEqual(finished, [{ ...interrupted[0], status: 'done' }, interrupted[1]]);
  assert.equal(finished[1].summary, 'Use links.');

  // Jira stops asking, no agent sees a waiting question, and the agent that
  // asked finds the answer exactly once.
  assert.equal((await panelRows()).canAnswer, false);
  const waiting = await listHandoffs({ ...issue, status: 'blocked', toAi: 'human' }, colleague);
  assert.ok(waiting.ok);
  assert.equal(waiting.handoffs.length, 0);
  const inbox = await listHandoffs({ ...issue, toAi: handoff.fromAi }, colleague);
  assert.ok(inbox.ok);
  assert.deepEqual(inbox.handoffs.map(row => [row.reply_to, row.summary]), [[id, 'Use links.']]);

  // One more attempt finds nothing left to do.
  assert.equal((await submitDecision(id)).error, 'NOT_PENDING');
  assert.deepEqual(storedHandoffs(), finished);
});

const submitDirection = (values: Record<string, unknown> = {}, user = actor, project = 'CG') =>
  handler({
    call: {
      functionKey: 'saveDirection',
      payload: {
        baseVersion: 0, goal: 'Initial goal', constraints: '', agentInstructions: '', pivotReason: '', ...values,
      },
    },
    context: { extension: { issue: { key: 'CG-8' }, project: { key: project } } },
  }, user) as Promise<import('../src/contracts').SaveDirectionResult>;

const storedDirections = () => database.prepare('SELECT * FROM directions ORDER BY version').all();

test('CG-9: save as the current lead, independent of user and project fields in the draft', async () => {
  const initial = await submitDirection({
    goal: " Team's goal ", constraints: '  ', agentInstructions: ' Read first ',
    accountId: 'bob', projectKey: 'OTHER', createdBy: 'bob',
  });
  assert.ok(initial.ok);
  assert.equal(initial.direction.goal, "Team's goal");
  assert.equal(initial.direction.constraints, null);
  assert.equal(initial.direction.agent_instructions, 'Read first');
  assert.equal(initial.direction.pivot_reason, null);
  assert.equal(storedDirections()[0].created_by, 'alice');
  const elsewhere = await getDirection({ projectKey: 'OTHER' }, actor);
  assert.ok(elsewhere.ok && elsewhere.direction.version === 0);
  const original = storedDirections()[0];
  const changed = await submitDirection({ baseVersion: 1, pivotReason: ' New scope ', goal: 'Links only' });
  assert.ok(changed.ok);
  assert.equal(changed.direction.pivot_reason, 'New scope');
  const current = await getDirection({ projectKey: 'CG' }, colleague);
  assert.ok(current.ok);
  assert.deepEqual(current.direction, changed.direction);
  assert.deepEqual(storedDirections()[0], original);
});

test('CG-9: recheck the issue, project and lead on every save before reading or writing SQL', async () => {
  const initial = await panel() as import('../src/contracts').PanelData;
  assert.ok(initial.ready && initial.canSteer);
  projectLead = undefined;
  const unknown = await panel() as import('../src/contracts').PanelData;
  assert.ok(unknown.ready && !unknown.canSteer);
  const count = statements;
  const denied = async (result: ReturnType<typeof submitDirection>) => {
    const reply = await result;
    assert.ok(!reply.ok && reply.error === 'ACCESS_DENIED' && !reply.direction);
    assert.equal(statements, count);
  };
  await denied(submitDirection());
  projectLead = 'bob';
  await denied(submitDirection({ accountId: 'bob', canSteer: true }));
  await denied(submitDirection({}, colleague, 'OTHER'));
  deniedIssue = 'CG-8';
  await denied(submitDirection({}, colleague));
  deniedIssue = undefined;
  assert.ok((await submitDirection({}, colleague)).ok);
  assert.equal(storedDirections()[0].created_by, 'bob');
});

test('CG-9: trim before checking limits and require a reason for changes', async () => {
  setDirection(1);
  const full = {
    baseVersion: 1, goal: 'a'.repeat(2000), constraints: 'b'.repeat(4000),
    agentInstructions: 'c'.repeat(4000), pivotReason: 'd'.repeat(1000),
  };
  for (const invalid of [
    { baseVersion: -1 }, { baseVersion: '1' }, { baseVersion: 1.5 }, { goal: '  ' },
    { constraints: false }, { agentInstructions: null }, { pivotReason: '  ' },
    { goal: full.goal + 'x' }, { constraints: full.constraints + 'x' },
    { agentInstructions: full.agentInstructions + 'x' }, { pivotReason: full.pivotReason + 'x' },
  ]) {
    const response = await submitDirection({ ...full, ...invalid });
    assert.ok(!response.ok && response.error === 'INVALID_INPUT');
  }
  assert.equal(statements, 0);
  const response = await submitDirection({ ...full, goal: ' ' + full.goal + ' ' });
  assert.ok(response.ok && response.direction.goal === full.goal);
  assert.equal(storedDirections().length, 2);
});

test('CG-9: a competing insert after the initial version check still wins exactly once', async () => {
  // Put the competing save precisely between the read and the write. A test
  // with two timers might only exercise the earlier version check instead.
  beforeStatement = sql => {
    if (!/^\s*INSERT INTO directions/i.test(sql)) return;
    beforeStatement = () => {};
    setDirection(1);
  };
  const lost = await submitDirection();
  assert.ok(!lost.ok && lost.error === 'STALE_DIRECTION' && lost.direction);
  assert.equal(lost.direction.goal, 'Goal 1');
  assert.equal(storedDirections().length, 1);
  const reviewed = await submitDirection({ baseVersion: lost.direction.version, pivotReason: 'Reviewed change' });
  assert.ok(reviewed.ok && reviewed.direction.version === 2);
});

test('CG-9: a failed insert with no competing save is a storage error, not a conflict', async () => {
  beforeStatement = sql => {
    if (/^\s*INSERT INTO directions/i.test(sql)) throw new Error('test database unavailable');
  };
  const result = await submitDirection();
  assert.ok(!result.ok && result.error === 'INTERNAL_ERROR');
  assert.equal(storedDirections().length, 0);
});

test('CG-9/10/11: two tabs and an agent share one direction, then recover from a pivot', async () => {
  // Start at the panel boundary instead of seeding directions in SQL. Both
  // tabs belong to the same lead. The agent reads through the MCP handlers.
  const save = (baseVersion: number, goal: string, pivotReason: string) =>
    submitDirection({ baseVersion, goal, pivotReason });

  const first = await save(0, 'Support uploads', '');
  assert.ok(first.ok);
  const a = await panel() as import('../src/contracts').PanelData;
  const b = await panel() as import('../src/contracts').PanelData;
  assert.ok(a.ready && b.ready && a.canSteer && b.canSteer);
  assert.equal(a.direction.version, 1);
  assert.equal(b.direction.version, 1);
  const read = await getDirection({ projectKey: 'CG' }, colleague);
  assert.ok(read.ok);
  const original = await postHandoff({ ...handoff, directionVersion: read.direction.version }, actor);
  assert.ok(original.ok);

  const changed = await save(a.direction.version, 'Use links only', 'Avoid storing files');
  assert.ok(changed.ok);
  assert.equal(changed.direction.version, 2);
  const conflict = await save(b.direction.version, 'Store files locally', 'Keep originals');
  assert.ok(!conflict.ok && conflict.error === 'STALE_DIRECTION');
  assert.deepEqual(conflict.direction, changed.direction);

  const reply = { ...handoff, fromAi: 'gemini', toAi: 'claude', replyTo: original.handoff_id };
  const stale = await postHandoff({ ...reply, directionVersion: read.direction.version }, colleague);
  assert.ok(!stale.ok && stale.error === 'STALE_DIRECTION' && stale.direction);
  assert.deepEqual(stale.direction, changed.direction);
  const history = await panel() as import('../src/contracts').PanelData;
  assert.ok(history.ready);
  assert.equal(history.direction.version, 2);
  assert.equal(history.handoffs.length, 1);
  assert.equal(history.handoffs[0].status, 'open');
  assert.equal(history.handoffs[0].directionGoal, 'Support uploads');
  assert.equal(history.handoffs[0].prePivot, true);

  const revised = await postHandoff({
    ...reply, directionVersion: stale.direction.version, summary: 'Replaced uploads with links.',
  }, colleague);
  assert.ok(revised.ok);
  const result = await listHandoffs({ ...issue, status: 'all' }, actor);
  assert.ok(result.ok);
  assert.deepEqual(result.handoffs.map(h => [h.id, h.direction_version, h.status]), [
    [revised.handoff_id, 2, 'open'], [original.handoff_id, 1, 'done'],
  ]);
});

test('CG-8/9/10/12: a human decision survives a pivot and reaches the next reader exactly once', async () => {
  const started = await submitDirection({ goal: 'Support file uploads' });
  assert.ok(started.ok);
  const question = await postHandoff({
    ...handoff, directionVersion: 1, status: 'blocked', toAi: 'human',
    summary: 'Choosing the file flow', nextPrompt: 'Should we upload files?',
  }, colleague);
  assert.ok(question.ok);
  const id = question.handoff_id;
  const changed = await submitDirection({
    goal: 'Use links only', baseVersion: 1, pivotReason: 'Keep documents at their source',
  });
  assert.ok(changed.ok);
  const before = storedHandoffs();

  // An old browser tab is still answering the question under version 1.
  const stale = await submitDecision(id, { decision: 'Upload the files.', directionVersion: 1 });
  assert.equal(stale.error, 'STALE_DIRECTION');
  assert.equal(stale.direction?.version, 2);
  assert.deepEqual(storedHandoffs(), before);
  const waiting = await panel() as import('../src/contracts').PanelData;
  assert.ok(waiting.ready && waiting.canAnswer);
  assert.equal(waiting.handoffs[0].id, id);
  assert.equal(waiting.handoffs[0].status, 'blocked');
  assert.equal(waiting.handoffs[0].prePivot, true);

  const revised = await submitDecision(id, { directionVersion: 2, decision: 'Use links.', nextStep: 'Publish the URL.' });
  assert.ok(revised.ok);
  const direction = await getDirection({ projectKey: 'CG' }, colleague);
  assert.ok(direction.ok);
  assert.equal(direction.direction.goal, 'Use links only');
  const received = await listHandoffs({ ...issue, status: 'all' }, colleague);
  assert.ok(received.ok);
  assert.equal(received.handoffs.length, 2);
  const [answer, parent] = received.handoffs;
  assert.equal(parent.id, id);
  assert.equal(parent.status, 'done');
  assert.equal(answer.reply_to, id);
  assert.equal(answer.from_ai, 'human');
  assert.equal(answer.direction_version, direction.direction.version);
  assert.equal(answer.summary, 'Use links.');
  assert.equal(answer.next_prompt, 'Publish the URL.');
});
