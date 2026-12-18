// Repeatable local unit tests for the nine-run rehearsal and 30-second steering scorers.
// Uses only built-in node:test and node:assert/strict with synthetic, non-private fixtures.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ATTEMPTS_PER_PROVIDER,
  EXPECTED_PROVIDERS_COUNT,
  STEERING_TARGET_MS,
  TOTAL_REHEARSAL_RUNS,
  evaluateRehearsalAttempt,
  evaluateSteeringResponse,
  recordRehearsalAttempt,
  scoreRehearsal,
  scoreSteeringTest,
  type RehearsalAttempt,
  type SteeringResponse,
} from '../scripts/rehearsal';

const PROVIDERS = Object.freeze(['Provider A', 'Provider B', 'Provider C'] as const);
const ACTIVE_AGENTS = Object.freeze(['Agent One', 'Agent Two', 'Agent Three'] as const);

test('rehearsal: scores complete nine-run rehearsal per provider with no credit for aided passes', () => {
  assert.equal(EXPECTED_PROVIDERS_COUNT, 3);
  assert.equal(ATTEMPTS_PER_PROVIDER, 3);
  assert.equal(TOTAL_REHEARSAL_RUNS, 9);

  // Supply attempts out of order and frozen to verify deterministic sorting and purity.
  const attempts: readonly RehearsalAttempt[] = Object.freeze([
    Object.freeze({
      provider: 'Provider A',
      attempt: 3,
      retrievedCorrectly: true,
      nextStepCorrect: true,
      neededHelp: false,
    }),
    Object.freeze({
      provider: 'Provider A',
      attempt: 1,
      retrievedCorrectly: true,
      nextStepCorrect: true,
      neededHelp: false,
    }),
    Object.freeze({
      provider: 'Provider A',
      attempt: 2,
      retrievedCorrectly: true,
      nextStepCorrect: true,
      neededHelp: false,
    }),
    Object.freeze({
      provider: 'Provider B',
      attempt: 1,
      retrievedCorrectly: true,
      nextStepCorrect: true,
      neededHelp: false,
    }),
    Object.freeze({
      provider: 'Provider B',
      attempt: 2,
      retrievedCorrectly: true,
      nextStepCorrect: true,
      neededHelp: true, // aided pass must receive zero credit
    }),
    Object.freeze({
      provider: 'Provider B',
      attempt: 3,
      retrievedCorrectly: false,
      nextStepCorrect: true,
      neededHelp: false,
    }),
    Object.freeze({
      provider: 'Provider C',
      attempt: 1,
      retrievedCorrectly: true,
      nextStepCorrect: true,
      neededHelp: false,
    }),
    Object.freeze({
      provider: 'Provider C',
      attempt: 2,
      retrievedCorrectly: true,
      nextStepCorrect: false,
      neededHelp: false,
    }),
    Object.freeze({
      provider: 'Provider C',
      attempt: 3,
      retrievedCorrectly: false,
      nextStepCorrect: false,
      neededHelp: true,
    }),
  ]);

  const report = scoreRehearsal(PROVIDERS, attempts);

  assert.deepEqual(report.expectedProviders, ['Provider A', 'Provider B', 'Provider C']);
  assert.equal(report.expectedRuns, 9);
  assert.equal(report.completedRuns, 9);
  assert.equal(report.missingRuns, 0);
  assert.equal(report.unaidedPasses, 5);
  assert.equal(report.aidedRuns, 1);
  assert.equal(report.misses, 3);
  assert.equal(report.ignoredRetests, 0);
  assert.equal(report.complete, true);
  assert.equal(report.status, 'complete');
  assert.equal(report.providers.length, 3);

  const [a, b, c] = report.providers;

  assert.equal(a.provider, 'Provider A');
  assert.equal(a.completedRuns, 3);
  assert.deepEqual(a.missingAttempts, []);
  assert.equal(a.unaidedPasses, 3);
  assert.equal(a.aidedRuns, 0);
  assert.equal(a.misses, 0);
  assert.equal(a.status, 'complete');
  assert.deepEqual(
    a.attempts.map((item) => item.attempt),
    [1, 2, 3]
  );

  assert.equal(b.provider, 'Provider B');
  assert.equal(b.unaidedPasses, 1);
  assert.equal(b.aidedRuns, 1);
  assert.equal(b.misses, 1);
  assert.equal(b.attempts[1].passed, false);
  assert.equal(b.attempts[1].outcome, 'aided');
  assert.equal(b.attempts[2].passed, false);
  assert.equal(b.attempts[2].outcome, 'miss');

  assert.equal(c.provider, 'Provider C');
  assert.equal(c.unaidedPasses, 1);
  assert.equal(c.aidedRuns, 0);
  assert.equal(c.misses, 2);
  assert.equal(c.attempts[1].outcome, 'miss');
  assert.equal(c.attempts[2].outcome, 'miss');
  assert.equal(c.attempts[2].neededHelp, true);
});

test('rehearsal: reports missing trials as incomplete overall and per provider', () => {
  const emptyReport = scoreRehearsal(PROVIDERS, []);
  assert.equal(emptyReport.complete, false);
  assert.equal(emptyReport.status, 'incomplete');
  assert.equal(emptyReport.completedRuns, 0);
  assert.equal(emptyReport.missingRuns, 9);
  assert.equal(emptyReport.unaidedPasses, 0);
  assert.deepEqual(
    emptyReport.providers.map((item) => item.missingAttempts),
    [
      [1, 2, 3],
      [1, 2, 3],
      [1, 2, 3],
    ]
  );

  const partialAttempts: RehearsalAttempt[] = [
    { provider: 'Provider A', attempt: 1, retrievedCorrectly: true, nextStepCorrect: true, neededHelp: false },
    { provider: 'Provider A', attempt: 2, retrievedCorrectly: true, nextStepCorrect: true, neededHelp: false },
    { provider: 'Provider A', attempt: 3, retrievedCorrectly: true, nextStepCorrect: true, neededHelp: false },
    { provider: 'Provider B', attempt: 1, retrievedCorrectly: true, nextStepCorrect: true, neededHelp: false },
    { provider: 'Provider B', attempt: 3, retrievedCorrectly: false, nextStepCorrect: true, neededHelp: false },
  ];

  const partialReport = scoreRehearsal(PROVIDERS, partialAttempts);
  assert.equal(partialReport.complete, false);
  assert.equal(partialReport.status, 'incomplete');
  assert.equal(partialReport.completedRuns, 5);
  assert.equal(partialReport.missingRuns, 4);
  assert.equal(partialReport.unaidedPasses, 4);

  const [a, b, c] = partialReport.providers;
  assert.equal(a.status, 'complete');
  assert.deepEqual(a.missingAttempts, []);

  assert.equal(b.status, 'incomplete');
  assert.equal(b.completedRuns, 2);
  assert.deepEqual(b.missingAttempts, [2]);

  assert.equal(c.status, 'incomplete');
  assert.equal(c.completedRuns, 0);
  assert.deepEqual(c.missingAttempts, [1, 2, 3]);
});

test('rehearsal: prevents retests from overwriting misses or filling missing first attempts', () => {
  const missedFirstAttempt: RehearsalAttempt = {
    provider: 'Provider A',
    attempt: 1,
    retrievedCorrectly: false,
    nextStepCorrect: false,
    neededHelp: false,
  };
  const passingDuplicateAttempt: RehearsalAttempt = {
    provider: 'Provider A',
    attempt: 1,
    retrievedCorrectly: true,
    nextStepCorrect: true,
    neededHelp: false,
  };

  // Duplicate fresh attempt trying to replace a miss must be rejected.
  assert.throws(
    () => scoreRehearsal(PROVIDERS, [missedFirstAttempt, passingDuplicateAttempt]),
    /Duplicate attempt 1/
  );

  // Immutable log helper must refuse overwriting a recorded miss and must refuse retests.
  const initialLog = Object.freeze([missedFirstAttempt]);
  assert.throws(
    () => recordRehearsalAttempt(initialLog, passingDuplicateAttempt),
    /already recorded and cannot be overwritten/
  );
  assert.throws(
    () => recordRehearsalAttempt(initialLog, { ...passingDuplicateAttempt, attempt: 2, isRetest: true }),
    /Retests cannot be recorded/
  );

  const appendedLog = recordRehearsalAttempt(initialLog, {
    provider: 'Provider A',
    attempt: 2,
    retrievedCorrectly: true,
    nextStepCorrect: true,
    neededHelp: false,
  });
  assert.equal(initialLog.length, 1);
  assert.equal(appendedLog.length, 2);

  // Explicitly flagged retests must never overwrite a miss and must never fill an empty slot.
  const reportWithRetests = scoreRehearsal(PROVIDERS, [
    missedFirstAttempt,
    { ...passingDuplicateAttempt, isRetest: true },
    {
      provider: 'Provider A',
      attempt: 2,
      retrievedCorrectly: true,
      nextStepCorrect: true,
      neededHelp: false,
      isRetest: true,
    },
  ]);

  const providerA = reportWithRetests.providers[0];
  assert.equal(providerA.completedRuns, 1);
  assert.deepEqual(providerA.missingAttempts, [2, 3]);
  assert.equal(providerA.unaidedPasses, 0);
  assert.equal(providerA.misses, 1);
  assert.equal(providerA.ignoredRetests, 2);
  assert.equal(providerA.status, 'incomplete');
  assert.equal(providerA.attempts[0].outcome, 'miss');
  assert.equal(reportWithRetests.ignoredRetests, 2);

  // Direct single-attempt evaluation also rejects retest entries.
  assert.throws(
    () => evaluateRehearsalAttempt({ ...passingDuplicateAttempt, isRetest: true }),
    /Retests cannot be scored/
  );
});

test('rehearsal: rejects invalid providers, unknown providers, duplicates, and malformed inputs', () => {
  assert.throws(() => scoreRehearsal(['Provider A', 'Provider B'], []), /exactly 3 distinct names/);
  assert.throws(
    () => scoreRehearsal(['Provider A', 'Provider B', 'Provider C', 'Provider D'], []),
    /exactly 3 distinct names/
  );
  assert.throws(
    () => scoreRehearsal(['Provider A', 'provider a', 'Provider B'], []),
    /Duplicate entry/
  );
  assert.throws(() => scoreRehearsal(['Provider A', '   ', 'Provider B'], []), /non-empty string/);

  // Unknown provider in attempt.
  assert.throws(
    () =>
      scoreRehearsal(PROVIDERS, [
        {
          provider: 'Provider Z',
          attempt: 1,
          retrievedCorrectly: true,
          nextStepCorrect: true,
          neededHelp: false,
        },
      ]),
    /Unknown provider/
  );

  // Case-variant duplicate attempt for same provider slot.
  assert.throws(
    () =>
      scoreRehearsal(PROVIDERS, [
        {
          provider: 'Provider A',
          attempt: 2,
          retrievedCorrectly: true,
          nextStepCorrect: true,
          neededHelp: false,
        },
        {
          provider: '  provider a ',
          attempt: 2,
          retrievedCorrectly: false,
          nextStepCorrect: false,
          neededHelp: false,
        },
      ]),
    /Duplicate attempt 2/
  );

  // Out-of-range and non-integer attempt numbers.
  for (const badAttempt of [0, 4, -1, 1.5, Number.NaN]) {
    assert.throws(
      () =>
        evaluateRehearsalAttempt({
          provider: 'Provider A',
          attempt: badAttempt,
          retrievedCorrectly: true,
          nextStepCorrect: true,
          neededHelp: false,
        }),
      /integer between 1 and 3/
    );
  }

  // Non-boolean flags and non-object inputs.
  assert.throws(
    () =>
      evaluateRehearsalAttempt({
        provider: 'Provider A',
        attempt: 1,
        retrievedCorrectly: 1 as unknown as boolean,
        nextStepCorrect: true,
        neededHelp: false,
      }),
    /must be a boolean/
  );
  assert.throws(
    () =>
      evaluateRehearsalAttempt({
        provider: 'Provider A',
        attempt: 1,
        retrievedCorrectly: true,
        nextStepCorrect: true,
        neededHelp: 'false' as unknown as boolean,
      }),
    /must be a boolean/
  );
  assert.throws(
    () => scoreRehearsal(PROVIDERS, [null as unknown as RehearsalAttempt]),
    /must be an object/
  );
});

test('steering: passes at exact 30000ms boundary and fails at 30001ms', () => {
  assert.equal(STEERING_TARGET_MS, 30_000);

  const onTimeResponses: readonly SteeringResponse[] = Object.freeze([
    Object.freeze({
      agent: 'Agent One',
      elapsedMs: 0,
      acknowledgedVersion: 2,
      nextActionAppropriate: true,
      usedHint: false,
    }),
    Object.freeze({
      agent: 'Agent Two',
      elapsedMs: 14_500,
      acknowledgedVersion: 2,
      nextActionAppropriate: true,
      usedHint: false,
    }),
    Object.freeze({
      agent: 'Agent Three',
      elapsedMs: 30_000,
      acknowledgedVersion: 2,
      nextActionAppropriate: true,
      usedHint: false,
    }),
  ]);

  const passingReport = scoreSteeringTest(ACTIVE_AGENTS, 2, onTimeResponses);
  assert.equal(passingReport.expectedVersion, 2);
  assert.equal(passingReport.targetMs, 30_000);
  assert.equal(passingReport.expectedAgents, 3);
  assert.equal(passingReport.respondedAgents, 3);
  assert.equal(passingReport.passedAgents, 3);
  assert.equal(passingReport.failedAgents, 0);
  assert.deepEqual(passingReport.missingAgents, []);
  assert.equal(passingReport.maxElapsedMs, 30_000);
  assert.equal(passingReport.complete, true);
  assert.equal(passingReport.passed, true);
  assert.equal(passingReport.agents[2].withinTarget, true);
  assert.deepEqual(passingReport.agents[2].reasons, []);

  // 1 ms past the 30-second target must fail.
  const lateReport = scoreSteeringTest(ACTIVE_AGENTS, 2, [
    onTimeResponses[0],
    onTimeResponses[1],
    {
      agent: 'Agent Three',
      elapsedMs: 30_001,
      acknowledgedVersion: 2,
      nextActionAppropriate: true,
      usedHint: false,
    },
  ]);

  assert.equal(lateReport.complete, true);
  assert.equal(lateReport.passed, false);
  assert.equal(lateReport.passedAgents, 2);
  assert.equal(lateReport.failedAgents, 1);
  assert.equal(lateReport.maxElapsedMs, 30_001);
  assert.equal(lateReport.agents[2].withinTarget, false);
  assert.equal(lateReport.agents[2].passed, false);
  assert.deepEqual(lateReport.agents[2].reasons, ['late']);
});

test('steering: rejects negative times, non-finite times, duplicates, and invalid steering inputs', () => {
  for (const badElapsed of [-1, -0.001, -30_000, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(
      () =>
        evaluateSteeringResponse(
          {
            agent: 'Agent One',
            elapsedMs: badElapsed,
            acknowledgedVersion: 2,
            nextActionAppropriate: true,
            usedHint: false,
          },
          2
        ),
      /finite non-negative number/
    );
    assert.throws(
      () =>
        scoreSteeringTest(ACTIVE_AGENTS, 2, [
          {
            agent: 'Agent One',
            elapsedMs: badElapsed,
            acknowledgedVersion: 2,
            nextActionAppropriate: true,
            usedHint: false,
          },
        ]),
      /finite non-negative number/
    );
  }

  // Invalid expectedVersion, acknowledgedVersion, targetMs, and activeAgents lists.
  assert.throws(() => scoreSteeringTest([], 2, []), /at least one name/);
  assert.throws(() => scoreSteeringTest(['Agent One', 'agent one'], 2, []), /Duplicate entry/);
  assert.throws(() => scoreSteeringTest(['   '], 2, []), /non-empty string/);
  assert.throws(() => scoreSteeringTest(ACTIVE_AGENTS, 0, []), /positive integer/);
  assert.throws(() => scoreSteeringTest(ACTIVE_AGENTS, -1, []), /positive integer/);
  assert.throws(() => scoreSteeringTest(ACTIVE_AGENTS, 2, [], 0), /positive finite number/);
  assert.throws(() => scoreSteeringTest(ACTIVE_AGENTS, 2, [], -100), /positive finite number/);

  assert.throws(
    () =>
      evaluateSteeringResponse(
        {
          agent: 'Agent One',
          elapsedMs: 1000,
          acknowledgedVersion: -1,
          nextActionAppropriate: true,
          usedHint: false,
        },
        2
      ),
    /non-negative integer/
  );

  // Unknown agent and duplicate response for the same agent.
  assert.throws(
    () =>
      scoreSteeringTest(ACTIVE_AGENTS, 2, [
        {
          agent: 'Unknown Agent',
          elapsedMs: 1000,
          acknowledgedVersion: 2,
          nextActionAppropriate: true,
          usedHint: false,
        },
      ]),
    /Unknown active agent/
  );
  assert.throws(
    () =>
      scoreSteeringTest(ACTIVE_AGENTS, 2, [
        {
          agent: 'Agent One',
          elapsedMs: 1000,
          acknowledgedVersion: 2,
          nextActionAppropriate: true,
          usedHint: false,
        },
        {
          agent: 'agent one',
          elapsedMs: 2000,
          acknowledgedVersion: 2,
          nextActionAppropriate: true,
          usedHint: false,
        },
      ]),
    /Duplicate steering response/
  );

  // Non-boolean flags rejected.
  assert.throws(
    () =>
      evaluateSteeringResponse(
        {
          agent: 'Agent One',
          elapsedMs: 1000,
          acknowledgedVersion: 2,
          nextActionAppropriate: true,
          usedHint: null as unknown as boolean,
        },
        2
      ),
    /must be a boolean/
  );
});

test('steering: fails when any named active client is missing a response', () => {
  const partialReport = scoreSteeringTest(ACTIVE_AGENTS, 3, [
    {
      agent: 'Agent One',
      elapsedMs: 4_000,
      acknowledgedVersion: 3,
      nextActionAppropriate: true,
      usedHint: false,
    },
    {
      agent: 'Agent Two',
      elapsedMs: 9_000,
      acknowledgedVersion: 3,
      nextActionAppropriate: true,
      usedHint: false,
    },
  ]);

  assert.equal(partialReport.complete, false);
  assert.equal(partialReport.passed, false);
  assert.equal(partialReport.respondedAgents, 2);
  assert.equal(partialReport.passedAgents, 2);
  assert.equal(partialReport.failedAgents, 1);
  assert.deepEqual(partialReport.missingAgents, ['Agent Three']);
  assert.equal(partialReport.maxElapsedMs, 9_000);

  const missingAgent = partialReport.agents[2];
  assert.equal(missingAgent.agent, 'Agent Three');
  assert.equal(missingAgent.responded, false);
  assert.equal(missingAgent.elapsedMs, null);
  assert.equal(missingAgent.acknowledgedVersion, null);
  assert.equal(missingAgent.passed, false);
  assert.deepEqual(missingAgent.reasons, ['missing']);

  // All clients missing.
  const noneReport = scoreSteeringTest(ACTIVE_AGENTS, 3, []);
  assert.equal(noneReport.respondedAgents, 0);
  assert.equal(noneReport.passedAgents, 0);
  assert.equal(noneReport.failedAgents, 3);
  assert.equal(noneReport.maxElapsedMs, null);
  assert.deepEqual(noneReport.missingAgents, ['Agent One', 'Agent Two', 'Agent Three']);
  assert.equal(noneReport.complete, false);
  assert.equal(noneReport.passed, false);
});

test('steering: fails assisted responses, wrong version, wrong next action, and combined failures', () => {
  const report = scoreSteeringTest(ACTIVE_AGENTS, 4, [
    {
      agent: 'Agent One',
      elapsedMs: 2_500,
      acknowledgedVersion: 4,
      nextActionAppropriate: true,
      usedHint: true, // assisted cannot pass
    },
    {
      agent: 'Agent Two',
      elapsedMs: 5_000,
      acknowledgedVersion: 3, // stale version cannot pass
      nextActionAppropriate: true,
      usedHint: false,
    },
    {
      agent: 'Agent Three',
      elapsedMs: 6_000,
      acknowledgedVersion: 4,
      nextActionAppropriate: false, // wrong next action cannot pass
      usedHint: false,
    },
  ]);

  assert.equal(report.complete, true);
  assert.equal(report.passed, false);
  assert.equal(report.passedAgents, 0);
  assert.equal(report.failedAgents, 3);

  assert.equal(report.agents[0].unaided, false);
  assert.deepEqual(report.agents[0].reasons, ['assisted']);

  assert.equal(report.agents[1].versionCorrect, false);
  assert.deepEqual(report.agents[1].reasons, ['wrong_version']);

  assert.equal(report.agents[2].nextActionAppropriate, false);
  assert.deepEqual(report.agents[2].reasons, ['wrong_next_action']);

  // Combined failure collects every distinct failure reason cleanly.
  const combined = evaluateSteeringResponse(
    {
      agent: 'Agent One',
      elapsedMs: 30_001,
      acknowledgedVersion: 0,
      nextActionAppropriate: false,
      usedHint: true,
    },
    4
  );
  assert.equal(combined.passed, false);
  assert.deepEqual(combined.reasons, ['late', 'wrong_version', 'wrong_next_action', 'assisted']);
});
