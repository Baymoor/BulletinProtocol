import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import type { Direction, SaveDirectionInput, SaveDirectionResult } from '../src/contracts';

// Use React's real state and hooks, with inert host elements in place of
// the Jira renderer. No bridge or external service is contacted.
const hosts = [
  'Box', 'Button', 'ButtonGroup', 'ErrorMessage', 'Form', 'FormFooter', 'FormHeader', 'FormSection',
  'HelperMessage', 'Inline', 'Label', 'Link', 'Lozenge', 'SectionMessage', 'Stack', 'Text', 'TextArea', 'Textfield',
];
mock.module('@forge/react', { exports: {
  xcss: (style: unknown) => style,
  ...Object.fromEntries(hosts.map(name => [name, name])),
} });
const Editor: typeof import('../src/frontend/DirectionEditor').default =
  require('../src/frontend/DirectionEditor').default;

test('CG-9: keep a real editor draft through a pivot, duplicate click and failed retry', async () => {
  const original: Direction = {
    version: 1, goal: 'Upload a file', constraints: null,
    agent_instructions: null, pivot_reason: null, since: null,
  };
  const latest = { ...original, version: 2, goal: 'Use links instead', repository_url: 'https://example.org/new' };
  const calls: SaveDirectionInput[] = [];
  let closed = 0;
  let screen!: ReactTestRenderer;

  const save = async (input: SaveDirectionInput): Promise<SaveDirectionResult> => {
    calls.push(input);
    if (calls.length === 1) return {
      ok: false, error: 'STALE_DIRECTION', message: 'A new version is active.', direction: latest,
    };
    if (calls.length === 2) throw new Error('Connection interrupted');
    return { ok: true, direction: { ...latest, version: 3 } };
  };
  const view = (initial: Direction) => createElement(Editor, {
    initial, save, onClose: () => { closed++; },
  });
  await act(async () => { screen = create(view(original)); });
  const control = (testId: string) => screen.root.findByProps({ testId }).props;
  const draft = {
    goal: 'Share documentation', constraints: 'Public links', 'agent-instructions': 'Verify access',
    repository: 'https://example.org/draft',
    'project-success': 'Everyone can open the link', taste: 'Try the example manually',
    'pivot-reason': 'Clarify scope',
  };
  const input = (field: string) => control('direction-' + field + '-input');
  const retained = () => {
    for (const [field, text] of Object.entries(draft)) assert.equal(input(field).value, text);
  };
  const submit = () => screen.root.find(node => String(node.type) === 'Form').props.onSubmit();

  try {
    await act(async () => {
      for (const [field, value] of Object.entries(draft)) input(field).onChange({ target: { value } });
    });
    // A background refresh must not silently change the version being edited.
    await act(async () => { screen.update(view(latest)); });
    await act(async () => { submit(); submit(); });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].baseVersion, 1);
    assert.equal(control('direction-conflict-goal').children, latest.goal);
    assert.equal(screen.root.findByProps({ href: latest.repository_url }).props.openNewTab, true);
    assert.equal(calls[0].repositoryUrl, draft.repository);
    retained();
    await act(async () => { submit(); });
    await act(async () => { control('direction-review-button').onClick(); });
    assert.equal(calls.length, 1, 'Reviewing the new goal must not save the draft');
    retained();
    await act(async () => { submit(); });
    assert.equal(calls[1].baseVersion, 2);
    assert.equal(closed, 0);
    assert.ok(control('direction-form-error'));
    retained();
    await act(async () => { submit(); });
    assert.deepEqual(calls[2], calls[1]);
    assert.equal(closed, 1);
  } finally {
    await act(async () => { screen.unmount(); });
  }
});
