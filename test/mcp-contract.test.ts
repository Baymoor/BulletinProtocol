import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';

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
  { key: 'list-handoffs', handler: 'listHandoffs', required: ['issueKey'], optional: ['toAi', 'status', 'limit'] },
  { key: 'post-handoff', handler: 'postHandoff',
    required: ['issueKey', 'fromAi', 'toAi', 'summary', 'nextPrompt', 'directionVersion'],
    optional: ['status', 'replyTo', 'attachmentIds'] },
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
    assert.equal(action.actionVerb, tool.key === 'post-handoff' ? 'CREATE' : 'GET');
    const inputs = [...tool.required, ...tool.optional];
    assert.deepEqual(Object.keys(action.inputs).sort(), inputs.sort());
    const row = spec.split(/\r?\n/).find(line => line.startsWith('| `' + tool.key + '` |'));
    assert.ok(row, 'Tool reference missing for ' + tool.key);
    for (const name of inputs) {
      const field = action.inputs[name];
      const required = tool.required.includes(name);
      assert.equal(field.required, required, name);
      assert.equal(field.type, ['directionVersion', 'replyTo', 'limit'].includes(name) ? 'integer' : 'string', name);
      assert.ok(row.split('|')[required ? 2 : 3].includes('`' + name + '`'), name + ' missing in contract');
    }
  });
}

test('SQL: every stored field is shown on the diagram for its table', () => {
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
