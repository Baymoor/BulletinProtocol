import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

// Replace only the Forge platform boundary. The app still executes its own
// query text, key validation, permission checks, version guard and resolver.
let database: DatabaseSync;
let jiraStatus: number;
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
  const body = match[1] === 'project' ? { key } : {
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

// Save a direction straight to the database. The app has no editor for it yet (CG-9).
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
