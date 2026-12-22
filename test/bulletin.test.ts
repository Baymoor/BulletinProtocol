import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { ReactElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

// Replace only the Forge platform boundary. The app still executes its own
// query text, key validation, permission checks, version guard and resolver.
let database: DatabaseSync;
const migrations: Array<{ name: string; ddl: string }> = [];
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

let bulkBatches: string[][];
let failBatch: number | undefined;
let movedKey: string | undefined;

// Keep a record of Jira calls separately from the SQL receipts. A tool can
// return an error after Jira has already created a real task.
const taskDraft = {
  projectKey: 'CG', summary: 'Check the release notes', description: 'Verify the examples.',
  directionVersion: 0, submissionId: 'draft-1',
};
const taskDocument = {
  type: 'doc', version: 1,
  content: [{ type: 'paragraph', content: [{ type: 'text', text: taskDraft.description }] }],
};
let taskSearches: Array<{ jql: string; fields: string[]; maxResults: number; nextPageToken?: string }>;
let taskCreates: Array<{ fields: Record<string, unknown> }>;
let loseCreateResponse: boolean;
let createStatus: number;
let taskAvailable: boolean;
let consentMissing: boolean;

// Use Forge's own error class, so a new name in a later version fails here.
const { NeedsAuthenticationError }: typeof import('@forge/api/out/api/errors') = require('@forge/api/out/api/errors');

async function requestJira(path: string, options?: { method?: string; body?: string }) {
  if (consentMissing) throw new NeedsAuthenticationError('Authentication Required', 'atlassian-token-service-key');
  if (path === '/rest/api/3/search/jql' && options?.method === 'POST') {
    taskSearches.push(JSON.parse(options.body ?? '{}'));
    const key = movedKey ?? issue.issueKey;
    return Response.json({
      issues: key === deniedIssue ? [] : [{
        key, fields: {
          project: { key: key.split('-')[0] }, issuetype: { name: 'Task' }, status: { name: 'To Do' },
          summary: taskDraft.summary, description: taskDocument,
        },
      }],
      nextPageToken: 'next-page',
    });
  }
  if (path === '/rest/api/3/issue/createmeta/CG/issuetypes?maxResults=200') {
    const issueTypes = [{ id: '60', name: 'Bug', subtask: false }];
    if (taskAvailable) issueTypes.push({ id: '76', name: 'Task', subtask: false });
    return Response.json({ issueTypes, total: issueTypes.length });
  }
  if (path === '/rest/api/3/issue' && options?.method === 'POST') {
    taskCreates.push(JSON.parse(options.body ?? '{}'));
    if (loseCreateResponse) throw new Error('Simulated network loss after Jira accepted the task');
    return Response.json(createStatus === 201 ? { id: '105', key: issue.issueKey } : {}, { status: createStatus });
  }
  if (path === '/rest/api/3/issue/bulkfetch') {
    assert.equal(options?.method, 'POST');
    const body = JSON.parse(options?.body ?? '{}');
    assert.deepEqual(body.fields, ['project', 'summary']);
    const keys: string[] = body.issueIdsOrKeys;
    assert.ok(keys.length > 0 && keys.length <= 100);
    bulkBatches.push(keys);
    if (bulkBatches.length === failBatch) return Response.json({}, { status: 503 });
    return Response.json({
      issues: keys.filter(key => key !== deniedIssue).map(key => ({
        key: key === movedKey ? 'CG-9999' : key,
        fields: { project: { key: key.split('-')[0] }, summary: 'Title ' + key },
      })),
      issueErrors: deniedIssue ? [{ issueIdOrKey: deniedIssue }] : [],
    });
  }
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

mock.module('@forge/api', { exports: {
  asUser: () => ({ requestJira }), route: String.raw,
  getAppContext: () => ({ appAri: { appId: 'test-app' }, environmentAri: { environmentId: 'test-env' } }),
} });
mock.module('@forge/sql', { exports: {
  sql: { prepare },
  migrationRunner: { enqueue(name: string, ddl: string) { migrations.push({ name, ddl }); return this; } },
} });
mock.module('@forge/events', { exports: { Queue: class {} } });

// Three tests also run the Jira panel itself (added by Claude Fable 5.2 on
// 2026-12-19). Each UI Kit component becomes a plain element that keeps its
// name and props. Add a name here when the panel starts using another one.
const uiKit = [
  'Badge', 'Box', 'Button', 'ButtonGroup', 'EmptyState', 'ErrorMessage', 'Form', 'FormFooter', 'FormHeader',
  'FormSection', 'Heading', 'HelperMessage', 'Inline', 'Label', 'Link', 'Lozenge', 'SectionMessage', 'Stack',
  'Text', 'TextArea', 'Textfield',
];
// The panel file hands its top element to Forge as soon as it is loaded. Keep
// that element so a test can render it with React's test renderer.
let panelElement!: ReactElement;
// The panel's bridge calls go to the real resolver, as the lead on CG-8. Each
// call is remembered so a test can wait until the panel has finished.
let bridgeCalls: Promise<unknown>[];
// Name a resolver here to lose its next response on the way back: the server
// finishes its work, but the panel only sees a failed call.
let loseResponseTo: string | undefined;
function invoke(functionKey: string, payload?: unknown) {
  const projectCall = ['getProjectData', 'getBoard', 'getBoardItem', 'answerBoardDecision', 'changeBoardImpact'].includes(functionKey);
  let call = projectCall ? onProject(functionKey, payload) : handler({
    call: { functionKey, payload },
    context: { extension: { issue: { key: 'CG-8' }, project: { key: 'CG', type: 'software' } } },
  }, actor);
  if (functionKey === loseResponseTo) {
    loseResponseTo = undefined;
    call = call.then(() => { throw new Error('Simulated lost response'); });
  }
  bridgeCalls.push(call);
  return call;
}
mock.module('@forge/react', { exports: {
  default: { render: (element: ReactElement) => { panelElement = element; } },
  xcss: (style: unknown) => style,
  ...Object.fromEntries(uiKit.map(name => [name, name])),
} });
let boardSearch: string;
let historyUnavailable: boolean;
mock.module('@forge/bridge', { exports: {
  makeInvoke: () => invoke,
  view: {
    createHistory: async () => {
      if (historyUnavailable) throw new Error('History is unavailable');
      return {
        location: { pathname: '/', search: boardSearch },
        replace: ({ search }: { search: string }) => { boardSearch = search; },
      };
    },
    getContext: async () => ({ extension: { location: 'https://example.atlassian.net/page' + boardSearch } }),
  },
} });

require('../src/schema');
const { storeReferences }: typeof import('../src/handoff-store') = require('../src/handoff-store');
const {
  getDirection, listTasks, createTask, listHandoffs, postHandoff: postRequest, submitResult, reviewHandoff, listAttachments,
}: typeof import('../src/tools') = require('../src/tools');
const { handler }: typeof import('../src/resolvers') = require('../src/resolvers');
const { handler: projectHandler }: typeof import('../src/project') = require('../src/project');
require('../src/frontend/project');
const projectElement = panelElement;
require('../src/frontend/index');

// A client assigns one new ID per intentional submission. Retry tests below
// supply a fixed ID to the raw handler to simulate a lost acknowledgement.
let sequence = 0;
const postHandoff: typeof postRequest = (payload, context) =>
  postRequest({ submissionId: 'test-' + ++sequence, ...payload }, context);
const resultFor = (handoffId: number) => ({
  ...issue, handoffId, directionVersion: 0, summary: 'Reviewed the diagram.', fromAi: 'gemini',
  submissionId: 'result-' + handoffId,
});
const reviewFor = (handoffId: number) => ({
  ...issue, handoffId, directionVersion: 0, summary: 'Accepted.', fromAi: 'claude',
  outcome: 'accept', submissionId: 'review-' + handoffId,
});

beforeEach(() => {
  boardSearch = '';
  historyUnavailable = false;
  taskSearches = [];
  taskCreates = [];
  loseCreateResponse = false;
  createStatus = 201;
  taskAvailable = true;
  consentMissing = false;
  bulkBatches = [];
  failBatch = undefined;
  movedKey = undefined;
  jiraStatus = 200;
  projectLead = 'alice';
  deniedIssue = undefined;
  statements = 0;
  beforeStatement = () => {};
  bridgeCalls = [];
  loseResponseTo = undefined;
  canonicalKey = undefined;
  database = new DatabaseSync(':memory:');
  applyMigrations();
});

function applyMigrations(start = 0, end = migrations.length) {
  // Run the app's DDL with SQLite's primary key syntax and without MySQL's
  // inline secondary indexes. A real Forge deployment still needs its own test.
  for (const { ddl } of migrations.slice(start, end)) {
    database.exec(ddl
      .replace('ADD COLUMN IF NOT EXISTS', 'ADD COLUMN')
      .replace('BIGINT', 'INTEGER')
      .replace('AUTO_INCREMENT ', '')
      .replace(/UNIQUE KEY \w+/g, 'UNIQUE')
      .replace(/,\s*KEY idx_[^()]+\([^)]*\)/g, ''));
  }
}
afterEach(() => database.close());

test('SQL: the ERD shows every table, field and primary key after all migrations', () => {
  // Use the migrated database so ALTER TABLE additions count too. Comparing
  // field names per table catches a column drawn on the wrong side of a link.
  const diagram = readFileSync('docs/architecture/forge-sql.svg', 'utf8');
  const tables = database.prepare(
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  ).all().map(row => String(row.name));
  const cards = [...diagram.matchAll(/<g id="(\w+)"[^>]*>([\s\S]*?)<\/g>/g)];
  assert.deepEqual(cards.map(match => match[1]).sort(), tables, 'ERD tables');

  for (const [, table, card] of cards) {
    const columns = database.prepare('SELECT name, pk FROM pragma_table_info(?) ORDER BY name').all(table);
    const fields = [...card.matchAll(/class="field( pk)?">(\w+)<\/text>/g)];
    assert.deepEqual(fields.map(field => field[2]).sort(), columns.map(column => column.name), table);
    const primary = fields.filter(field => field[1]).map(field => field[2]).sort();
    assert.deepEqual(primary, columns.filter(column => column.pk).map(column => column.name), table + ' primary key');
  }
});

const panel = (projectKey = 'CG') => handler({
  call: { functionKey: 'getPanelData' },
  context: { extension: { issue: { key: 'CG-8' }, project: { key: projectKey } } },
}, actor);

// Seed a direction for tests that need a specific initial state or a competing write.
const setDirection = (version: number) => database
  .prepare('INSERT INTO directions (project_key, version, goal, pivot_reason, created_by) VALUES (?, ?, ?, ?, ?)')
  .run('CG', version, `Goal ${version}`, version === 1 ? null : `Reason ${version}`, 'alice');
const storedHandoffs = () => database.prepare('SELECT * FROM handoffs ORDER BY id').all().map((row) => ({ ...row }));

// Exercise the candidate request handler with the same Forge invocation,
// issue resolver and SQLite fixture as the existing client contract.
const request = {
  ...handoff, submissionId: 'diagram-1', attachmentIds: '18',
  referenceUrls: 'https://example.org/a%20b#L19\nhttps://example.org/q?a=1%2F2',
};
const candidatePanel = async () => {
  const data = await panel() as import('../src/contracts').PanelData;
  assert.ok(data.ready);
  return data.handoffs;
};

test('Upgrade: run the additive migrations over populated v003 tables without hiding older history', async () => {
  assert.deepEqual(migrations.map(step => step.name.slice(0, 4)),
    Array.from({ length: 19 }, (_, i) => 'v' + String(i + 1).padStart(3, '0')));
  database.close();
  database = new DatabaseSync(':memory:');
  applyMigrations(0, 3);
  setDirection(1);
  database.exec(`INSERT INTO handoffs(project_key, issue_key, direction_version, from_ai, to_ai, summary,
    next_prompt, created_by) VALUES ('CG','CG-8',1,'claude','gemini','Original','Check it','alice'),
    ('CG','CG-8',1,'gemini','claude','Another','Test it','bob')`);
  applyMigrations(3);
  const old = await listHandoffs(issue, actor);
  assert.ok(old.ok);
  assert.deepEqual(old.handoffs.map(message => message.summary), ['Another', 'Original']);
  assert.deepEqual((await candidatePanel()).map(row => row.referenceUrls), [[], []]);
});

test('Tasks: a caller discovers To Do work and can page through Jira without a handoff', async () => {
  const first = await listTasks({ projectKey: 'CG', limit: 3 }, actor);
  assert.ok(first.ok);
  assert.equal(first.project_key, 'CG');
  assert.equal(first.next_page_token, 'next-page');
  assert.equal(first.tasks.length, 1);
  const task = first.tasks[0];
  assert.equal(task.issue_key, issue.issueKey);
  assert.equal(task.summary, taskDraft.summary);
  assert.equal(task.description, taskDraft.description);
  assert.equal(task.issue_type, 'Task');
  assert.equal(task.status, 'To Do');
  const query = taskSearches[0];
  assert.match(query.jql, /project\s*=\s*["']?CG\b/i);
  assert.match(query.jql, /statusCategory\s*=\s*["']?(To Do|2)\b/i);
  assert.equal(query.maxResults, 3);
  assert.deepEqual([...query.fields].sort(), ['description', 'issuetype', 'project', 'status', 'summary']);
  deniedIssue = issue.issueKey;
  const next = await listTasks({ projectKey: 'CG', nextPageToken: first.next_page_token }, actor);
  assert.ok(next.ok && next.tasks.length === 0);
  assert.equal(taskSearches[1].nextPageToken, 'next-page');
  assert.deepEqual(storedHandoffs(), []);
});

test('Tasks: caller input cannot expand the search or leak an issue from another project', async () => {
  for (const change of [{ projectKey: 'CG OR project=OTHER' }, { status: 'done OR 1=1' }, { limit: 26 }]) {
    const result = await listTasks({ projectKey: 'CG', ...change }, actor);
    assert.ok(!result.ok && result.error === 'INVALID_INPUT');
  }
  assert.equal(taskSearches.length, 0);
  movedKey = 'OTHER-1';
  const result = await listTasks({ projectKey: 'CG', status: 'all' }, actor);
  assert.ok(!result.ok || result.tasks.length === 0);
  assert.doesNotMatch(JSON.stringify(result), /OTHER-1|Check the release notes/);
});

test('Tasks: neither tool can bypass Jira project access with a supplied account ID', async () => {
  jiraStatus = 403;
  for (const caller of [{}, actor]) {
    const forged = { ...taskDraft, accountId: 'alice' };
    const listing = await listTasks({ projectKey: 'CG', accountId: 'alice' }, caller);
    const creation = await createTask(forged, caller);
    assert.ok(!listing.ok && listing.error === 'ACCESS_DENIED');
    assert.ok(!creation.ok && creation.error === 'ACCESS_DENIED');
  }
  assert.equal(taskSearches.length + taskCreates.length + statements, 0);
});

test('Tasks: invalid, stale or unavailable Task requests cannot create a Jira issue', async () => {
  for (const change of [{ summary: '   ' }, { submissionId: 'bad id' }, { directionVersion: -1 }]) {
    const result = await createTask({ ...taskDraft, ...change }, actor);
    assert.ok(!result.ok && result.error === 'INVALID_INPUT');
  }
  setDirection(1);
  const stale = await createTask(taskDraft, actor);
  assert.ok(!stale.ok && stale.error === 'STALE_DIRECTION');
  taskAvailable = false;
  const unavailable = await createTask({ ...taskDraft, directionVersion: 1, submissionId: 'draft-2' }, actor);
  assert.equal(unavailable.ok, false);
  assert.equal(taskCreates.length, 0);
});

test('Tasks: use the project Task ID and Jira document format, then replay only with issue access', async () => {
  const result = await createTask(taskDraft, actor);
  assert.ok(result.ok && result.issue_key === issue.issueKey);
  assert.deepEqual(taskCreates[0].fields, {
    project: { key: 'CG' }, issuetype: { id: '76' }, summary: taskDraft.summary, description: taskDocument,
  });
  const replay = await createTask(taskDraft, actor);
  assert.ok(replay.ok && replay.issue_key === result.issue_key);
  const conflict = await createTask({ ...taskDraft, summary: 'Different work' }, actor);
  assert.ok(!conflict.ok && conflict.error === 'SUBMISSION_CONFLICT');
  deniedIssue = issue.issueKey;
  const denied = await createTask(taskDraft, actor);
  assert.ok(!denied.ok && denied.error === 'ACCESS_DENIED');
  assert.equal(taskCreates.length, 1);
  assert.deepEqual(storedHandoffs(), []);
});

test('Tasks: a new issue reaches the board on its first handoff and completes after review', async () => {
  const created = await createTask(taskDraft, actor);
  assert.ok(created.ok);
  assert.deepEqual(await boardCards(), []);
  const sent = await postHandoff({
    ...handoff, issueKey: created.issue_key, summary: taskDraft.summary, nextPrompt: taskDraft.description,
  }, actor);
  assert.ok(sent.ok);
  const incoming = await listHandoffs({ issueKey: created.issue_key, toAi: 'gemini' }, colleague);
  assert.ok(incoming.ok && incoming.handoffs[0].id === sent.handoff_id);
  const result = await submitResult(resultFor(sent.handoff_id), colleague);
  assert.ok(result.ok);
  assert.equal((await boardCards())[0].lane, 'progress');
  const review = await reviewHandoff(reviewFor(sent.handoff_id), actor);
  assert.ok(review.ok);
  const [card] = await boardCards();
  assert.equal(card.issueKey, created.issue_key);
  assert.equal(card.lane, 'completed');
  assert.equal(taskCreates.length, 1);

  // The card count and the View handoffs button use different resolvers.
  // Open the card as a lead and check the actual result and review.
  const board = await openPanel(projectElement);
  try {
    await board.click('open-board');
    await board.click('expand-' + created.issue_key);
    const prefix = 'handoff-' + sent.handoff_id;
    assert.ok(board.labels(sent.handoff_id).includes('Accepted'));
    assert.equal(board.shown(prefix + '-result-' + result.reply_id).length, 1);
    assert.equal(board.shown(prefix + '-review-' + review.reply_id).length, 1);
  } finally { await board.close(); }
});

test('Tasks: two simultaneous submissions send only one create request to Jira', async () => {
  const results = await Promise.all([createTask(taskDraft, actor), createTask(taskDraft, actor)]);
  assert.ok(results.some(result => result.ok && result.issue_key === issue.issueKey));
  assert.equal(taskCreates.length, 1);
});

test('Tasks: a definite Jira refusal releases the reservation for a retry with restored access', async () => {
  createStatus = 403;
  const denied = await createTask(taskDraft, actor);
  assert.ok(!denied.ok && denied.error === 'ACCESS_DENIED');
  createStatus = 201;
  assert.ok((await createTask(taskDraft, actor)).ok);
  assert.equal(taskCreates.length, 2);
});

test('Tasks: losing the Jira response cannot cause another POST on retry', async () => {
  loseCreateResponse = true;
  assert.equal((await createTask(taskDraft, actor)).ok, false);
  loseCreateResponse = false;
  const retry = await createTask(taskDraft, actor);
  assert.equal(retry.ok, false);
  assert.equal(taskCreates.length, 1);
});

test('CG-8: keep the previously deployed numeric page sizes in panel and MCP queries', async () => {
  const reads: string[] = [];
  beforeStatement = text => {
    if (/FROM handoffs h\b/i.test(text)) reads.push(text.trim());
  };
  await candidatePanel();
  for (const limit of [undefined, '3', 0, 100, '5.5', '7 OR 1=1']) {
    const result = await listHandoffs({ ...issue, limit }, actor);
    assert.ok(result.ok);
  }
  // SQLite accepts either style. This checks the query we send to Forge
  // and keeps malformed input out of the one numeric SQL literal.
  assert.deepEqual(reads.map(text => text.split(/\s+/).slice(-2).join(' ')), [
    'LIMIT 20', 'LIMIT 10', 'LIMIT 3', 'LIMIT 1', 'LIMIT 25', 'LIMIT 10', 'LIMIT 10',
  ]);
});

test('Board and issue details sort without a correlated subquery in ORDER BY', async () => {
  // SQLite accepts the nested lookup that failed in the DEV panel.
  // Inspect the SQL sent by both routes, including when there are no rows.
  const sorts: string[] = [];
  beforeStatement = sql => {
    if (/AS awaiting_review/i.test(sql)) sorts.push(sql.slice(sql.lastIndexOf('ORDER BY')));
  };
  await onProject('getBoardItem', issue);
  await panel();
  assert.equal(sorts.length, 2);
  for (const sort of sorts) {
    assert.match(sort, /^ORDER BY .*unresolved DESC/i);
    assert.doesNotMatch(sort, /\b(SELECT|EXISTS)\b/i);
  }
});

test('CG-8: the shared reader refuses unsafe page sizes before preparing any SQL', async () => {
  const { readExchanges }: typeof import('../src/exchange-read') = require('../src/exchange-read');
  for (const limit of [0, -1, 26, 3.5, NaN, Infinity, '10' as unknown as number]) {
    await assert.rejects(readExchanges('CG-8', 'CG', { limit }), RangeError);
  }
  assert.equal(statements, 0);
});

test('CG-8: a failed panel read logs the stage and database codes without user data', async t => {
  const logs = t.mock.method(console, 'error', () => {});
  const failure = Object.assign(new Error('private content'), {
    name: 'ForgeSQLError', code: 'SQL_EXECUTION_ERROR',
    context: { debug: { errno: 1064, sqlMessage: 'private SQL and parameters' } },
  });
  beforeStatement = text => {
    if (/FROM handoffs h\b/i.test(text)) throw failure;
  };
  assert.deepEqual(await panel(), { ready: false });
  assert.deepEqual(logs.mock.calls.map(call => call.arguments), [
    ['getPanelData failed:', 'handoffs', 'SQL_EXECUTION_ERROR', 1064],
  ]);
});

test('CG-8: unknown SQL details stay out of MCP logs and responses', async t => {
  const logs = t.mock.method(console, 'error', () => {});
  beforeStatement = () => {
    throw Object.assign(new Error('private content'), {
      name: 'ForgeSQLError', code: 'private value',
      context: { debug: { errno: 'private value' } },
    });
  };
  const result = await listHandoffs(issue, actor);
  assert.ok(!result.ok && result.error === 'INTERNAL_ERROR');
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.deepEqual(logs.mock.calls.map(call => call.arguments), [
    ['list-handoffs failed:', 'tool', 'ForgeSQLError', null],
  ]);
});

test('Request: malformed IDs, unsafe links, legacy replies and unknown files leave no new work', async () => {
  for (const change of [{ submissionId: undefined }, { submissionId: 'bad id' }, { replyTo: 1 },
    { fromAi: 'human' }, { attachmentIds: [] }, { referenceUrls: 'https://a.org\nhttp://b.org' },
    { referenceUrls: 'https://user:pass@a.org' }]) {
    const response = await postRequest({ ...request, ...change }, actor);
    assert.ok(!response.ok && response.error === 'INVALID_INPUT');
  }
  assert.equal(statements, 0);
  const bad = await postRequest({ ...request, attachmentIds: '99' }, actor);
  assert.ok(!bad.ok && bad.error === 'UNKNOWN_ATTACHMENT');
  assert.deepEqual(storedHandoffs(), []);
});

test('Request: a lost confirmation replays once after a pivot, but changed work and revoked access fail', async () => {
  const first = await postRequest(request, actor);
  assert.ok(first.ok);
  setDirection(1);
  assert.deepEqual(await postRequest(request, actor), first);
  for (const changed of [{ summary: 'Different' }, { referenceUrls: 'https://example.org/b' },
    { attachmentIds: '' }, { directionVersion: 1 }]) {
    const conflict = await postRequest({ ...request, ...changed }, actor);
    assert.ok(!conflict.ok && conflict.error === 'SUBMISSION_CONFLICT');
  }
  const other = await postRequest({ ...request, directionVersion: 1 }, colleague);
  assert.ok(other.ok && other.handoff_id !== first.handoff_id);
  assert.equal(storedHandoffs().length, 2);
  deniedIssue = issue.issueKey;
  const before = statements;
  const denied = await postRequest(request, actor);
  assert.ok(!denied.ok && denied.error === 'ACCESS_DENIED');
  assert.equal(statements, before);
});

test('Request: the same send racing twice gives one request, one file and one copy of each URL', async () => {
  const [a, b] = await Promise.all([postRequest(request, actor), postRequest(request, actor)]);
  assert.ok(a.ok && b.ok);
  assert.deepEqual(a, b);
  assert.equal(storedHandoffs().length, 1);
  assert.equal(database.prepare('SELECT count(*) AS n FROM artifacts').get()?.n, 1);
  assert.equal(database.prepare('SELECT count(*) AS n FROM handoff_references').get()?.n, 2);
});

for (const stage of ['INSERT INTO handoff_references', 'INSERT INTO artifacts', 'UPDATE handoffs SET published']) {
  test('Request: hidden until retry after interruption at ' + stage, async () => {
    beforeStatement = text => {
      if (!text.trimStart().startsWith(stage)) return;
      beforeStatement = () => {};
      throw new Error('Simulated outage');
    };
    const pending = await postRequest(request, actor);
    assert.ok(!pending.ok && pending.error === 'SAVE_PENDING');
    const [hidden] = storedHandoffs();
    assert.equal(hidden.published, 0);
    const list = await listHandoffs({ ...issue, status: 'all' }, colleague);
    assert.ok(list.ok && list.handoffs.length === 0);
    assert.deepEqual(await candidatePanel(), []);
    const attachments = await listAttachments(issue, colleague);
    assert.ok(attachments.ok && attachments.attachments[0].handoff_ids.length === 0);
    const altered = await postRequest({ ...request, referenceUrls: '' }, actor);
    assert.ok(!altered.ok && altered.error === 'SUBMISSION_CONFLICT');
    const retry = await postRequest(request, actor);
    assert.ok(retry.ok && retry.handoff_id === hidden.id);
    assert.equal(storedHandoffs().length, 1);
    const delivered = await listHandoffs(issue, colleague);
    assert.ok(delivered.ok && delivered.handoffs.length === 1);
    assert.deepEqual(delivered.handoffs[0].reference_urls, request.referenceUrls.split('\n'));
    assert.equal(delivered.handoffs[0].attachments[0].attachment_id, '18');
    assert.deepEqual((await candidatePanel())[0].referenceUrls, request.referenceUrls.split('\n'));
  });
}

test('Request: a pivot during link storage prevents publication even if the sender retries', async () => {
  beforeStatement = text => {
    if (!text.trimStart().startsWith('UPDATE handoffs SET published')) return;
    beforeStatement = () => {};
    setDirection(1);
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const rejected = await postRequest(request, actor);
    assert.ok(!rejected.ok && rejected.error === 'STALE_DIRECTION');
  }
  assert.deepEqual(await candidatePanel(), []);
  assert.equal(storedHandoffs()[0].published, 0);
  const revised = await postRequest({ ...request, directionVersion: 1, submissionId: 'revised' }, actor);
  assert.ok(revised.ok);
  assert.deepEqual((await candidatePanel()).map(row => row.id), [revised.handoff_id]);
});

test('Exchange: a pending review stays visible after 26 posts and links stay with the correct author', async () => {
  const first = await postRequest(request, actor);
  assert.ok(first.ok);
  const id = first.handoff_id;
  // Seed the two independently authored rows until the action adapters land.
  const reply = database.prepare(`INSERT INTO handoff_replies (handoff_id, kind, issue_key,
    direction_version, from_ai, created_by, summary, outcome, submission_id, fingerprint, published)
    VALUES (?, ?, 'CG-8', 0, ?, ?, ?, ?, ?, 'fixture', ?)`);
  const result = () => reply.run(id, 'result', 'gemini', 'bob', 'Checked', null, 'response', 0);
  const resultId = Number(result().lastInsertRowid);
  assert.throws(() => reply.run(id, 'result', 'gemini', 'bob', 'Duplicate', null, 'other', 1), /UNIQUE/);
  const resultUrls = ['https://example.org/sample#L5'];
  await storeReferences('reply_id', resultId, resultUrls);
  assert.equal((await candidatePanel())[0].result, undefined);
  database.prepare('UPDATE handoff_replies SET published = 1 WHERE id = ?').run(resultId);
  for (let i = 0; i < 26; i++) {
    assert.ok((await postRequest({ ...handoff, submissionId: 'independent-' + i }, actor)).ok);
  }
  const inbox = await listHandoffs({ ...issue, toAi: 'claude', limit: 1 }, actor);
  assert.ok(inbox.ok);
  const [waiting] = inbox.handoffs;
  assert.equal(waiting.id, id);
  assert.equal(waiting.awaiting_review, true);
  assert.equal(waiting.status, 'open');
  assert.equal(waiting.result?.from_ai, 'gemini');
  assert.deepEqual(waiting.result?.reference_urls, resultUrls);
  assert.deepEqual(waiting.reference_urls, request.referenceUrls.split('\n'));
  const [card] = await candidatePanel();
  assert.ok(card.awaitingReview);
  assert.equal(card.result?.id, resultId);
  assert.deepEqual(card.result?.referenceUrls, resultUrls);
  const review = reply.run(id, 'review', 'claude', 'alice', 'Approved', 'accept', 'final', 1);
  assert.throws(() => reply.run(id, 'review', 'claude', 'alice', 'Other', 'accept', 'extra', 1), /UNIQUE/);
  await storeReferences('reply_id', Number(review.lastInsertRowid), ['https://example.org/review']);
  database.prepare("UPDATE handoffs SET status = 'done' WHERE id = ?").run(id);
  const closed = await listHandoffs({ ...issue, status: 'done' }, actor);
  assert.ok(closed.ok);
  assert.equal(closed.handoffs[0].awaiting_review, false);
  assert.equal(closed.handoffs[0].review?.outcome, 'accept');
  assert.deepEqual(closed.handoffs[0].review?.reference_urls, ['https://example.org/review']);
  assert.deepEqual(closed.handoffs[0].result?.reference_urls, resultUrls);
});

test('Exchange: a previous attempt is unique and never discloses a restricted issue', async () => {
  const first = await postRequest({ ...handoff, submissionId: 'first', issueKey: 'CG-9' }, actor);
  const second = await postRequest(request, actor);
  const third = await postRequest({ ...handoff, submissionId: 'third' }, actor);
  assert.ok(first.ok && second.ok && third.ok);
  const link = database.prepare('UPDATE handoffs SET follow_up_of = ? WHERE id = ?');
  link.run(first.handoff_id, second.handoff_id);
  assert.throws(() => link.run(first.handoff_id, third.handoff_id), /UNIQUE/);
  link.run(second.handoff_id, third.handoff_id);
  deniedIssue = 'CG-9';
  const visible = await listHandoffs(issue, actor);
  assert.ok(visible.ok);
  assert.deepEqual(visible.handoffs.map(row => row.follow_up_of), [second.handoff_id, null]);
  assert.deepEqual((await candidatePanel()).map(row => row.followUpOf), [second.handoff_id, null]);
});

test('CG-8: an unset project returns v0 and a reader can retrieve the exact handoff', async () => {
  const direction = await getDirection({ projectKey: 'cg' }, actor);
  assert.ok(direction.ok);
  assert.equal(direction.direction.version, 0);
  assert.equal(direction.direction.goal, null);
  assert.match(direction.hint, /Ask the project lead to set one in Jira/);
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
  const reply = await submitResult({ ...resultFor(1), issueKey: 'CG-9' }, actor);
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

test('N2: a new user gets Forge\'s own consent question from every first read', async () => {
  // Forge can only ask the user to allow access when this error reaches it.
  consentMissing = true;
  const consent = { name: 'NEEDS_AUTHENTICATION_ERR' };
  await assert.rejects(async () => onProject('getProjectData'), consent, 'Project page');
  await assert.rejects(async () => panel(), consent, 'Issue panel');
  await assert.rejects(getDirection({ projectKey: 'CG' }, actor), consent, 'MCP project read');
  await assert.rejects(listHandoffs(issue, actor), consent, 'MCP issue read');
  assert.equal(statements, 0);
});

test('N2: every tool that needs the database says when setup has not finished', async t => {
  // This is how Forge SQL reports a missing table (1146) or column (1054).
  t.mock.method(console, 'error', () => {});
  for (const errno of [1146, 1054]) {
    beforeStatement = () => {
      throw Object.assign(new Error('Unknown SQL execution error'), {
        name: 'ForgeSQLError', code: 'SQL_EXECUTION_ERROR', context: { debug: { errno } },
      });
    };
    const answers = await Promise.all([
      getDirection({ projectKey: 'CG' }, actor), createTask(taskDraft, actor),
      listHandoffs(issue, actor), postHandoff(handoff, actor), submitResult(resultFor(1), actor),
      reviewHandoff(reviewFor(1), actor), listAttachments(issue, actor),
    ]);
    assert.deepEqual(answers.map(answer => !answer.ok && answer.error), Array(7).fill('NOT_READY'));
  }
  assert.deepEqual(taskCreates, [], 'No Jira task before the app can remember it');
});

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
  const reply = resultFor(parent.handoff_id);
  for (const directionVersion of [0, 2]) {
    const rejected = await submitResult({ ...reply, directionVersion }, colleague);
    assert.ok(!rejected.ok);
    assert.equal(rejected.error, 'STALE_DIRECTION');
    assert.equal(rejected.direction?.version, 1);
  }
  const messages = await listHandoffs({ ...issue, status: 'all' }, actor);
  assert.ok(messages.ok);
  assert.equal(messages.handoffs.length, 1);
  assert.equal(messages.handoffs[0].status, 'open');
  assert.equal(messages.handoffs[0].pre_pivot, true);
  assert.ok((await submitResult({ ...reply, directionVersion: 1 }, colleague)).ok);
  assert.equal(storedHandoffs()[0].status, 'open');
  assert.ok((await reviewHandoff({ ...reviewFor(parent.handoff_id), directionVersion: 1 }, actor)).ok);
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
test('CG-10/N3: ten ordered pivots each reject the outdated reply, then a fresh result awaits review', async () => {
  setDirection(1);
  const parent = await postHandoff({ ...handoff, directionVersion: 1 }, actor);
  assert.ok(parent.ok);
  const other = await postHandoff({ ...handoff, directionVersion: 1, summary: 'A separate open handoff.' }, actor);
  assert.ok(other.ok);
  const before = storedHandoffs();
  const reply = resultFor(parent.handoff_id);

  for (let version = 2; version <= 11; version++) {
    setDirection(version);
    const rejected = await submitResult({ ...reply, directionVersion: version - 1 }, colleague);
    assert.ok(!rejected.ok);
    assert.equal(rejected.error, 'STALE_DIRECTION');
    assert.equal(rejected.direction?.version, version);
    assert.equal(rejected.direction?.goal, `Goal ${version}`);
    assert.equal(rejected.direction?.pivot_reason, `Reason ${version}`);
    // Full rows show that no reply was added and both handoffs are untouched.
    assert.deepEqual(storedHandoffs(), before);
  }

  const accepted = await submitResult({ ...reply, directionVersion: 11 }, colleague);
  assert.ok(accepted.ok);
  assert.deepEqual(storedHandoffs(), before);
  const saved = database.prepare('SELECT * FROM handoff_replies').all();
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, accepted.reply_id);
  assert.equal(saved[0].handoff_id, parent.handoff_id);
  assert.equal(saved[0].direction_version, 11);
  const review = await reviewHandoff({ ...reviewFor(parent.handoff_id), directionVersion: 11 }, actor);
  assert.ok(review.ok);
  assert.deepEqual(storedHandoffs(), [{ ...before[0], status: 'done' }, before[1]]);
});

// The first version check passes, then the new direction is saved right before
// the reply would be. v0 to v1 is the developer's first direction, v1 to v2 a pivot.
for (const used of [0, 1]) {
  test(`CG-10: a change from v${used} to v${used + 1} between the version check and the insert still rejects the reply`, async () => {
    if (used > 0) setDirection(used);
    const parent = await postHandoff({ ...handoff, directionVersion: used }, actor);
    assert.ok(parent.ok);
    const before = storedHandoffs();
    const reply = { ...resultFor(parent.handoff_id), referenceUrls: 'https://example.org/ref' };

    beforeStatement = (sql) => {
      if (!/^\s*INSERT INTO handoff_replies/i.test(sql)) return;
      beforeStatement = () => {}; // change the direction once only
      setDirection(used + 1);
    };
    const rejected = await submitResult({ ...reply, directionVersion: used }, colleague);
    assert.ok(!rejected.ok);
    assert.equal(rejected.error, 'STALE_DIRECTION');
    assert.equal(rejected.direction?.version, used + 1);
    // No reply was added, the parent is still open and no file was linked.
    assert.deepEqual(storedHandoffs(), before);
    const files = await listAttachments(issue, colleague);
    assert.ok(files.ok);
    assert.deepEqual(files.attachments[0].handoff_ids, []);

    const accepted = await submitResult({ ...reply, directionVersion: used + 1 }, colleague);
    assert.ok(accepted.ok);
    assert.equal(storedHandoffs()[0].status, 'open');
    assert.equal(database.prepare('SELECT count(*) AS n FROM handoff_references').get()?.n, 1);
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
    ...resultFor(request.id), fromAi: request.to_ai, summary: 'Updated the diagram.',
  };
  const stale = await submitResult({ ...reply, directionVersion: request.direction_version }, colleague);
  assert.ok(!stale.ok && stale.error === 'STALE_DIRECTION' && stale.direction);
  assert.equal(stale.direction.version, 2);
  const sent = await submitResult({ ...reply, directionVersion: stale.direction.version }, colleague);
  assert.ok(sent.ok);
  const returned = await listHandoffs({ ...issue, toAi: handoff.fromAi }, actor);
  assert.ok(returned.ok);
  assert.equal(returned.handoffs.length, 1);
  const [response] = returned.handoffs;
  assert.equal(response.id, request.id);
  assert.equal(response.result?.summary, reply.summary);
  assert.ok(response.awaiting_review);
  const view = await panel() as import('../src/contracts').PanelData;
  assert.ok(view.ready);
  assert.equal(view.direction.version, 2);
  assert.equal(view.handoffs.length, 1);
  const [historical] = view.handoffs;
  assert.equal(historical.result?.id, sent.reply_id);
  assert.equal(historical.result?.summary, response.result?.summary);
  assert.equal(historical.result?.directionVersion, 2);
  assert.equal(historical.id, request.id);
  assert.equal(historical.directionGoal, 'Goal 1');
  assert.equal(historical.prePivot, true);
  assert.equal(historical.status, 'open');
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
    await submitResult(resultFor(saved.handoff_id), colleague),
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
      ...handoff, summary: 'Message ' + i,
    }, actor);
    assert.ok(sent.ok);
    // Older versions accepted blocked messages addressed to agents.
    if (i === 0 || i === 10) database.prepare("UPDATE handoffs SET status = 'blocked' WHERE id = ?").run(sent.handoff_id);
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
  assert.ok(!forged.ok && forged.error === 'INVALID_INPUT');
  const disguised = await submitResult({ ...resultFor(id), viaPanel: true }, actor);
  assert.ok(!disguised.ok && disguised.error === 'HUMAN_DECISION_REQUIRED');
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
  const invalid = await postHandoff({ ...handoff, status: 'blocked' }, actor);
  assert.ok(!invalid.ok && invalid.error === 'INVALID_INPUT');
  const ordinary = await postHandoff(handoff, actor);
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
  const [card] = await boardCards();
  assert.deepEqual([card.decisions, card.completed, card.lane], [0, 1, 'completed']);
  assert.equal((await panelRows()).canAnswer, false);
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

// The remaining tests drive the actual action handlers, database statements,
// Jira resolver and issue panel. No rows are seeded for these exchanges.
const askAgain = (id: number) => ({
  ...reviewFor(id), outcome: 'follow_up', summary: 'The link still needs checking.',
  stillNeeded: 'Get an accessible source.', availableAgents: 'gemini,chatgpt,claude',
});

async function reachFourthAttempt() {
  const request = await postHandoff(handoff, actor);
  assert.ok(request.ok);
  let id = request.handoff_id;
  const assignments = ['gemini', 'gemini', 'chatgpt', 'claude'];
  for (let i = 0; i < 3; i++) {
    const result = await submitResult({ ...resultFor(id), fromAi: assignments[i] }, colleague);
    assert.ok(result.ok && !result.closed);
    const review = await reviewHandoff(askAgain(id), actor);
    assert.ok(review.ok && review.closed && review.next_handoff_id);
    assert.equal(review.alert_lead, i === 1);
    assert.equal(review.assigned_to, assignments[i + 1]);
    assert.deepEqual(await reviewHandoff(askAgain(id), actor), review);
    const [next] = await candidatePanel();
    assert.equal(next.followUpOf, id);
    assert.equal(next.nextPrompt, askAgain(id).stillNeeded);
    id = review.next_handoff_id;
  }
  assert.equal(storedHandoffs().length, 4);
  return id;
}

test('Attempt four: a separate sender review can accept its own result, with matching account and label', async () => {
  const id = await reachFourthAttempt();
  const response = { ...resultFor(id), fromAi: 'claude', referenceUrls: 'https://example.org/result#L7' };
  const sent = await submitResult(response, actor);
  assert.ok(sent.ok && !sent.closed);
  const [pending] = await candidatePanel();
  assert.ok(pending.awaitingReview);
  assert.equal(pending.status, 'open');
  assert.deepEqual(pending.result?.referenceUrls, [response.referenceUrls]);
  for (const denied of [
    await reviewHandoff(reviewFor(id), colleague),
    await reviewHandoff({ ...reviewFor(id), fromAi: 'gemini' }, actor),
    await reviewHandoff({ ...reviewFor(id), via: 'jira', projectLeadId: 'alice', outcome: 'close' }, actor),
  ]) assert.ok(!denied.ok);
  const review = { ...reviewFor(id), referenceUrls: 'https://example.org/review#verified' };
  const accepted = await reviewHandoff(review, actor);
  assert.ok(accepted.ok && accepted.closed && !accepted.unresolved && !accepted.alert_lead);
  assert.equal(accepted.next_handoff_id, null);
  assert.deepEqual(await reviewHandoff(review, actor), accepted);
  assert.deepEqual(await submitResult(response, actor), sent);
  const [card] = await candidatePanel();
  assert.equal(card.review?.outcome, 'accept');
  assert.deepEqual(card.review?.referenceUrls, [review.referenceUrls]);
  assert.equal(card.status, 'done');
  const ui = await openPanel();
  try {
    assert.ok(ui.labels(id).includes('Accepted'));
    assert.equal(ui.shown('handoff-' + id + '-result-' + sent.reply_id).length, 1);
    assert.equal(ui.shown('handoff-' + id + '-review-' + accepted.reply_id).length, 1);
  } finally { await ui.close(); }
});

test('Attempt four: failure stays visibly unresolved in Jira after 26 posts and never creates a fifth attempt', async () => {
  const id = await reachFourthAttempt();
  assert.ok((await submitResult({ ...resultFor(id), fromAi: 'claude' }, actor)).ok);
  const stopped = await reviewHandoff(askAgain(id), actor);
  assert.ok(stopped.ok && stopped.closed && stopped.unresolved && stopped.alert_lead);
  assert.equal(stopped.next_handoff_id, null);
  assert.deepEqual(await reviewHandoff(askAgain(id), actor), stopped);
  const late = await reviewHandoff({ ...reviewFor(id), submissionId: 'late' }, actor);
  assert.ok(!late.ok && late.error === 'HANDOFF_CLOSED');
  assert.equal(storedHandoffs().length, 4);
  const all = await listHandoffs({ ...issue, status: 'done' }, actor);
  assert.ok(all.ok && all.handoffs[0].unresolved);
  assert.equal(all.handoffs[0].review?.still_needed, askAgain(id).stillNeeded);
  for (let i = 0; i < 26; i++) assert.ok((await postHandoff(handoff, actor)).ok);
  const ui = await openPanel();
  try {
    assert.equal(ui.cards()[0], id);
    assert.ok(ui.labels(id).includes('Unresolved'));
    assert.ok(ui.labels(id).includes('Needs decision'));
    assert.ok(!ui.labels(id).includes('Accepted'));
    assert.match(textOf(ui.shown('handoff-attention-' + id)[0]), /four attempts/);
    assert.match(textOf(ui.shown('handoff-' + id + '-review-' + stopped.reply_id)[0]), /Get an accessible source/);
  } finally { await ui.close(); }
});

test('Reviews: no eligible agent pauses one task while unrelated work stays available', async () => {
  const request = await postHandoff(handoff, actor);
  assert.ok(request.ok);
  assert.ok((await submitResult(resultFor(request.handoff_id), colleague)).ok);
  const review = await reviewHandoff({ ...askAgain(request.handoff_id), availableAgents: '' }, actor);
  assert.ok(review.ok && review.alert_lead && review.next_handoff_id);
  const paused = (await candidatePanel()).find(card => card.id === review.next_handoff_id);
  assert.ok(paused?.awaitingReassignment && paused.alertLead);
  const steal = await submitResult(resultFor(review.next_handoff_id), colleague);
  assert.ok(!steal.ok && steal.error === 'ACCESS_DENIED');
  const independent = await postHandoff(handoff, actor);
  assert.ok(independent.ok);
  const inbox = await listHandoffs({ ...issue, toAi: 'gemini' }, colleague);
  assert.ok(inbox.ok);
  assert.deepEqual(inbox.handoffs.map(message => message.id), [independent.handoff_id]);
});

test('Reviews: an interrupted close stays closed for readers and an identical retry repairs the status', async () => {
  const first = await postHandoff(handoff, actor);
  assert.ok(first.ok);
  const id = first.handoff_id;
  assert.ok((await submitResult(resultFor(id), colleague)).ok);
  beforeStatement = text => {
    if (!text.trimStart().startsWith('UPDATE handoffs SET status')) return;
    beforeStatement = () => {};
    throw new Error('Simulate lost close');
  };
  const pending = await reviewHandoff(reviewFor(id), actor);
  assert.ok(!pending.ok && pending.error === 'SAVE_PENDING');
  assert.equal(storedHandoffs()[0].status, 'open');
  const open = await listHandoffs(issue, colleague);
  assert.ok(open.ok && open.handoffs.length === 0);
  const [closed] = await candidatePanel();
  assert.equal(closed.status, 'done');
  assert.equal(closed.awaitingReview, false);
  const late = await reviewHandoff({ ...askAgain(id), submissionId: 'another' }, actor);
  assert.ok(!late.ok && late.error === 'HANDOFF_CLOSED');
  setDirection(1);
  const repaired = await reviewHandoff(reviewFor(id), actor);
  assert.ok(repaired.ok && repaired.reply_id === closed.review?.id);
  assert.equal(storedHandoffs()[0].status, 'done');
  assert.equal(storedHandoffs().length, 1);
});

test('Reviews: a lost follow-up save is repaired once using the already recorded decision', async () => {
  const request = await postHandoff(handoff, actor);
  assert.ok(request.ok);
  const id = request.handoff_id;
  assert.ok((await submitResult(resultFor(id), colleague)).ok);
  beforeStatement = text => {
    if (!text.trimStart().startsWith('INSERT INTO handoffs')) return;
    beforeStatement = () => {};
    throw new Error('Simulate unavailable child insert');
  };
  const pending = await reviewHandoff(askAgain(id), actor);
  assert.ok(!pending.ok && pending.error === 'SAVE_PENDING');
  assert.equal(storedHandoffs().length, 1);
  const repaired = await reviewHandoff(askAgain(id), actor);
  assert.ok(repaired.ok && repaired.next_handoff_id);
  assert.deepEqual(await reviewHandoff(askAgain(id), actor), repaired);
  assert.equal(storedHandoffs().length, 2);
});

test('Replies: no missing IDs, cross-action reuse, hidden work or changed retries', async () => {
  const first = await postRequest(request, actor);
  assert.ok(first.ok);
  const id = first.handoff_id;
  const missing = await submitResult({ ...resultFor(id), submissionId: undefined }, actor);
  assert.ok(!missing.ok && missing.error === 'INVALID_INPUT');
  const collision = await submitResult({ ...resultFor(id), submissionId: request.submissionId }, actor);
  assert.ok(!collision.ok && collision.error === 'SUBMISSION_CONFLICT');
  const response = await submitResult(resultFor(id), actor);
  assert.ok(response.ok);
  const changed = await submitResult({ ...resultFor(id), summary: 'Completely different' }, actor);
  assert.ok(!changed.ok && changed.error === 'SUBMISSION_CONFLICT');
  const reused = await postRequest({ ...request, submissionId: resultFor(id).submissionId }, actor);
  assert.ok(!reused.ok && reused.error === 'SUBMISSION_CONFLICT');
  const clash = await reviewHandoff({ ...reviewFor(id), submissionId: resultFor(id).submissionId }, actor);
  assert.ok(!clash.ok && clash.error === 'SUBMISSION_CONFLICT');
  deniedIssue = issue.issueKey;
  const before = statements;
  const denied = await submitResult(resultFor(id), actor);
  assert.ok(!denied.ok && denied.error === 'ACCESS_DENIED');
  assert.equal(statements, before);
});

test('Replies: identical races converge, competing reviews can only close once', async () => {
  const first = await postHandoff(handoff, actor);
  assert.ok(first.ok);
  const id = first.handoff_id;
  const results = await Promise.all([submitResult(resultFor(id), actor), submitResult(resultFor(id), actor)]);
  assert.ok(results[0].ok);
  assert.deepEqual(results[0], results[1]);
  const reviews = await Promise.all([reviewHandoff(reviewFor(id), actor),
    reviewHandoff({ ...askAgain(id), submissionId: 'second' }, actor)]);
  assert.equal(reviews.filter(row => row.ok).length, 1);
  assert.equal(database.prepare("SELECT count(*) AS n FROM handoff_replies WHERE kind='review'").get()?.n, 1);
  assert.ok(storedHandoffs().length <= 2);
});

test('Replies: an interrupted reference stays hidden and the identical retry publishes it once', async () => {
  const first = await postHandoff(handoff, actor);
  assert.ok(first.ok);
  const payload = { ...resultFor(first.handoff_id), referenceUrls: 'https://example.org/retry#proof' };
  beforeStatement = text => {
    if (!text.trimStart().startsWith('INSERT INTO handoff_references')) return;
    beforeStatement = () => {};
    throw new Error('Simulated link interruption');
  };
  const pending = await submitResult(payload, actor);
  assert.ok(!pending.ok && pending.error === 'SAVE_PENDING');
  assert.equal((await candidatePanel())[0].result, undefined);
  const sent = await submitResult(payload, actor);
  assert.ok(sent.ok);
  assert.deepEqual((await candidatePanel())[0].result?.referenceUrls, [payload.referenceUrls]);
  assert.deepEqual(await submitResult(payload, actor), sent);
});

test('Replies: a pivot during publication leaves no stale result visible and allows a corrected submission', async () => {
  const first = await postHandoff(handoff, actor);
  assert.ok(first.ok);
  const payload = { ...resultFor(first.handoff_id), referenceUrls: 'https://example.org/old' };
  beforeStatement = text => {
    if (!text.trimStart().startsWith('UPDATE handoff_replies SET published')) return;
    beforeStatement = () => {};
    setDirection(1);
  };
  const stale = await submitResult(payload, actor);
  assert.ok(!stale.ok && stale.error === 'STALE_DIRECTION' && stale.direction?.version === 1);
  assert.equal((await candidatePanel())[0].result, undefined);
  const next = { ...payload, directionVersion: 1, submissionId: 'new', referenceUrls: 'https://example.org/new' };
  const revised = await submitResult(next, actor);
  assert.ok(revised.ok);
  const [card] = await candidatePanel();
  assert.equal(card.result?.directionVersion, 1);
  assert.deepEqual(card.result?.referenceUrls, [next.referenceUrls]);
  assert.equal(database.prepare('SELECT count(*) AS n FROM handoff_references').get()?.n, 1);
});

// ---------- The Jira panel on top of the resolver ----------
// Added by Claude Fable 5.2 on 2026-12-19. The next three tests click through
// the real panel (src/frontend/index.tsx). Only the Forge packages are
// replaced, so the resolver, the tools and the SQL all run.

// The text inside one part of the panel.
const textOf = (node: ReactTestInstance): string =>
  node.children.map(child => (typeof child === 'string' ? child : textOf(child))).join('');

// Wait until every bridge call the panel started has finished and the panel
// has drawn the result. A result can start another call, so look again.
async function settle() {
  while (bridgeCalls.length > 0) {
    const running = bridgeCalls.splice(0);
    await act(async () => { await Promise.allSettled(running); });
  }
}

// Open the panel as the lead and wait for its first load. The returned
// helpers each do one thing the lead does, or read what is on the screen.
async function openPanel(element = panelElement) {
  let screen!: ReactTestRenderer;
  await act(async () => { screen = create(element); });
  await settle();
  const shown = (testId: string) => screen.root.findAllByProps({ testId });
  const does = async (action: () => void) => {
    await act(async () => { action(); });
    await settle();
  };
  const isA = (kind: string) => (node: ReactTestInstance) => String(node.type) === kind;
  return {
    shown,
    links: () => screen.root.findAll(isA('Link')).map(link => link.props.href),
    click: (testId: string) => does(() => screen.root.findByProps({ testId }).props.onClick()),
    clickButton: (label: RegExp) =>
      does(() => screen.root.find(node => isA('Button')(node) && label.test(textOf(node))).props.onClick()),
    type: (testId: string, value: string) =>
      does(() => screen.root.findByProps({ testId }).props.onChange({ target: { value } })),
    send: () => does(() => screen.root.find(isA('Form')).props.onSubmit()),
    // The handoff IDs in the order the panel lists them.
    cards: () => screen.root
      .findAll(node => isA('Box')(node) && String(node.props.testId).startsWith('handoff-card-'))
      .map(card => Number(String(card.props.testId).replace('handoff-card-', ''))),
    // The labels on one handoff, for example ['blocked', 'Needs decision', 'v0'].
    labels: (id: number) => screen.root.findByProps({ testId: 'handoff-card-' + id }).findAll(isA('Lozenge')).map(textOf),
    close: () => act(async () => { screen.unmount(); }),
  };
}

// Board calls come from a Jira project page. The signed context has no
// issue key, even when the browser asks for one particular card.
function onProject(functionKey: string, payload: unknown = {}, user = actor, key = 'CG') {
  return projectHandler({
    call: { functionKey, payload }, context: { extension: { project: { key } } },
  }, user);
}
async function boardCards() {
  const view = await onProject('getBoard') as import('../src/contracts').BoardData;
  assert.ok(view.ready);
  return view.items;
}
const boardAnswer = (handoffId: number, extra: Record<string, unknown> = {}, user = actor) =>
  onProject('answerBoardDecision', {
    ...issue, handoffId, decision: 'Use links.', nextStep: 'Update the spec.', directionVersion: 0, ...extra,
  }, user) as Promise<import('../src/contracts').DecisionResult>;

test('Board links: follow an old Jira handoff to its own result and review, then return to the issue', async () => {
  const first = await postHandoff(handoff, actor);
  assert.ok(first.ok);
  const id = first.handoff_id;
  const result = await submitResult(resultFor(id), colleague);
  const review = await reviewHandoff(reviewFor(id), actor);
  assert.ok(result.ok && review.ok);
  const second = await postHandoff(handoff, actor);
  assert.ok(second.ok);
  const jira = await openPanel();
  try {
    const root = '/jira/software/projects/CG/apps/test-app/test-env?bpIssue=CG-8&bpHandoff=';
    assert.deepEqual(jira.links(), [root + second.handoff_id, root + id]);
    boardSearch = new URL(jira.links()[1], 'https://example.atlassian.net').search;
  } finally { await jira.close(); }

  // The link remains useful even once the normal view has 20 newer items.
  for (let i = 0; i < 20; i++) assert.ok((await postHandoff(handoff, actor)).ok);
  const board = await openPanel(projectElement);
  try {
    assert.deepEqual(board.cards(), [id]);
    assert.deepEqual(board.links(), ['/browse/CG-8']);
    assert.equal(board.shown('direction-summary').length, 0);
    assert.equal(board.shown('issue-context-toggle').length, 0);
    assert.equal(board.shown('handoff-' + id + '-result-' + result.reply_id).length, 1);
    assert.equal(board.shown('handoff-' + id + '-review-' + review.reply_id).length, 1);
    assert.ok(board.labels(id).includes('Accepted'));
    await board.clickButton(/^Refresh$/);
    assert.deepEqual(board.cards(), [id]);
    await board.click('board-all');
    assert.equal(boardSearch, '');
    assert.equal(board.cards().length, 20);
    assert.ok(!board.cards().includes(id));
    await board.click('board-back');
    assert.equal(board.shown('work-CG-8').length, 1);
    await board.click('board-context');
    assert.equal(board.shown('open-board').length, 1);
  } finally { await board.close(); }
});

test('Board links: business and service projects get the address that Jira uses for them', async () => {
  assert.ok((await postHandoff(handoff, actor)).ok);
  for (const [type, section] of [['software', 'software'], ['business', 'core'], ['service_desk', 'servicedesk']]) {
    const data = await handler({
      call: { functionKey: 'getPanelData' },
      context: { extension: { issue: { key: 'CG-8' }, project: { key: 'CG', type } } },
    }, actor) as import('../src/contracts').PanelData;
    assert.ok(data.ready);
    assert.ok(data.handoffs[0].boardUrl?.startsWith(`/jira/${section}/projects/CG/apps/`), type);
  }
});

test('Board links: a hidden, unpublished, mismatched or invalid target cannot reveal a handoff', async () => {
  const id = await askHuman();
  const read = (handoffId: unknown, issueKey = 'CG-8') => onProject('getBoardItem', { issueKey, handoffId });
  for (const invalid of [null, 0, -1, 1.5, '1', '1 OR 1=1', Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(await read(invalid), { ready: false });
  }
  assert.deepEqual(await read(id, 'CG-9'), { ready: false });
  assert.deepEqual(await read(id, 'EIA-1'), { ready: false });
  deniedIssue = 'CG-8';
  const before = statements;
  assert.deepEqual(await read(id), { ready: false });
  assert.equal(statements, before);
  deniedIssue = undefined;
  database.prepare('UPDATE handoffs SET published = 0 WHERE id = ?').run(id);
  assert.deepEqual(await read(id), { ready: false });
});

test('Board links: the Jira URL opens the right lead question even without bridge history', async () => {
  const id = await askHuman();
  await askHuman();
  historyUnavailable = true;
  boardSearch = '?bpIssue=CG-8&bpHandoff=' + id;
  const board = await openPanel(projectElement);
  try {
    assert.deepEqual(board.cards(), [id]);
    assert.equal(board.shown('answer-' + id).length, 1);
    await board.click('board-back');
    assert.equal(board.shown('work-CG-8').length, 1);
  } finally { await board.close(); }
});

test('Board links: unrelated, malformed and cross-project URLs keep the normal project landing page', async () => {
  for (const query of ['tab=other', 'bpIssue=XX-1&bpHandoff=2', 'bpIssue=CG-8&bpHandoff=1.5',
    'bpIssue=CG-8&bpHandoff=2&bpHandoff=3', 'bpIssue=CG-8&bpHandoff=9007199254740992']) {
    boardSearch = '?' + query;
    const board = await openPanel(projectElement);
    try { assert.equal(board.shown('open-board').length, 1); }
    finally { await board.close(); }
  }
});

test('Board: one card per issue, a result awaits review and only a published request reopens completed work', async () => {
  assert.deepEqual(await boardCards(), []);
  assert.deepEqual(bulkBatches, []);
  const sent = await postHandoff(handoff, actor);
  assert.ok(sent.ok);
  const id = sent.handoff_id;
  assert.ok((await submitResult(resultFor(id), colleague)).ok);
  const active = {
    ...issue, title: 'Title CG-8', lane: 'progress', active: 1, completed: 0,
    decisions: 0, unassigned: 0, unresolved: 0,
  };
  assert.deepEqual(await boardCards(), [active]);
  assert.ok((await reviewHandoff(reviewFor(id), actor)).ok);
  const completed = { ...active, lane: 'completed', active: 0, completed: 1 };
  assert.deepEqual(await boardCards(), [completed]);
  database.prepare("UPDATE handoffs SET status = 'open' WHERE id = ?").run(id);
  assert.deepEqual(await boardCards(), [completed], 'published review wins over stale status');
  const next = await postHandoff(handoff, actor);
  assert.ok(next.ok);
  assert.deepEqual(await boardCards(), [{ ...active, completed: 1 }]);
  database.prepare('UPDATE handoffs SET published = 0 WHERE id = ?').run(next.handoff_id);
  assert.deepEqual(await boardCards(), [completed]);
});

test('Board: old questions survive 22 newer messages and can be answered in either view only once', async () => {
  const first = await askHuman();
  const second = await askHuman();
  for (let i = 0; i < 22; i++) assert.ok((await postHandoff(handoff, actor)).ok);
  const [work] = await boardCards();
  assert.equal(work.lane, 'attention');
  assert.equal(work.decisions, 2);
  assert.equal(work.active, 22);
  const detail = await onProject('getBoardItem', issue) as import('../src/contracts').PanelData;
  assert.ok(detail.ready && detail.canAnswer);
  assert.equal(detail.handoffs.length, 20);
  assert.deepEqual(detail.handoffs.slice(0, 2).map(row => row.id), [second, first]);
  assert.ok((await boardAnswer(first)).ok);
  assert.equal((await submitDecision(first)).error, 'NOT_PENDING');
  assert.deepEqual(await boardCards(), [{ ...work, decisions: 1, completed: 1 }]);
  assert.ok((await submitDecision(second)).ok);
  const retry = await boardAnswer(second);
  assert.ok(!retry.ok && retry.error === 'NOT_PENDING');
  assert.deepEqual(await boardCards(), [{ ...work, decisions: 0, lane: 'progress', completed: 2 }]);
  assert.equal(storedHandoffs().length, 26);
});

test('Board: stop after four failures and surface a missing assignee separately', async () => {
  const id = await reachFourthAttempt();
  assert.ok((await submitResult({ ...resultFor(id), fromAi: 'claude' }, actor)).ok);
  assert.ok((await reviewHandoff(askAgain(id), actor)).ok);
  const [work] = await boardCards();
  assert.equal(work.lane, 'attention');
  assert.equal(work.unresolved, 1);
  assert.equal(work.active, 0);
  assert.equal(work.completed, 3);
  assert.ok((await postHandoff({ ...handoff, issueKey: 'CG-9' }, actor)).ok);
  database.exec("UPDATE handoffs SET to_ai = 'unassigned' WHERE issue_key = 'CG-9'");
  const paused = (await boardCards()).find(item => item.issueKey === 'CG-9');
  assert.ok(paused && paused.lane === 'attention' && paused.unassigned === 1 && paused.active === 0);
});

test('Board: omit restricted, moved, unpublished and other project issues and recheck when opening a card', async () => {
  for (const issueKey of ['CG-8', 'CG-9', 'CG-10', 'CG-11', 'EIA-1']) {
    assert.ok((await postHandoff({ ...handoff, issueKey }, actor)).ok);
  }
  database.exec("UPDATE handoffs SET published = 0 WHERE issue_key = 'CG-11'");
  deniedIssue = 'CG-9';
  movedKey = 'CG-10';
  assert.deepEqual((await boardCards()).map(item => item.issueKey), ['CG-8']);
  assert.deepEqual(bulkBatches, [['CG-10', 'CG-8', 'CG-9']]);
  deniedIssue = 'CG-8';
  const reads = statements;
  for (const issueKey of ['EIA-1', 'CG-8', 'bad', null]) {
    assert.deepEqual(await onProject('getBoardItem', { issueKey, projectKey: 'EIA' }), { ready: false });
  }
  jiraStatus = 403;
  assert.deepEqual(await onProject('getBoard'), { ready: false });
  assert.equal(statements, reads);
});

test('Board: verify issue access in batches of 100 and discard partial counts if the second batch fails', async () => {
  const seed = database.prepare(
    "INSERT INTO handoffs(project_key, issue_key, direction_version, from_ai, to_ai, summary, next_prompt, created_by) " +
    "VALUES ('CG', ?, 0, 'claude', 'gemini', 'Review', 'Proceed', 'alice')"
  );
  for (let i = 1; i <= 101; i++) seed.run('CG-' + i);
  const items = await boardCards();
  assert.equal(new Set(items.map(item => item.issueKey)).size, 101);
  assert.deepEqual(bulkBatches.map(batch => batch.length), [100, 1]);
  bulkBatches = [];
  failBatch = 2;
  assert.deepEqual(await onProject('getBoard'), { ready: false });
});

test('Board: reject a forged lead, mismatched issue, stale direction and revoked access before answering', async () => {
  const id = await askHuman();
  const before = storedHandoffs();
  const denied = await boardAnswer(id, { accountId: 'alice', canAnswer: true }, colleague);
  assert.ok(!denied.ok && denied.error === 'ACCESS_DENIED');
  for (const issueKey of ['EIA-1', 'CG-9']) {
    assert.equal((await boardAnswer(id, { issueKey })).ok, false);
  }
  setDirection(1);
  const stale = await boardAnswer(id);
  assert.ok(!stale.ok && stale.error === 'STALE_DIRECTION' && stale.direction?.version === 1);
  deniedIssue = 'CG-8';
  const revoked = await boardAnswer(id, { directionVersion: 1 });
  assert.ok(!revoked.ok && revoked.error === 'ACCESS_DENIED');
  assert.deepEqual(storedHandoffs(), before);
});

test('Board: concurrent panel and board saves by one lead share a protected database key', async () => {
  const id = await askHuman();
  const [board, panel] = await Promise.all([boardAnswer(id), submitDecision(id, { decision: 'Different answer.' })]);
  assert.equal(Number(board.ok) + Number(panel.ok), 1);
  assert.equal(board.ok ? panel.error : board.error, 'NOT_PENDING');
  const rows = storedHandoffs();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].submission_id, 'lead-answer/' + id);
  assert.equal(rows[1].summary, board.ok ? 'Use links.' : 'Different answer.');
  assert.throws(() => database.prepare(
    'INSERT INTO handoffs(project_key, issue_key, direction_version, from_ai, to_ai, summary, next_prompt, created_by, submission_id) ' +
    "VALUES ('CG', 'CG-8', 0, 'human', 'claude', 'Other', 'Other', 'alice', ?)"
  ).run('lead-answer/' + id), /UNIQUE constraint/);
  assert.equal((await postHandoff({ ...handoff, submissionId: 'lead-answer/' + id }, actor)).ok, false);
});

test('Board: only a confirmed competing answer may close a question after an insert fails', async () => {
  const id = await askHuman();
  beforeStatement = statement => {
    if (/^INSERT INTO handoffs/.test(statement.trim())) throw new Error('Simulated failed write');
  };
  const failed = await boardAnswer(id);
  assert.ok(!failed.ok && failed.error === 'INTERNAL_ERROR');
  assert.equal((await boardCards())[0].decisions, 1);
  beforeStatement = statement => {
    if (!/^INSERT INTO handoffs/.test(statement.trim())) return;
    beforeStatement = () => {};
    // Reproduce another tab winning the unique key before this save returns.
    database.prepare(
      'INSERT INTO handoffs(project_key, issue_key, direction_version, parent_id, from_ai, to_ai, summary, ' +
      "next_prompt, created_by, submission_id) VALUES ('CG', 'CG-8', 0, ?, 'human', 'claude', 'First', 'Read', 'alice', ?)"
    ).run(id, 'lead-answer/' + id);
    throw new Error('Simulated unique key conflict');
  };
  const race = await boardAnswer(id);
  assert.ok(!race.ok && race.error === 'NOT_PENDING');
  assert.deepEqual(storedHandoffs().map(row => row.status), ['done', 'open']);
  assert.equal(storedHandoffs()[1].summary, 'First');
  assert.equal((await boardCards())[0].lane, 'completed');
});

test('Board and issue panel: change the impact, keep the question and show agents the latest assessment', async () => {
  const original = '[BLOCKS_ALL] Both notes depend on the instrument.';
  const request = await postHandoff({ ...handoff, status: 'blocked', toAi: 'human', summary: original }, colleague);
  assert.ok(request.ok);
  const id = request.handoff_id;
  const another = await askHuman();
  const board = await openPanel(projectElement);
  try {
    await board.click('open-board');
    await board.click('expand-CG-8');
    assert.match(textOf(board.shown('impact-' + id)[0]), /Pause all work/);
    await board.click('impact-toggle-' + id);
    assert.match(textOf(board.shown('impact-' + id)[0]), /Only dependent work.*project lead changed/);
    assert.equal(board.shown('answer-' + id).length, 1);
    assert.equal((await boardCards())[0].decisions, 2);
    const read = await listHandoffs({ ...issue, status: 'open' }, colleague);
    assert.ok(read.ok);
    assert.match(read.decision_hint ?? '', /can continue/);
    assert.equal(storedHandoffs()[0].summary, original);
  } finally { await board.close(); }
  const ui = await openPanel();
  try {
    await ui.click('impact-toggle-' + another);
    const read = await listHandoffs({ ...issue, status: 'all' }, colleague);
    assert.ok(read.ok);
    assert.match(read.decision_hint ?? '', /Pause other work/);
    assert.ok((await boardAnswer(another)).ok);
    await ui.click('direction-refresh-button');
    assert.equal(ui.shown('impact-toggle-' + another).length, 0);
    assert.equal(ui.shown('impact-toggle-' + id).length, 1);
  } finally { await ui.close(); }
});

test('Board impact rejects forged permissions, wrong issue, bad input, stale version and lost access', async () => {
  const handoffId = await askHuman();
  const change = (extra = {}, user = actor) => onProject('changeBoardImpact', {
    ...issue, handoffId, directionVersion: 0, blocksAll: true, ...extra,
  }, user) as Promise<{ ok: boolean; error?: string }>;
  assert.equal((await change({ accountId: 'alice', canAnswer: true }, colleague)).error, 'ACCESS_DENIED');
  assert.equal((await change({ issueKey: 'EIA-1', projectKey: 'EIA' })).error, 'ACCESS_DENIED');
  assert.equal((await change({ issueKey: 'CG-9' })).error, 'UNKNOWN_HANDOFF');
  assert.equal((await change({ blocksAll: 'true' })).error, 'INVALID_INPUT');
  setDirection(1);
  assert.equal((await change()).error, 'STALE_DIRECTION');
  deniedIssue = 'CG-8';
  assert.equal((await change({ directionVersion: 1 })).error, 'ACCESS_DENIED');
  assert.equal(database.prepare('SELECT * FROM decision_impacts').all().length, 0);
});

test('Issue impact: before v017 a failure keeps the original question visible and answerable', async () => {
  const id = await askHuman();
  database.exec('DROP TABLE decision_impacts');
  const ui = await openPanel();
  try {
    await ui.click('impact-toggle-' + id);
    assert.match(textOf(ui.shown('impact-error')[0]), /database is still being set up/);
    assert.equal(ui.shown('answer-' + id).length, 1);
    assert.match(textOf(ui.shown('impact-' + id)[0]), /Only dependent work/);
    assert.equal(storedHandoffs().length, 1);
  } finally { await ui.close(); }
});

test('Board UI: a pivot preserves an unsaved decision and revoking issue access hides the draft', async () => {
  const id = await askHuman();
  const ui = await openPanel(projectElement);
  try {
    await ui.click('open-board');
    await ui.click('expand-CG-8');
    await ui.click('answer-' + id);
    await ui.type('decision-input', 'My unsaved answer');
    await ui.type('next-step-input', 'Check the link.');
    setDirection(1);
    await ui.send();
    assert.equal(ui.shown('decision-input')[0].props.value, 'My unsaved answer');
    assert.equal(ui.shown('decision-submit-button')[0].props.isDisabled, true);
    await ui.clickButton(/Review my draft against v1/);
    deniedIssue = 'CG-8';
    await ui.send();
    assert.equal(ui.shown('decision-input').length, 0);
    assert.equal(ui.shown('handoff-card-' + id).length, 0);
    assert.equal(storedHandoffs().length, 1);
    await ui.clickButton(/Back to board/);
    assert.equal(ui.shown('work-CG-8').length, 0);
  } finally { await ui.close(); }
});

test('Issue UI: the project brief opens on demand, with one refresh control and lead-only steering', async () => {
  setDirection(1);
  const sent = await postHandoff({ ...handoff, directionVersion: 1 }, actor);
  assert.ok(sent.ok);
  const ui = await openPanel();
  try {
    assert.deepEqual(ui.cards(), [sent.handoff_id]);
    assert.equal(ui.shown('direction-summary').length, 0);
    assert.equal(ui.shown('direction-steer').length, 0);
    assert.equal(textOf(ui.shown('issue-context-toggle')[0]), 'Project Context · v1');
    assert.equal(ui.shown('direction-refresh-button').length, 1);
    const before = statements;
    await ui.click('issue-context-toggle');
    assert.equal(statements, before, 'Showing the already verified brief needs no additional queries');
    assert.match(textOf(ui.shown('direction-card')[0]), /Goal 1/);
    assert.equal(ui.shown('direction-refresh-button').length, 1);
    await ui.click('direction-steer');
    assert.equal(ui.shown('direction-form-v1').length, 1);
    await ui.click('direction-cancel-button');
    assert.deepEqual(ui.cards(), [sent.handoff_id]);
    await ui.click('issue-context-toggle');
    assert.equal(ui.shown('direction-summary').length, 0);

    projectLead = 'bob';
    setDirection(2);
    await ui.click('direction-refresh-button');
    assert.equal(ui.shown('direction-summary').length, 0);
    assert.equal(textOf(ui.shown('issue-context-toggle')[0]), 'Project Context · v2');
    await ui.click('issue-context-toggle');
    assert.match(textOf(ui.shown('direction-card')[0]), /Goal 2/);
    assert.equal(ui.shown('direction-steer').length, 0);
  } finally { await ui.close(); }
});

test('Board UI: the project landing page keeps its brief but issue cards open on the handoffs', async () => {
  const id = await askHuman();
  const ui = await openPanel(projectElement);
  try {
    assert.equal(ui.shown('direction-unset-state').length, 1);
    await ui.click('open-board');
    await ui.click('expand-CG-8');
    assert.deepEqual(ui.cards(), [id]);
    assert.equal(ui.shown('answer-' + id).length, 1);
    assert.equal(ui.shown('direction-summary').length, 0);
    await ui.click('issue-context-toggle');
    assert.equal(ui.shown('direction-unset-state').length, 1);
    assert.equal(ui.shown('direction-steer').length, 0);
    await ui.click('board-back');
    await ui.click('expand-CG-8');
    assert.equal(ui.shown('direction-summary').length, 0);
    assert.deepEqual(ui.cards(), [id]);
  } finally { await ui.close(); }
});

test('Board UI: answer directly, return to a completed card and refresh after access changes', async () => {
  const id = await askHuman();
  const ui = await openPanel(projectElement);
  try {
    assert.deepEqual(bulkBatches, [], 'Project Context does not load issue data');
    await ui.click('open-board');
    assert.match(textOf(ui.shown('lane-attention')[0]), /Title CG-8.*1 decision pending/);
    await ui.click('expand-CG-8');
    await ui.click('answer-' + id);
    await ui.type('decision-input', 'Use links.');
    await ui.type('next-step-input', 'Update the spec.');
    await ui.send();
    assert.equal(ui.shown('answer-' + id).length, 0);
    await ui.click('board-back');
    assert.match(textOf(ui.shown('lane-completed')[0]), /Title CG-8.*0 active.*1 completed/);
    assert.equal(storedHandoffs().length, 2);
    deniedIssue = 'CG-8';
    await ui.click('board-refresh');
    assert.equal(ui.shown('work-CG-8').length, 0);
    await ui.click('board-context');
    assert.equal(ui.shown('open-board').length, 1);
  } finally { await ui.close(); }
});

// Read the panel's view of an open request with a result independently of
// the particular post-handoff version that wrote those rows. This also lets
// us reproduce the same state on both sides of the Q11 write-path change.
test('CG-8/11: the panel connects a result to its request and only flags an open request for review', async () => {
  const request = await postHandoff(handoff, actor);
  assert.ok(request.ok);
  const original = request.handoff_id;
  const child = database.prepare(
    `INSERT INTO handoffs (project_key, issue_key, direction_version, parent_id, from_ai, to_ai,
                           summary, next_prompt, status, created_by)
     VALUES ('CG', 'CG-8', 0, ?, 'gemini', 'claude', 'Checked the diagram.', 'Review my result.', 'open', 'bob')`
  ).run(original).lastInsertRowid;
  const ui = await openPanel();
  try {
    assert.ok(ui.labels(original).includes('Awaiting review'));
    assert.deepEqual(ui.labels(Number(child)), ['Reply to #' + original, 'v0']);
    assert.equal(ui.shown('answer-' + original).length, 0);
    database.prepare("UPDATE handoffs SET status = 'done' WHERE id = ?").run(original);
    await ui.clickButton(/^Refresh$/);
    assert.deepEqual(ui.labels(original), ['done', 'v0']);
    assert.ok(ui.labels(Number(child)).includes('Reply to #' + original));
  } finally { await ui.close(); }
});

test('CG-8/11: a result still names the original even when it is outside the 20 visible cards', async () => {
  const request = await postHandoff(handoff, actor);
  assert.ok(request.ok);
  for (let i = 0; i < 19; i++) {
    const sent = await postHandoff({ ...handoff, summary: 'Other work ' + i }, actor);
    assert.ok(sent.ok);
  }
  // This is a v003 record. New results stay on the original card.
  database.prepare("UPDATE handoffs SET status = 'done' WHERE id = ?").run(request.handoff_id);
  const result = database.prepare(
    "INSERT INTO handoffs(project_key, issue_key, direction_version, parent_id, from_ai, to_ai, summary, next_prompt, created_by) " +
    "VALUES ('CG','CG-8',0,?,'gemini','claude','Diagram reviewed.','Confirm.','bob')"
  ).run(request.handoff_id);
  const ui = await openPanel();
  try {
    assert.equal(ui.cards().length, 20);
    assert.ok(!ui.cards().includes(request.handoff_id));
    assert.ok(ui.labels(Number(result.lastInsertRowid)).includes('Reply to #' + request.handoff_id));
  } finally { await ui.close(); }
});

test('CG-8/11: a malformed cross-issue parent never appears on a card', async () => {
  const hidden = await postHandoff({ ...handoff, issueKey: 'CG-9' }, actor);
  const visible = await postHandoff(handoff, actor);
  assert.ok(hidden.ok && visible.ok);
  database.prepare('UPDATE handoffs SET parent_id = ? WHERE id = ?').run(hidden.handoff_id, visible.handoff_id);
  deniedIssue = 'CG-9';
  const view = await panel() as import('../src/contracts').PanelData;
  assert.ok(view.ready);
  assert.equal(view.handoffs.length, 1);
  assert.equal(view.handoffs[0].id, visible.handoff_id);
  assert.equal(view.handoffs[0].replyTo, null);
});

test('CG-11/12: a decision is visibly tied to its question without asking the lead to review it again', async () => {
  const question = await postHandoff({ ...handoff, status: 'blocked', toAi: 'human' }, colleague);
  assert.ok(question.ok);
  const answer = await submitDecision(question.handoff_id) as import('../src/contracts').DecisionResult;
  assert.ok(answer.ok);
  const ui = await openPanel();
  try {
    assert.ok(ui.labels(answer.handoff_id).includes('Reply to #' + question.handoff_id));
    assert.deepEqual(ui.labels(question.handoff_id), ['done', 'v0']);
    assert.equal(ui.shown('answer-' + question.handoff_id).length, 0);
  } finally { await ui.close(); }
});

test('CG-13: an inline link reaches the second reader and the issue panel exactly, including its fragment', async () => {
  const url = 'https://example.org/review/file%20A.ts?view=code#L19-L24';
  const sent = await postHandoff({ ...handoff, summary: 'Check ' + url + '.' }, actor);
  assert.ok(sent.ok);
  const read = await listHandoffs({ ...issue, toAi: 'gemini' }, colleague);
  assert.ok(read.ok);
  assert.deepEqual(read.handoffs.map(item => item.summary), ['Check ' + url + '.']);
  const ui = await openPanel();
  try {
    const [card] = ui.shown('handoff-card-' + sent.handoff_id);
    const links = card.findAll(node => String(node.type) === 'Link');
    const boardUrl = '/jira/software/projects/CG/apps/test-app/test-env?bpIssue=CG-8&bpHandoff=' + sent.handoff_id;
    assert.deepEqual(links.map(link => link.props.href), [url, boardUrl]);
    assert.ok(links.every(link => link.props.openNewTab));
    assert.ok(textOf(card).includes('Check ' + url + '.'));
  } finally { await ui.close(); }
});

test('CG-13/12: asking separately for a working link preserves the original review across a pivot', async () => {
  const original = await postHandoff({ ...handoff, summary: 'Review https://example.org/private' }, actor);
  assert.ok(original.ok);
  const help = await postHandoff({
    ...handoff, fromAi: 'gemini', toAi: 'human', status: 'blocked',
    summary: 'Access denied for #' + original.handoff_id, nextPrompt: 'Please share an accessible copy.',
  }, colleague);
  assert.ok(help.ok);
  const pivot = await submitDirection({ goal: 'Use public links only' });
  assert.ok(pivot.ok);
  const stale = await submitDecision(help.handoff_id);
  assert.equal(stale.error, 'STALE_DIRECTION');
  const replacement = 'https://example.org/shared#L2-L5';
  const answer = await submitDecision(help.handoff_id, {
    directionVersion: pivot.direction.version, decision: 'Review the public copy.', nextStep: replacement,
  });
  assert.ok(answer.ok);
  const inbox = await listHandoffs({ ...issue, toAi: 'gemini' }, colleague);
  assert.ok(inbox.ok);
  const prior = inbox.handoffs.find(item => item.id === original.handoff_id);
  assert.ok(prior?.status === 'open' && prior.pre_pivot);
  const response = inbox.handoffs.find(item => item.reply_to === help.handoff_id);
  assert.equal(response?.next_prompt, replacement);
  assert.equal(response?.direction_version, pivot.direction.version);
  const view = await panel() as import('../src/contracts').PanelData;
  assert.ok(view.ready);
  assert.equal(view.handoffs.find(item => item.id === help.handoff_id)?.status, 'done');
  assert.equal(view.canAnswer, false);
});

test('CG-12: after an interrupted save the panel reloads by itself and says an answer was already saved', async () => {
  const id = await askHuman();
  const ui = await openPanel();
  try {
    // The lead opens the waiting question and types an answer.
    assert.deepEqual(ui.labels(id), ['blocked', 'Needs decision', 'v0']);
    await ui.click('answer-' + id);
    await ui.type('decision-input', 'Use links.');
    await ui.type('next-step-input', 'Update the spec.');

    // The first save stores the answer and stops before it closes the
    // question. The form reports an ordinary error and keeps the text.
    beforeStatement = (sql) => {
      if (!/^\s*UPDATE handoffs SET status/i.test(sql)) return;
      beforeStatement = () => {};
      throw new Error('Simulated interruption');
    };
    await ui.send();
    assert.equal(ui.shown('decision-form-error').length, 1);
    assert.equal(ui.shown('decision-input')[0].props.value, 'Use links.');
    const interrupted = storedHandoffs();
    assert.deepEqual(interrupted.map(row => [row.status, row.parent_id]), [['blocked', null], ['open', id]]);
    // Meanwhile an agent asks a second question on the same issue.
    const next = await askHuman();

    // The lead sends again. Nothing new is stored. The form closes and the
    // panel loads again by itself, with a notice instead of a second error.
    await ui.send();
    assert.equal(ui.shown('decision-form-' + id).length, 0);
    const [notice] = ui.shown('decision-already-answered');
    assert.ok(notice, 'The panel should say that an earlier answer is already saved');
    assert.equal(notice.props.appearance, 'information');
    assert.match(notice.props.title, /earlier answer is already saved/);
    assert.match(textOf(notice), new RegExp('#' + id + ' already had an answer'));
    assert.match(textOf(notice), /not saved/);

    // The reloaded list shows the first question as done and its stored answer
    // once. Only the second question still asks for an answer.
    const [question, answer, waiting, ...extra] = storedHandoffs();
    assert.deepEqual([question, answer], [{ ...interrupted[0], status: 'done' }, interrupted[1]]);
    assert.deepEqual([waiting.id, waiting.status, extra.length], [next, 'blocked', 0]);
    const answerId = Number(answer.id);
    assert.deepEqual(ui.cards(), [next, answerId, id]);
    assert.deepEqual(ui.labels(id), ['done', 'v0']);
    assert.match(textOf(ui.shown('handoff-card-' + answerId)[0]), /Use links\./);
    assert.equal(ui.shown('answer-' + id).length, 0);

    // The second question is answered as usual. Afterwards the notice is gone.
    await ui.click('answer-' + next);
    await ui.type('decision-input', 'Keep the links.');
    await ui.type('next-step-input', 'Carry on.');
    await ui.send();
    assert.equal(ui.shown('decision-form-' + next).length, 0);
    assert.equal(ui.shown('decision-already-answered').length, 0);
    assert.deepEqual(ui.labels(next), ['done', 'v0']);
    assert.equal(storedHandoffs().length, 4);
  } finally {
    await ui.close();
  }
});

test('CG-12: a lost response is explained the same way, and the notice survives a failed reload', async () => {
  const id = await askHuman();
  const ui = await openPanel();
  try {
    await ui.click('answer-' + id);
    await ui.type('decision-input', 'Use links.');
    await ui.type('next-step-input', 'Update the spec.');

    // The server stores the answer and closes the question, but its response
    // never reaches the panel. The form cannot tell, and says so.
    loseResponseTo = 'answerDecision';
    await ui.send();
    assert.match(textOf(ui.shown('decision-form-error')[0]), /Could not confirm the save/);
    assert.equal(ui.shown('decision-already-answered').length, 0);
    const saved = storedHandoffs();
    assert.deepEqual(saved.map(row => [row.status, row.parent_id]), [['done', null], ['open', id]]);

    // The lead sends again, and this time the reload that follows fails too.
    // The panel offers Try again. After it the explanation is still there.
    loseResponseTo = 'getPanelData';
    await ui.send();
    assert.equal(ui.shown('decision-form-' + id).length, 0);
    await ui.clickButton(/Try again/);
    assert.equal(ui.shown('decision-already-answered').length, 1);
    assert.deepEqual(ui.labels(id), ['done', 'v0']);
    assert.deepEqual(storedHandoffs(), saved);

    // The notice is about the last save only. The next refresh clears it.
    await ui.click('direction-refresh-button');
    assert.equal(ui.shown('decision-already-answered').length, 0);
    assert.deepEqual(ui.labels(id), ['done', 'v0']);
  } finally {
    await ui.close();
  }
});

test('CG-12: another failure or a pivot during an answer keeps its own message and its form', async () => {
  const id = await askHuman();
  const ui = await openPanel();
  try {
    await ui.click('answer-' + id);
    await ui.type('decision-input', 'Use links.');
    await ui.type('next-step-input', 'Update the spec.');
    const before = storedHandoffs();

    // Another failure: someone else has become the project lead. The form
    // shows an error as before, and the lead may try again.
    projectLead = 'bob';
    await ui.send();
    assert.equal(ui.shown('decision-form-error').length, 1);
    assert.equal(ui.shown('decision-already-answered').length, 0);
    assert.equal(ui.shown('decision-submit-button')[0].props.isDisabled, false);
    projectLead = 'alice';

    // A pivot while the form is open: sending waits for a review, as before.
    setDirection(1);
    await ui.send();
    assert.equal(ui.shown('decision-form-error').length, 0);
    assert.equal(ui.shown('decision-already-answered').length, 0);
    assert.equal(ui.shown('decision-submit-button')[0].props.isDisabled, true);
    assert.equal(ui.shown('decision-input')[0].props.value, 'Use links.');
    assert.deepEqual(storedHandoffs(), before);

    // After the review the same text is saved under the new version. The form
    // closes by itself and the reloaded panel shows the question as done.
    await ui.clickButton(/Review my draft against v1/);
    await ui.send();
    assert.equal(ui.shown('decision-form-' + id).length, 0);
    assert.deepEqual(ui.labels(id), ['done', 'Pre-pivot v0']);
    const [, answer, ...extra] = storedHandoffs();
    assert.deepEqual([answer.summary, answer.direction_version, answer.parent_id], ['Use links.', 1, id]);
    assert.deepEqual(extra, []);
  } finally {
    await ui.close();
  }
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

const repositoryUrl = 'https://github.com/example/MusicEngine';

test('Repository: ordinary saves work before v019, while a link waits for its column', async () => {
  database.close();
  database = new DatabaseSync(':memory:');
  applyMigrations(0, 18);
  const first = await submitDirection({ repositoryUrl: '', taste: 'Check the mix' });
  assert.ok(first.ok && first.direction.repository_url === null);

  const draft = { baseVersion: 1, pivotReason: 'Add the repository', repositoryUrl };
  const delayed = await submitDirection(draft);
  assert.ok(!delayed.ok && delayed.error === 'NOT_READY');
  assert.equal(storedDirections().length, 1);

  applyMigrations(18);
  const retry = await submitDirection(draft);
  assert.ok(retry.ok && retry.direction.repository_url === repositoryUrl);
  assert.deepEqual(retry.direction.changed_fields, ['Repository URL']);
  assert.equal(retry.direction.taste, 'Check the mix');
  assert.equal(storedDirections()[0].repository_url, null);
});

test('Repository: the panel, project, history and MCP share one versioned link', async () => {
  const first = await submitDirection({ repositoryUrl: '  ' + repositoryUrl + '  ' });
  assert.ok(first.ok && first.direction.repository_url === repositoryUrl);
  const olderClient = await submitDirection({ baseVersion: 1, pivotReason: 'Review scope' });
  assert.ok(olderClient.ok && olderClient.direction.repository_url === repositoryUrl);
  assert.deepEqual(olderClient.direction.changed_fields, []);
  const current = await getDirection({ projectKey: 'CG' }, colleague);
  assert.ok(current.ok && current.project_context?.includes(repositoryUrl));
  assert.equal(current.direction.repository_url, repositoryUrl);

  const cleared = await onProject('saveProjectDirection', {
    baseVersion: 2, goal: 'Initial goal', constraints: '', agentInstructions: '',
    pivotReason: 'Remove the repository', repositoryUrl: '   ',
  }) as import('../src/contracts').SaveDirectionResult;
  assert.ok(cleared.ok && cleared.direction.repository_url === null);
  assert.deepEqual(cleared.direction.changed_fields, ['Repository URL']);
  const history = await onProject('getProjectData', { earlierVersion: 1 }) as import('../src/contracts').ProjectData;
  assert.ok(history.ready && history.earlier?.repository_url === repositoryUrl);
  assert.equal(history.direction.repository_url, null);
  assert.deepEqual(storedDirections().map(row => row.repository_url), [repositoryUrl, repositoryUrl, null]);
  const latest = await getDirection({ projectKey: 'CG' }, colleague);
  assert.ok(latest.ok && latest.project_context && !latest.project_context.includes(repositoryUrl));
});

test('Repository: reject unsafe URLs and non-text values before SQL', async () => {
  for (const invalid of [null, 1, [], 'http://example.org/repo', 'https://user:secret@example.org/repo',
    repositoryUrl + '?token=secret', repositoryUrl + '#main', repositoryUrl.padEnd(1001, 'a')]) {
    const result = await submitDirection({ repositoryUrl: invalid });
    assert.ok(!result.ok && result.error === 'INVALID_INPUT');
    assert.doesNotMatch(result.message, /secret/);
  }
  assert.equal(statements, 0);
});

test('Repository: access checks protect links and a stale editor cannot clear a newer value', async () => {
  const first = await submitDirection({ repositoryUrl });
  assert.ok(first.ok);
  const denied = await submitDirection({ baseVersion: 1, pivotReason: 'Clear', repositoryUrl: '' }, colleague);
  assert.ok(!denied.ok && denied.error === 'ACCESS_DENIED' && !denied.direction);
  const conflict = await submitDirection({ repositoryUrl: '' });
  assert.ok(!conflict.ok && conflict.error === 'STALE_DIRECTION');
  assert.equal(conflict.direction?.repository_url, repositoryUrl);
  assert.deepEqual(storedDirections().map(row => row.repository_url), [repositoryUrl]);
  const unrelated = await getDirection({ projectKey: 'OTHER' }, actor);
  assert.ok(unrelated.ok && unrelated.direction.repository_url === null);
  jiraStatus = 403;
  const hidden = await getDirection({ projectKey: 'CG' }, actor);
  assert.ok(!hidden.ok && hidden.error === 'ACCESS_DENIED');
  assert.ok(!JSON.stringify(hidden).includes(repositoryUrl));
});

test('CG-9: old sites can still read and save, but cannot silently drop a new field during migration', async () => {
  database.close();
  database = new DatabaseSync(':memory:');
  applyMigrations(0, 14);
  const first = await submitDirection();
  assert.ok(first.ok && first.direction.taste === null);
  const seen = await getDirection({ projectKey: 'CG' }, actor);
  assert.ok(seen.ok && seen.project_context);
  assert.doesNotMatch(seen.project_context, /## Taste|## Project success/);
  const draft = { baseVersion: 1, pivotReason: 'Add checks', projectSuccess: 'Within budget', taste: 'Try it' };
  for (let next = 14; next < 16; next++) {
    const delayed = await submitDirection(draft);
    assert.ok(!delayed.ok && delayed.error === 'NOT_READY');
    assert.equal(storedDirections().length, 1);
    applyMigrations(next, next + 1);
  }
  const published = await submitDirection(draft);
  assert.ok(published.ok && published.direction.version === 2);
  assert.equal(published.direction.project_success, 'Within budget');
  assert.equal(published.direction.taste, 'Try it');
  assert.equal(storedDirections()[0].project_success, null);
});

test('CG-9: omitted checks survive an older client, explicit blank checks clear only the new version', async () => {
  assert.ok((await submitDirection({ projectSuccess: 'One page', taste: 'Check the layout' })).ok);
  const next = await submitDirection({ baseVersion: 1, pivotReason: 'Update' });
  assert.ok(next.ok && next.direction.project_success === 'One page' && next.direction.taste === 'Check the layout');
  const clear = await submitDirection({ baseVersion: 2, pivotReason: 'Remove checks', projectSuccess: ' ', taste: '' });
  assert.ok(clear.ok && clear.direction.project_success === null && clear.direction.taste === null);
  assert.equal(storedDirections()[1].taste, 'Check the layout');
  const seen = await getDirection({ projectKey: 'CG' }, actor);
  assert.ok(seen.ok && seen.project_context);
  assert.doesNotMatch(seen.project_context, /## Taste|## Project success|Check the layout|One page/);
});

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
    projectSuccess: 'e'.repeat(2000), taste: 'f'.repeat(2000),
  };
  for (const invalid of [
    { baseVersion: -1 }, { baseVersion: '1' }, { baseVersion: 1.5 }, { goal: '  ' },
    { constraints: false }, { agentInstructions: null }, { pivotReason: '  ' },
    { projectSuccess: null }, { taste: true },
    { projectSuccess: full.projectSuccess + 'x' }, { taste: full.taste + 'x' },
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

  const reply = resultFor(original.handoff_id);
  const stale = await submitResult({ ...reply, directionVersion: read.direction.version }, colleague);
  assert.ok(!stale.ok && stale.error === 'STALE_DIRECTION' && stale.direction);
  assert.deepEqual(stale.direction, changed.direction);
  const history = await panel() as import('../src/contracts').PanelData;
  assert.ok(history.ready);
  assert.equal(history.direction.version, 2);
  assert.equal(history.handoffs.length, 1);
  assert.equal(history.handoffs[0].status, 'open');
  assert.equal(history.handoffs[0].directionGoal, 'Support uploads');
  assert.equal(history.handoffs[0].prePivot, true);

  const revised = await submitResult({
    ...reply, directionVersion: stale.direction.version, summary: 'Replaced uploads with links.',
  }, colleague);
  assert.ok(revised.ok);
  const result = await listHandoffs({ ...issue, status: 'all' }, actor);
  assert.ok(result.ok);
  assert.deepEqual(result.handoffs.map(h => [h.id, h.direction_version, h.status]), [
    [original.handoff_id, 1, 'open'],
  ]);
  assert.equal(result.handoffs[0].result?.id, revised.reply_id);
  assert.equal(result.handoffs[0].result?.direction_version, 2);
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
