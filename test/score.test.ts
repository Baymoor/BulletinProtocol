import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scoreObservations } from '../scripts/score';

const providers = ['One', 'Two', 'Three'];
const attempts = providers.flatMap(provider => [1, 2, 3].map(attempt => ({
  provider, attempt, retrievedCorrectly: true, nextStepCorrect: true, neededHelp: false,
})));
const steering = {
  activeAgents: ['Reader'], expectedVersion: 2,
  responses: [{ agent: 'Reader', acknowledgedVersion: 2, elapsedMs: 30000, nextActionAppropriate: true, usedHint: false }],
};
const build = 'synthetic local fixture';

test('Report: nine correct first attempts and a timely acknowledgement pass', () => {
  const result = scoreObservations(JSON.stringify({ build, rehearsal: { providers, attempts }, steering }));
  assert.ok(result.passed);
  assert.match(result.report, /Three: 3\/3 unaided/);
  assert.match(result.report, /30000 ms: PASS/);
});

test('Report: a complete set still fails on the wrong next action, even after a successful retry', () => {
  const observed = [{ ...attempts[0], nextStepCorrect: false }, ...attempts.slice(1), { ...attempts[0], isRetest: true }];
  const result = scoreObservations(JSON.stringify({ build, rehearsal: { providers, attempts: observed }, steering }));
  assert.equal(result.passed, false);
  assert.match(result.report, /Handoffs: FAIL/);
  assert.match(result.report, /Attempt 1: next action/);
  assert.match(result.report, /1 retests excluded/);
});

test('Report: missing attempts and a missing acknowledgement stay visible', () => {
  const result = scoreObservations(JSON.stringify({
    build, rehearsal: { providers, attempts: [] }, steering: { ...steering, responses: [] },
  }));
  assert.equal(result.passed, false);
  assert.match(result.report, /INCOMPLETE/);
  assert.match(result.report, /no acknowledgement/);
  assert.throws(() => scoreObservations('{}'));
  assert.throws(() => scoreObservations(JSON.stringify({ steering })), /revision/);
});

test('Report: an invalid section cannot disappear behind a successful one', () => {
  for (const invalid of [false, null, '', 0, []]) {
    assert.throws(() => scoreObservations(JSON.stringify({
      build, rehearsal: { providers, attempts }, steering: invalid,
    })), /Invalid observation section/);
    assert.throws(() => scoreObservations(JSON.stringify({
      build, rehearsal: invalid, steering,
    })), /Invalid observation section/);
  }
});
