import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';

// Read the workflow that will actually run. Catch accidental changes to its
// triggers and trust boundaries even when the TypeScript suite passes.
const workflow = parse(readFileSync('.github/workflows/bulletin.yml', 'utf8'));
const { check, deploy } = workflow.jobs;

test('CI: check every branch and pull requests into both integration and release branches', () => {
  assert.deepEqual(workflow.on.push.branches, ['**']);
  assert.deepEqual(workflow.on.pull_request.branches, ['development', 'main']);
  assert.ok(workflow.on.pull_request.types.includes('closed'));
  assert.ok(Object.hasOwn(workflow.on, 'workflow_dispatch'));
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  assert.doesNotMatch(JSON.stringify(check), /secrets\.|FORGE_API_TOKEN/);
  const runs = check.steps.map((step: { run?: string }) => step.run);
  assert.ok(runs.includes('npm ci --ignore-scripts'));
  assert.ok(runs.includes('npm run check'));
});

test('CD: only a manual development run or an approved main merge may deploy after CI', () => {
  assert.equal(deploy.needs, 'check');
  assert.match(deploy.if, /github.event_name == 'workflow_dispatch' && github.ref == 'refs\/heads\/development'/);
  assert.match(deploy.if, /github.event_name == 'pull_request'/);
  assert.match(deploy.if, /github.event.action == 'closed'/);
  assert.match(deploy.if, /github.event.pull_request.merged == true/);
  assert.match(deploy.if, /github.ref == 'refs\/heads\/main'/);
  assert.match(deploy.if, /github.event.pull_request.merged_by.login == github.repository_owner/);
  assert.match(deploy.if, /github.event.pull_request.head.repo.full_name == github.repository/);
  assert.equal(deploy.concurrency['cancel-in-progress'], false);
  assert.equal(deploy.permissions.deployments, 'read');
  const steps: {run?: string; env?: Record<string, string>; uses?: string}[] = deploy.steps;
  const guard = steps.findIndex(step => step.run?.includes('verify-release.js'));
  const deployStep = steps.findIndex(step => step.run?.includes('forge deploy'));
  assert.ok(guard >= 0 && deployStep > guard);
  assert.match(steps[deployStep].run!, /forge lint[\s\S]*forge deploy --non-interactive --environment/);
  assert.doesNotMatch(steps[deployStep].run!, /--no-verify/);
  assert.deepEqual(steps.filter(step => step.env?.FORGE_API_TOKEN), [steps[deployStep]]);
  for (const step of steps) if (step.uses) assert.match(step.uses, /@[a-f0-9]{40}$/);
});
