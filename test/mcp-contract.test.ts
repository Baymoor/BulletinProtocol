import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { EXCHANGE_MIGRATIONS } from '../src/exchange-schema';
import { CREATE_TASK_RECEIPTS } from '../src/task-schema';

// Check the actual manifest the client discovers. A TypeScript unit test
// calling a handler directly cannot catch a broken action key or a field
// accidentally made mandatory in the manifest.
const { modules } = parse(readFileSync('manifest.yml', 'utf8'));
const actions: Array<{
  key: string;
  function: string;
  actionVerb: string;
  inputs: Record<string, { type: string; required: boolean }>;
}> = modules.action;
const endpoints: Array<{ key: string; handler: string }> = modules.function;
const tools: string[] = modules['rovo:mcp'][0].tools;
const spec = readFileSync('docs/architecture/contract.md', 'utf8');

const expected = [
  { key: 'get-direction', handler: 'getDirection', required: ['projectKey'], optional: [] },
  { key: 'list-tasks', handler: 'listTasks', required: ['projectKey'], optional: ['status', 'limit', 'nextPageToken'] },
  { key: 'create-task', handler: 'createTask', required: ['projectKey', 'summary', 'directionVersion', 'submissionId'],
    optional: ['description'] },
  { key: 'list-handoffs', handler: 'listHandoffs', required: ['issueKey'], optional: ['toAi', 'status', 'limit'] },
  { key: 'post-handoff', handler: 'postHandoff',
    required: ['issueKey', 'fromAi', 'toAi', 'summary', 'nextPrompt', 'directionVersion', 'submissionId'],
    optional: ['status', 'referenceUrls', 'attachmentIds'] },
  { key: 'submit-result', handler: 'submitResult',
    required: ['issueKey', 'handoffId', 'fromAi', 'summary', 'directionVersion', 'submissionId'],
    optional: ['referenceUrls'] },
  { key: 'review-handoff', handler: 'reviewHandoff',
    required: ['issueKey', 'handoffId', 'fromAi', 'summary', 'directionVersion', 'submissionId', 'outcome'],
    optional: ['referenceUrls', 'stillNeeded', 'availableAgents'] },
  { key: 'list-attachments', handler: 'listAttachments', required: ['issueKey'], optional: [] },
];

test('MCP: the server only exposes the reviewed agent operations', () => {
  assert.equal(modules['rovo:mcp'].length, 1);
  assert.deepEqual([...tools].sort(), expected.map(tool => tool.key).sort());
});

for (const tool of expected) {
  test('MCP: ' + tool.key + ' maps to the documented arguments and handler', () => {
    const matches = actions.filter(item => item.key === tool.key);
    assert.equal(matches.length, 1);
    const action = matches[0];
    const endpoint = endpoints.find(entry => entry.key === action.function);
    assert.equal(endpoint?.handler, 'tools.' + tool.handler);
    assert.equal(action.actionVerb, tool.required.includes('submissionId') ? 'CREATE' : 'GET');
    assert.ok(Object.keys(action.inputs).length <= 10);
    const inputs = [...tool.required, ...tool.optional];
    assert.deepEqual(Object.keys(action.inputs).sort(), inputs.sort());
    const row = spec.split(/\r?\n/).find(line => line.startsWith('| `' + tool.key + '` |'));
    assert.ok(row, 'Tool reference missing for ' + tool.key);
    for (const name of inputs) {
      const field = action.inputs[name];
      const required = tool.required.includes(name);
      assert.equal(field.required, required, name);
      assert.equal(field.type, ['directionVersion', 'handoffId', 'limit'].includes(name) ? 'integer' : 'string', name);
      assert.ok(row.split('|')[required ? 2 : 3].includes('`' + name + '`'), name + ' missing in contract');
    }
  });
}

test('SQL: every field from v001–v003 is shown on the original diagram', () => {
  const schema = readFileSync('src/schema.ts', 'utf8');
  const svg = readFileSync('docs/architecture/forge-sql.svg', 'utf8');
  const tables = [...schema.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*?)\n\s*\)\s*`/g)];
  assert.equal(tables.length, 3, 'Review the diagram when adding or removing a table');
  for (const [, table, ddl] of tables) {
    const card = svg.split('>' + table + '</text>')[1]?.split('</g>')[0];
    assert.ok(card, 'Missing table ' + table);
    const expectedFields = [...ddl.matchAll(/^\s*(\w+)\s+(?:BIGINT|VARCHAR|INT|DATETIME)\b/gm)].map(m => m[1]);
    const shownFields = [...card.matchAll(/<text class="field"[^>]*>(\w+)<\/text>/g)].map(m => m[1]);
    assert.ok(expectedFields.length > 0);
    assert.deepEqual(shownFields.sort(), expectedFields.sort(), table);
  }
});

test('SQL: task receipts v018 have their own documented fields after the original schema', () => {
  const row = spec.split(/\r?\n/).find(line => line.startsWith('| `task_receipts` |'));
  assert.ok(row);
  const fields = [...CREATE_TASK_RECEIPTS.matchAll(/^\s*(\w+)\s+(?:CHAR|VARCHAR)\(/gm)].map(match => match[1]);
  assert.deepEqual(fields, ['request_key', 'fingerprint', 'issue_key']);
  assert.deepEqual([...row.split('|')[3].matchAll(/`(\w+)`/g)].map(match => match[1]), fields);
});

test('SQL: each additional column appears under the right table in the exchange contract', () => {
  const fields = new Map<string, string[]>();
  for (const [, ddl] of EXCHANGE_MIGRATIONS) {
    const add = ddl.match(/ALTER TABLE (\w+) ADD COLUMN IF NOT EXISTS (\w+)/);
    if (add) fields.set(add[1], [...(fields.get(add[1]) ?? []), add[2]]);
    const create = ddl.match(/CREATE TABLE IF NOT EXISTS (\w+)/);
    if (create) fields.set(create[1],
      [...ddl.matchAll(/^\s*(\w+)\s+(?:BIGINT|VARCHAR|INT|DATETIME)\b/gm)].map(m => m[1]));
  }
  assert.equal(fields.size, 3);
  for (const [table, expected] of fields) {
    const row = spec.split(/\r?\n/).find(line => line.startsWith('| `' + table + '` |'));
    assert.ok(row, table);
    assert.deepEqual([...row.split('|')[2].matchAll(/`(\w+)`/g)].map(m => m[1]), expected, table);
  }
});
