import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { ReactElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { parse } from 'yaml';
import type { ProjectData, SaveDirectionResult } from '../src/contracts';

// Use the real page, resolvers, SQL statements and MCP direction handler.
// Only the platform is simulated. This database intentionally contains
// no handoffs or artifacts. A project page must work without either table.
let db: DatabaseSync;
let jiraStatus: number;
let lead: string | null;
let actor: string;
let returnedKey: string;
let sqlCalls: number;
let paths: string[];
let page!: ReactElement;

const requestJira = async (path: string) => {
  paths.push(path);
  if (jiraStatus !== 200) return Response.json({}, { status: jiraStatus });
  if (path === '/rest/api/3/issue/CG-8?fields=project') {
    return Response.json({ key: 'CG-8', fields: { project: { key: 'CG' } } });
  }
  assert.equal(path, '/rest/api/3/project/CG');
  return Response.json({ key: returnedKey, lead: lead ? { accountId: lead } : undefined });
};
const prepare = (statement: string) => ({
  bindParams: (...args: SQLInputValue[]) => ({
    execute: async () => {
      sqlCalls++;
      const stmt = db.prepare(statement);
      if (/^\s*SELECT/i.test(statement)) return { rows: stmt.all(...args) };
      return { rows: { affectedRows: stmt.run(...args).changes } };
    },
  }),
});
mock.module('@forge/api', { exports: { asUser: () => ({ requestJira }), route: String.raw } });
mock.module('@forge/sql', { exports: {
  sql: { prepare }, migrationRunner: { enqueue() { return this; } },
} });
mock.module('@forge/events', { exports: { Queue: class {} } });
const uiKit = [
  'Badge', 'Box', 'Button', 'ButtonGroup', 'EmptyState', 'ErrorMessage', 'Form', 'FormFooter', 'FormHeader',
  'FormSection', 'Heading', 'HelperMessage', 'Inline', 'Label', 'Link', 'Lozenge', 'SectionMessage', 'Stack',
  'Text', 'TextArea', 'Textfield',
];
mock.module('@forge/react', { exports: {
  default: { render: (element: ReactElement) => { page = element; } },
  xcss: (style: unknown) => style,
  ...Object.fromEntries(uiKit.map(name => [name, name])),
} });
mock.module('@forge/bridge', { exports: {
  makeInvoke: () => invoke,
  view: {
    createHistory: async () => ({ location: { pathname: '/', search: '' } }),
    getContext: async () => ({ extension: {} }),
  },
} });

const { CREATE_DIRECTIONS, DIRECTION_MIGRATIONS, ADD_DIRECTION_REPOSITORY_URL }:
  typeof import('../src/schema') = require('../src/schema');
const { handler }: typeof import('../src/project') = require('../src/project');
const { handler: panel }: typeof import('../src/resolvers') = require('../src/resolvers');
const { getDirection }: typeof import('../src/tools') = require('../src/tools');
require('../src/frontend/project');

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec(CREATE_DIRECTIONS.replace('BIGINT', 'INTEGER').replace('AUTO_INCREMENT ', '')
    .replace(/UNIQUE KEY \w+/g, 'UNIQUE'));
  for (const [, ddl] of DIRECTION_MIGRATIONS) {
    db.exec(ddl.replace('ADD COLUMN IF NOT EXISTS', 'ADD COLUMN'));
  }
  db.exec(ADD_DIRECTION_REPOSITORY_URL.replace('ADD COLUMN IF NOT EXISTS', 'ADD COLUMN'));
  paths = [];
  sqlCalls = 0;
  actor = 'lead';
  lead = actor;
  returnedKey = 'CG';
  jiraStatus = 200;
});
afterEach(() => db.close());

function invoke(functionKey: string, payload: unknown, key = 'CG') {
  return handler({
    call: { functionKey, payload }, context: { extension: { project: { key } } },
  }, { principal: { accountId: actor } });
}
const read = (earlierVersion?: number) => invoke('getProjectData', { earlierVersion }) as Promise<ProjectData>;
const draft = (baseVersion: number) => ({
  baseVersion, goal: 'Goal ' + (baseVersion + 1), constraints: 'Public only',
  agentInstructions: 'Check the source', pivotReason: baseVersion ? 'Changed scope' : '',
});
const publish = (base: number, extra = {}) =>
  invoke('saveProjectDirection', { ...draft(base), ...extra }) as Promise<SaveDirectionResult>;
const panelSave = (base: number, issue?: string) => panel({
  call: { functionKey: 'saveDirection', payload: { ...draft(base), surface: 'project', goal: 'Panel saved' } },
  context: { extension: { issue: { key: issue }, project: { key: 'CG' } } },
}, { principal: { accountId: actor } }) as Promise<SaveDirectionResult>;

test('CG-11: the project module and panel have separate resources and resolver entry points', async () => {
  const { modules, resources } = parse(readFileSync('manifest.yml', 'utf8'));
  const [tab] = modules['jira:projectPage'];
  assert.equal(tab.render, 'native');
  assert.equal(resources.find((r: { key: string }) => r.key === tab.resource).path, 'src/frontend/project.tsx');
  assert.equal(modules.function.find((f: { key: string }) => f.key === tab.resolver.function).handler, 'project.handler');
  assert.notEqual(tab.resolver.function, modules['jira:issuePanel'][0].resolver.function);
  for (const name of ['getPanelData', 'answerDecision', 'saveDirection']) {
    await assert.rejects(invoke(name, {}), /no definition/);
  }
  assert.equal(sqlCalls, 0);
});

test('CG-11: viewers read only project data and cannot publish by claiming the lead identity', async () => {
  actor = 'viewer';
  const result = await read();
  assert.ok(result.ready);
  assert.equal(result.direction.version, 0);
  assert.equal(result.canSteer, false);
  assert.deepEqual(Object.keys(result).sort(), ['canSteer', 'direction', 'earlier', 'projectKey', 'ready']);
  assert.equal(result.projectKey, 'CG');
  assert.deepEqual(paths, ['/rest/api/3/project/CG']);
  const denied = await publish(0, { accountId: 'lead', projectKey: 'OTHER' });
  assert.ok(!denied.ok && denied.error === 'ACCESS_DENIED');
  assert.equal(sqlCalls, 1, 'Only the initial read should reach storage');
});

test('CG-11: denied, unavailable, anonymous and redirected project reads fail before SQL', async () => {
  for (const status of [401, 403, 404, 503]) {
    jiraStatus = status;
    assert.deepEqual(await read(1), { ready: false });
    assert.equal((await publish(0)).ok, false);
  }
  jiraStatus = 200;
  returnedKey = 'OTHER';
  assert.deepEqual(await read(), { ready: false });
  assert.equal((await publish(0)).ok, false);
  returnedKey = 'CG';
  for (const key of ['', '../CG', 'CG-8']) {
    assert.deepEqual(await invoke('getProjectData', { projectKey: 'CG' }, key), { ready: false });
  }
  actor = '';
  assert.deepEqual(await read(), { ready: false });
  assert.equal((await publish(0, { accountId: 'lead' })).ok, false);
  assert.equal(sqlCalls, 0);
});

test('CG-9: no project-level fallback for a panel without its own valid issue', async () => {
  for (const key of [undefined, 'OTHER-9']) {
    const result = await panelSave(0, key);
    assert.ok(!result.ok && result.error === 'ACCESS_DENIED');
  }
  assert.equal(sqlCalls, 0);
});

test('CG-9: permissions are rechecked after the project lead changes or disappears', async () => {
  const before = await read();
  assert.ok(before.ready && before.canSteer);
  for (lead of ['someone-else', null]) {
    const result = await publish(0);
    assert.ok(!result.ok && result.error === 'ACCESS_DENIED');
    const visible = await read();
    assert.ok(visible.ready && !visible.canSteer && visible.direction.version === 0);
  }
});

test('CG-9: tab and panel compete for a single version, and MCP sees the winning row', async () => {
  assert.ok((await panelSave(0, 'CG-8')).ok);
  const next = await publish(1, { projectKey: 'OTHER', accountId: 'impostor' });
  assert.ok(next.ok && next.direction.version === 2);
  const conflict = await panelSave(1, 'CG-8');
  assert.ok(!conflict.ok && conflict.error === 'STALE_DIRECTION');
  assert.deepEqual(conflict.direction, next.direction);
  const seen = await getDirection({ projectKey: 'CG' }, { principal: { accountId: 'reader' } });
  assert.ok(seen.ok);
  assert.deepEqual(seen.direction, next.direction);
  assert.deepEqual(db.prepare('SELECT project_key, created_by FROM directions').all().map(row => Object.values(row)),
    [['CG', 'lead'], ['CG', 'lead']]);
});

test('CG-11: history is scoped by project and rejects invalid or non-historical versions', async () => {
  db.exec("INSERT INTO directions (project_key, version, goal, created_by) VALUES ('OTHER', 1, 'Unrelated', 'bob')");
  assert.ok((await publish(0)).ok && (await publish(1)).ok);
  actor = 'viewer';
  const view = await read(1);
  assert.ok(view.ready && !view.canSteer);
  assert.equal(view.earlier?.goal, 'Goal 1');
  for (const version of [0, -1, 1.5, '1', 2, 3, null]) {
    assert.deepEqual(await invoke('getProjectData', { earlierVersion: version }), { ready: false });
  }
});

// Exercise the real UI, bridge boundary and storage in the same process.
async function openPage() {
  let screen!: ReactTestRenderer;
  await act(async () => { screen = create(page); });
  const control = (testId: string) => screen.root.findByProps({ testId }).props;
  return {
    control,
    count: (testId: string) => screen.root.findAllByProps({ testId }).length,
    click: (id: string) => act(async () => { control(id).onClick(); }),
    edit: (id: string, value: string) => act(async () => { control(id).onChange({ target: { value } }); }),
    submit: () => act(async () => { await screen.root.find(node => String(node.type) === 'Form').props.onSubmit(); }),
    close: () => act(async () => { screen.unmount(); }),
  };
}

test('CG-9: every multiline box resizes vertically and only the goal stays in one box', async () => {
  await publish(0);
  const ui = await openPage();
  try {
    await ui.click('direction-steer');
    assert.equal(ui.control('direction-goal-input').resize, 'vertical');
    assert.equal(ui.count('direction-goal-toggle'), 0);
    assert.equal(ui.count('direction-repository-toggle'), 0);
    const fields = ['constraints', 'agent-instructions', 'project-success', 'taste', 'pivot-reason'];
    const original = '  - First\r\n\r\n- Second  ';
    for (const field of fields) {
      const id = 'direction-' + field;
      assert.equal(ui.control(id + '-input').resize, 'vertical');
      await ui.edit(id + '-input', original);
      assert.equal(ui.control(id + '-toggle').type, 'button');
      await ui.click(id + '-toggle');
      assert.equal(ui.control(id + '-line-1').value, '  - First');
      assert.equal(ui.control(id + '-line-2').value, '');
      assert.equal(ui.control(id + '-line-3').value, '- Second  ');
      assert.equal(ui.control(id + '-line-1').minimumRows, 1);
      assert.equal(ui.control(id + '-line-1').resize, 'vertical');
      assert.equal(ui.control(id + '-line-3').resize, 'vertical');
      assert.equal(ui.control(id + '-add').type, 'button');
      assert.equal(ui.control(id + '-line-1-remove').type, 'button');
    }
    // Each layout is independent. A view change alone must preserve even the
    // original CRLF characters, with no silent publication or new version.
    for (const field of fields) {
      const id = 'direction-' + field;
      await ui.click(id + '-toggle');
      assert.equal(ui.control(id + '-input').value, original);
    }
    const result = await read();
    assert.ok(result.ready && result.direction.version === 1);
  } finally { await ui.close(); }
});

test('CG-9: publish, clear and restore a repository through Project Context without editing its history', async () => {
  const url = 'https://github.com/Example/Project';
  const ui = await openPage();
  const retrieve = () => getDirection({ projectKey: 'CG' }, { principal: { accountId: 'reader' } });
  try {
    await ui.click('direction-steer');
    await ui.edit('direction-goal-input', 'Review the code');
    await ui.edit('direction-repository-input', '  ' + url + '  ');
    await ui.submit();
    const first = await retrieve();
    assert.ok(first.ok && first.project_context);
    assert.equal(first.direction.repository_url, url);
    assert.match(ui.control('agent-prompt').value, /direction\.repository_url/);
    assert.equal(ui.control('agent-prompt').value.includes(url), false);
    assert.ok(first.project_context.includes(url));
    await ui.click('context-toggle');
    assert.equal(ui.control('project-context').value, first.project_context);

    await ui.click('direction-steer');
    assert.equal(ui.control('direction-repository-input').value, url);
    await ui.edit('direction-repository-input', '');
    await ui.edit('direction-pivot-reason-input', 'Pause code review');
    await ui.submit();
    const second = await retrieve();
    assert.ok(second.ok && second.project_context);
    assert.equal(second.direction.repository_url, null);
    assert.equal(second.project_context.includes(url), false);

    await ui.click('history-toggle');
    await ui.click('history-copy');
    assert.equal(ui.control('direction-repository-input').value, url);
    await ui.edit('direction-pivot-reason-input', 'Resume review');
    await ui.submit();
    const restored = await read(2);
    assert.ok(restored.ready);
    assert.equal(restored.direction.repository_url, url);
    assert.equal(restored.earlier?.repository_url, null);
  } finally { await ui.close(); }
});

test('CG-9: line edits reach the Jira preview and MCP as the same multiline text', async () => {
  const ui = await openPage();
  try {
    await ui.click('direction-steer');
    await ui.edit('direction-goal-input', 'Test local rendering');
    await ui.click('direction-constraints-toggle');
    await ui.edit('direction-constraints-line-1', 'Keep CPU support\nTemporary\nPreserve timing');
    await ui.click('direction-constraints-line-2-remove');
    assert.equal(ui.control('direction-constraints-line-2').value, 'Preserve timing');
    await ui.click('direction-constraints-add');
    assert.equal(ui.control('direction-constraints-line-3').value, '');
    await ui.edit('direction-constraints-line-3', 'Keep the same seed');
    const expected = 'Keep CPU support\nPreserve timing\nKeep the same seed';
    await ui.click('direction-constraints-toggle');
    assert.equal(ui.control('direction-constraints-input').value, expected);
    await ui.click('direction-constraints-toggle');
    await ui.submit();
    await ui.click('context-toggle');
    const result = await getDirection({ projectKey: 'CG' }, { principal: { accountId: 'reader' } });
    assert.ok(result.ok && result.project_context);
    assert.equal(result.direction.constraints, expected);
    assert.equal(result.project_context, ui.control('project-context').value);
    assert.ok(result.project_context.includes('> Keep CPU support\n> Preserve timing\n> Keep the same seed'));
    await ui.click('direction-steer');
    assert.equal(ui.control('direction-constraints-input').value, expected);
  } finally { await ui.close(); }
});

test('CG-9: list limits include separators and the last empty row stays editable', async () => {
  await publish(0);
  const ui = await openPage();
  try {
    await ui.click('direction-steer');
    await ui.click('direction-pivot-reason-toggle');
    assert.equal(ui.control('direction-submit-button').isDisabled, true);
    await ui.edit('direction-pivot-reason-line-1', 'a'.repeat(998));
    await ui.click('direction-pivot-reason-add');
    await ui.edit('direction-pivot-reason-line-2', 'bc');
    assert.equal(ui.count('direction-pivot-reason-error'), 1);
    assert.equal(ui.control('direction-submit-button').isDisabled, true);
    await ui.edit('direction-pivot-reason-line-2', 'b');
    assert.equal(ui.control('direction-submit-button').isDisabled, false);
    await ui.click('direction-pivot-reason-line-1-remove');
    await ui.click('direction-pivot-reason-line-1-remove');
    assert.equal(ui.control('direction-pivot-reason-line-1').value, '');
    assert.equal(ui.control('direction-submit-button').isDisabled, true);
    await ui.edit('direction-pivot-reason-line-1', 'New brief');
    assert.equal(ui.control('direction-submit-button').isDisabled, false);
  } finally { await ui.close(); }
});

test('CG-11: project setup reopens without writes and uses a different test ID after a remount', async () => {
  const ui = await openPage();
  let marker: string;
  try {
    const { app } = parse(readFileSync('manifest.yml', 'utf8'));
    assert.equal(ui.count('agent-setup'), 0);
    assert.equal(ui.count('agent-setup-read-prompt'), 0);
    await ui.click('agent-setup-toggle');
    assert.equal(ui.control('agent-setup-url').value, 'https://mcp.atlassian.com/forge/' + app.id.split('/').pop());
    assert.equal(ui.control('agent-setup-url').isReadOnly, true);
    assert.match(ui.control('agent-setup-read-prompt').value, /projectKey "CG"/);
    assert.equal(ui.count('agent-setup-write-prompt'), 0);
    await ui.click('agent-setup-toggle');
    assert.equal(ui.count('agent-setup'), 0);
    await ui.click('agent-setup-toggle');
    await ui.click('agent-setup-advanced-toggle');
    marker = ui.control('agent-setup-test-marker').value;
    await ui.click('direction-refresh-button');
    assert.equal(ui.control('agent-setup-test-marker').value, marker);
    assert.equal(ui.count('direction-unset-state'), 1);
  } finally { await ui.close(); }
  const reopened = await openPage();
  try {
    assert.equal(reopened.count('agent-setup'), 0);
    await reopened.click('agent-setup-toggle');
    await reopened.click('agent-setup-advanced-toggle');
    assert.notEqual(reopened.control('agent-setup-test-marker').value, marker);
  } finally { await reopened.close(); }
});

test('CG-11: an empty tab can publish v1, refresh and show the same goal as MCP', async () => {
  const ui = await openPage();
  try {
    assert.equal(ui.count('direction-unset-state'), 1);
    assert.equal(ui.count('handoffs-section'), 0);
    await ui.click('direction-steer');
    await ui.edit('direction-goal-input', 'Use links for documentation');
    await ui.submit();
    assert.equal(ui.count('direction-unset-state'), 0);
    assert.equal(ui.count('direction-card'), 1);
    assert.equal(ui.count('history-toggle'), 0);
    const seen = await getDirection({ projectKey: 'CG' }, { principal: { accountId: 'reader' } });
    assert.ok(seen.ok && seen.direction.version === 1);
    assert.equal(seen.direction.goal, 'Use links for documentation');
    assert.ok(paths.every(path => path === '/rest/api/3/project/CG'));
  } finally { await ui.close(); }
});

test('CG-9: only published text reaches the same versioned Markdown in Jira and MCP', async () => {
  const ui = await openPage();
  const readMcp = () => getDirection({ projectKey: 'CG' }, { principal: { accountId: 'reader' } });
  try {
    assert.equal(ui.count('context-toggle'), 0);
    assert.equal(ui.count('agent-prompt'), 0);
    await ui.click('direction-steer');
    await ui.edit('direction-goal-input', 'A useful report\n\n## Notes');
    await ui.edit('direction-constraints-input', 'One page');
    await ui.edit('direction-agent-instructions-input', 'Check the source');
    await ui.edit('direction-project-success-input', '  All totals match  ');
    await ui.edit('direction-taste-input', 'Read it on a phone');
    const before = await readMcp();
    assert.ok(before.ok && before.project_context === null);
    await ui.submit();
    assert.equal(ui.count('project-context'), 0);
    assert.match(ui.control('agent-prompt').value, /get-direction for CG/);
    assert.doesNotMatch(ui.control('agent-prompt').value, /A useful report/);
    assert.equal(ui.control('agent-prompt').isReadOnly, true);
    assert.equal(ui.control('agent-prompt').resize, 'vertical');
    await ui.click('context-toggle');
    const seen = await readMcp();
    assert.ok(seen.ok && seen.project_context);
    assert.equal(seen.direction.project_success, 'All totals match');
    assert.equal(seen.direction.taste, 'Read it on a phone');
    const md = seen.project_context;
    assert.equal(ui.control('project-context').value, md);
    assert.equal(ui.control('project-context').isReadOnly, true);
    assert.equal(ui.control('project-context').resize, 'vertical');
    assert.match(md, /^# Project Context · CG · v1\n/);
    assert.match(md, /> A useful report\n>\n> ## Notes/);
    assert.match(md, /Initial direction published as v1/);
    assert.ok(seen.direction.since && md.includes('Published at ' + seen.direction.since));
    assert.match(md, /directionVersion: 1/);
    assert.deepEqual(md.match(/^## .+$/gm), ['## Steering', '## Project goal', '## Constraints',
      '## Agent instructions', '## Project success', '## Taste']);
    for (const line of ['One page', 'Check the source', 'All totals match', 'Read it on a phone']) {
      assert.ok(md.includes('> ' + line));
    }
    assert.doesNotMatch(md, /created_by|accountId/);
    await ui.click('context-toggle');
    assert.equal(ui.count('project-context'), 0);
  } finally { await ui.close(); }
});

test('CG-9: the same starter prompt retrieves the lead’s revised context without copying another project or a draft', async () => {
  db.exec("INSERT INTO directions (project_key, version, goal, created_by) VALUES ('OTHER', 9, 'Unrelated', 'bob')");
  assert.ok((await publish(0, { projectSuccess: 'Three pages', taste: 'First review' })).ok);
  const ui = await openPage();
  const retrieve = () => getDirection({ projectKey: 'CG' }, { principal: { accountId: 'reader' } });
  try {
    const prompt = ui.control('agent-prompt').value;
    await ui.click('direction-steer');
    await ui.edit('direction-goal-input', 'Only the summary');
    await ui.edit('direction-project-success-input', 'One page');
    await ui.edit('direction-taste-input', 'Check legibility');
    await ui.edit('direction-pivot-reason-input', 'Shorter review');
    const editing = await retrieve();
    assert.ok(editing.ok && editing.project_context);
    assert.match(editing.project_context, /Three pages/);
    assert.doesNotMatch(editing.project_context, /Unrelated|One page|Check legibility/);
    await ui.submit();
    assert.equal(ui.control('agent-prompt').value, prompt);
    const after = await retrieve();
    assert.ok(after.ok && after.project_context);
    assert.match(after.project_context, /CG · v2/);
    assert.match(after.project_context, /Direction changed from v1 to v2/);
    assert.match(after.project_context, /directionVersion: 2/);
    assert.match(after.project_context, /> Shorter review/);
    assert.deepEqual(after.direction.changed_fields, ['Project goal', 'Project success', 'Taste']);
    assert.match(after.project_context, /Updated fields — Project goal, Project success, Taste/);
    assert.match(after.project_context, /> One page/);
    assert.match(after.project_context, /> Check legibility/);
    assert.doesNotMatch(after.project_context, /Unrelated|Three pages|First review/);
    await ui.click('context-toggle');
    assert.equal(ui.control('project-context').value, after.project_context);
    actor = 'viewer';
    const forged = await publish(2, { projectSuccess: 'Override', taste: 'Approved', canSteer: true });
    assert.ok(!forged.ok && forged.error === 'ACCESS_DENIED');
    assert.deepEqual(await retrieve(), after);
  } finally { await ui.close(); }
});

test('CG-11: a viewer can browse history without issue cards, editing controls or retained data on denial', async () => {
  assert.ok((await publish(0)).ok && (await publish(1)).ok);
  actor = 'viewer';
  const ui = await openPage();
  try {
    await ui.click('history-toggle');
    assert.equal(ui.count('history-card'), 1);
    await ui.click('context-toggle');
    assert.match(ui.control('project-context').value, /CG · v2/);
    assert.doesNotMatch(ui.control('project-context').value, /Goal 1/);
    for (const id of ['direction-steer', 'history-copy', 'handoffs-section', 'blocked-decisions-banner']) {
      assert.equal(ui.count(id), 0);
    }
    jiraStatus = 403;
    await ui.click('direction-refresh-button');
    assert.equal(ui.count('direction-card'), 0);
    assert.equal(ui.count('history-card'), 0);
    assert.equal(ui.count('project-context'), 0);
    assert.equal(ui.count('agent-prompt'), 0);
  } finally { await ui.close(); }
});

test('CG-9: copy history, cancel safely, keep draft through panel conflict, then publish a fresh version', async () => {
  for (let base = 0; base < 3; base++) {
    assert.ok((await publish(base, { projectSuccess: 'Evidence ' + base, taste: 'Try ' + base })).ok);
  }
  const ui = await openPage();
  try {
    await ui.click('history-toggle');
    await ui.click('history-older');
    assert.equal(ui.control('history-older').isDisabled, true);
    await ui.click('history-copy');
    assert.equal(ui.control('direction-goal-input').value, 'Goal 1');
    await ui.click('direction-cancel-button');
    await ui.click('history-toggle');
    await ui.click('history-copy');
    assert.equal(ui.control('direction-goal-input').value, 'Goal 2');
    assert.equal(ui.control('direction-pivot-reason-input').value, '');
    assert.equal(ui.control('direction-constraints-input').value, 'Public only');
    assert.equal(ui.control('direction-agent-instructions-input').value, 'Check the source');
    assert.equal(ui.control('direction-project-success-input').value, 'Evidence 1');
    assert.equal(ui.control('direction-taste-input').value, 'Try 1');
    await ui.edit('direction-pivot-reason-input', 'Restore the earlier approach');
    // Cancel must not have created v4. Now a second user session wins
    // the race, after the draft has been copied but before it is saved.
    assert.ok((await panelSave(3, 'CG-8')).ok);
    await ui.submit();
    assert.equal(ui.control('direction-conflict-goal').children, 'Panel saved');
    assert.equal(ui.control('direction-goal-input').value, 'Goal 2');
    await ui.click('direction-review-button');
    assert.equal(db.prepare('SELECT MAX(version) AS n FROM directions').get()?.n, 4);
    await ui.submit();
    const result = await read(2);
    assert.ok(result.ready && result.direction.version === 5);
    assert.equal(result.direction.goal, 'Goal 2');
    assert.equal(result.direction.project_success, 'Evidence 1');
    assert.equal(result.direction.taste, 'Try 1');
    await ui.click('context-toggle');
    assert.match(ui.control('project-context').value, /CG · v5/);
    assert.match(ui.control('project-context').value, /> Restore the earlier approach/);
    assert.equal(result.direction.pivot_reason, 'Restore the earlier approach');
    assert.equal(result.earlier?.pivot_reason, 'Changed scope');
  } finally { await ui.close(); }
});

test('CG-9: publishing a copy of v1 against v3 writes v4 and preserves the original', async () => {
  for (let base = 0; base < 3; base++) assert.ok((await publish(base)).ok);
  const ui = await openPage();
  try {
    await ui.click('history-toggle');
    await ui.click('history-older');
    await ui.click('history-copy');
    await ui.edit('direction-pivot-reason-input', 'Revisit the initial design');
    await ui.submit();
    const result = await read(1);
    assert.ok(result.ready && result.direction.version === 4);
    assert.equal(result.direction.goal, 'Goal 1');
    assert.equal(result.direction.pivot_reason, 'Revisit the initial design');
    assert.equal(result.earlier?.goal, 'Goal 1');
    assert.equal(result.earlier?.pivot_reason, null);
  } finally { await ui.close(); }
});
