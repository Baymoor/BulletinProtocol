// Pure scoring functions for a nine-run multi-provider rehearsal and a 30-second steering test.
// Zero external dependencies, zero I/O, and zero mutation of caller inputs.

export const EXPECTED_PROVIDERS_COUNT = 3;
export const ATTEMPTS_PER_PROVIDER = 3;
export const TOTAL_REHEARSAL_RUNS = EXPECTED_PROVIDERS_COUNT * ATTEMPTS_PER_PROVIDER;
export const STEERING_TARGET_MS = 30_000;

export type AttemptNumber = 1 | 2 | 3;
export type RehearsalAttemptOutcome = 'pass' | 'aided' | 'miss';
export type RehearsalStatus = 'complete' | 'incomplete';

export interface RehearsalAttempt {
  provider: string;
  attempt: number;
  retrievedCorrectly: boolean;
  nextStepCorrect: boolean;
  neededHelp: boolean;
  /** Optional marker for a follow-up retest; retests never count or overwrite misses. */
  isRetest?: boolean;
}

export interface ScoredRehearsalAttempt {
  provider: string;
  attempt: AttemptNumber;
  retrievedCorrectly: boolean;
  nextStepCorrect: boolean;
  neededHelp: boolean;
  passed: boolean;
  outcome: RehearsalAttemptOutcome;
}

export interface ProviderRehearsalResult {
  provider: string;
  expectedRuns: number;
  completedRuns: number;
  missingAttempts: AttemptNumber[];
  unaidedPasses: number;
  aidedRuns: number;
  misses: number;
  ignoredRetests: number;
  status: RehearsalStatus;
  attempts: ScoredRehearsalAttempt[];
}

export interface RehearsalReport {
  expectedProviders: string[];
  expectedRuns: number;
  completedRuns: number;
  missingRuns: number;
  unaidedPasses: number;
  aidedRuns: number;
  misses: number;
  ignoredRetests: number;
  complete: boolean;
  status: RehearsalStatus;
  providers: ProviderRehearsalResult[];
}

export interface SteeringResponse {
  agent: string;
  elapsedMs: number;
  acknowledgedVersion: number;
  nextActionAppropriate: boolean;
  usedHint: boolean;
}

export type SteeringFailureReason =
  | 'missing'
  | 'late'
  | 'wrong_version'
  | 'wrong_next_action'
  | 'assisted';

export interface AgentSteeringResult {
  agent: string;
  responded: boolean;
  elapsedMs: number | null;
  acknowledgedVersion: number | null;
  withinTarget: boolean;
  versionCorrect: boolean;
  nextActionAppropriate: boolean;
  unaided: boolean;
  passed: boolean;
  reasons: SteeringFailureReason[];
}

export interface SteeringReport {
  expectedVersion: number;
  targetMs: number;
  expectedAgents: number;
  respondedAgents: number;
  passedAgents: number;
  failedAgents: number;
  missingAgents: string[];
  maxElapsedMs: number | null;
  complete: boolean;
  passed: boolean;
  agents: AgentSteeringResult[];
}

// ---------- internal validation helpers ----------

function normalizeName(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${fieldName} must be a non-empty string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${fieldName} must be a non-empty string.`);
  }
  return trimmed;
}

function toLookupKey(name: string): string {
  return name.trim().toLowerCase();
}

function assertBoolean(value: unknown, fieldName: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`${fieldName} must be a boolean.`);
  }
  return value;
}

function assertRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function assertAttemptNumber(value: unknown): AttemptNumber {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > ATTEMPTS_PER_PROVIDER
  ) {
    throw new Error(`attempt must be an integer between 1 and ${ATTEMPTS_PER_PROVIDER}.`);
  }
  return value as AttemptNumber;
}

function parseDistinctNames(
  names: unknown,
  label: string,
  exactCount?: number
): { canonical: string[]; keyToCanonical: Map<string, string> } {
  if (!Array.isArray(names)) {
    throw new Error(`${label} must be an array of distinct names.`);
  }
  if (exactCount !== undefined && names.length !== exactCount) {
    throw new Error(`${label} must contain exactly ${exactCount} distinct names.`);
  }
  if (names.length === 0) {
    throw new Error(`${label} must contain at least one name.`);
  }

  const canonical: string[] = [];
  const keyToCanonical = new Map<string, string>();
  for (let i = 0; i < names.length; i += 1) {
    const clean = normalizeName(names[i], `${label}[${i}]`);
    const key = toLookupKey(clean);
    if (keyToCanonical.has(key)) {
      throw new Error(`Duplicate entry "${clean}" in ${label}.`);
    }
    keyToCanonical.set(key, clean);
    canonical.push(clean);
  }

  return { canonical, keyToCanonical };
}

function validateRehearsalAttemptShape(
  input: unknown,
  label: string
): {
  provider: string;
  attempt: AttemptNumber;
  retrievedCorrectly: boolean;
  nextStepCorrect: boolean;
  neededHelp: boolean;
  isRetest: boolean;
} {
  const raw = assertRecord(input, label);
  const provider = normalizeName(raw.provider, `${label}.provider`);
  const attempt = assertAttemptNumber(raw.attempt);
  const retrievedCorrectly = assertBoolean(raw.retrievedCorrectly, `${label}.retrievedCorrectly`);
  const nextStepCorrect = assertBoolean(raw.nextStepCorrect, `${label}.nextStepCorrect`);
  const neededHelp = assertBoolean(raw.neededHelp, `${label}.neededHelp`);
  const isRetest =
    raw.isRetest === undefined ? false : assertBoolean(raw.isRetest, `${label}.isRetest`);

  return {
    provider,
    attempt,
    retrievedCorrectly,
    nextStepCorrect,
    neededHelp,
    isRetest,
  };
}

// ---------- nine-run rehearsal scoring ----------

// Score one fresh rehearsal attempt. Aided passes receive no credit.
export function evaluateRehearsalAttempt(input: RehearsalAttempt): ScoredRehearsalAttempt {
  const clean = validateRehearsalAttemptShape(input, 'attempt');
  if (clean.isRetest) {
    throw new Error('Retests cannot be scored as fresh first attempts.');
  }

  const contentCorrect = clean.retrievedCorrectly && clean.nextStepCorrect;
  const passed = contentCorrect && !clean.neededHelp;
  const outcome: RehearsalAttemptOutcome = passed
    ? 'pass'
    : contentCorrect && clean.neededHelp
      ? 'aided'
      : 'miss';

  return {
    provider: clean.provider,
    attempt: clean.attempt,
    retrievedCorrectly: clean.retrievedCorrectly,
    nextStepCorrect: clean.nextStepCorrect,
    neededHelp: clean.neededHelp,
    passed,
    outcome,
  };
}

// Pure append helper for first-attempt logs: refuses retests and refuses overwriting an existing slot.
export function recordRehearsalAttempt(
  attempts: readonly RehearsalAttempt[],
  nextAttempt: RehearsalAttempt
): RehearsalAttempt[] {
  if (!Array.isArray(attempts)) {
    throw new Error('attempts must be an array.');
  }

  const cleanNext = validateRehearsalAttemptShape(nextAttempt, 'nextAttempt');
  if (cleanNext.isRetest) {
    throw new Error('Retests cannot be recorded as fresh first attempts.');
  }

  const nextProviderKey = toLookupKey(cleanNext.provider);
  for (let i = 0; i < attempts.length; i += 1) {
    const existing = validateRehearsalAttemptShape(attempts[i], `attempts[${i}]`);
    if (
      !existing.isRetest &&
      toLookupKey(existing.provider) === nextProviderKey &&
      existing.attempt === cleanNext.attempt
    ) {
      throw new Error(
        `Attempt ${cleanNext.attempt} for provider "${cleanNext.provider}" is already recorded and cannot be overwritten.`
      );
    }
  }

  return [
    ...attempts,
    {
      provider: cleanNext.provider,
      attempt: cleanNext.attempt,
      retrievedCorrectly: cleanNext.retrievedCorrectly,
      nextStepCorrect: cleanNext.nextStepCorrect,
      neededHelp: cleanNext.neededHelp,
    },
  ];
}

// Score a nine-run rehearsal across three named distinct providers (three fresh first attempts each).
export function scoreRehearsal(
  expectedProviders: readonly string[],
  attempts: readonly RehearsalAttempt[]
): RehearsalReport {
  const { canonical, keyToCanonical } = parseDistinctNames(
    expectedProviders,
    'expectedProviders',
    EXPECTED_PROVIDERS_COUNT
  );

  if (!Array.isArray(attempts)) {
    throw new Error('attempts must be an array.');
  }

  const byProvider = new Map<string, Map<AttemptNumber, ScoredRehearsalAttempt>>();
  const retestsByProvider = new Map<string, number>();
  for (const name of canonical) {
    byProvider.set(name, new Map<AttemptNumber, ScoredRehearsalAttempt>());
    retestsByProvider.set(name, 0);
  }

  for (let i = 0; i < attempts.length; i += 1) {
    const clean = validateRehearsalAttemptShape(attempts[i], `attempts[${i}]`);
    const canonicalProvider = keyToCanonical.get(toLookupKey(clean.provider));
    if (!canonicalProvider) {
      throw new Error(`Unknown provider "${clean.provider}" in attempts[${i}].`);
    }

    // Retests are tracked separately and never overwrite misses or fill missing first-attempt slots.
    if (clean.isRetest) {
      retestsByProvider.set(canonicalProvider, (retestsByProvider.get(canonicalProvider) ?? 0) + 1);
      continue;
    }

    const providerSlots = byProvider.get(canonicalProvider)!;
    if (providerSlots.has(clean.attempt)) {
      throw new Error(
        `Duplicate attempt ${clean.attempt} for provider "${canonicalProvider}". Retests cannot overwrite recorded first attempts.`
      );
    }

    providerSlots.set(
      clean.attempt,
      evaluateRehearsalAttempt({
        provider: canonicalProvider,
        attempt: clean.attempt,
        retrievedCorrectly: clean.retrievedCorrectly,
        nextStepCorrect: clean.nextStepCorrect,
        neededHelp: clean.neededHelp,
      })
    );
  }

  const providerResults: ProviderRehearsalResult[] = [];
  let totalCompleted = 0;
  let totalUnaidedPasses = 0;
  let totalAidedRuns = 0;
  let totalMisses = 0;
  let totalIgnoredRetests = 0;

  const expectedSlotNumbers: AttemptNumber[] = [1, 2, 3];

  for (const providerName of canonical) {
    const slots = byProvider.get(providerName)!;
    const scoredAttempts: ScoredRehearsalAttempt[] = [];
    const missingAttempts: AttemptNumber[] = [];
    let unaidedPasses = 0;
    let aidedRuns = 0;
    let misses = 0;

    for (const slot of expectedSlotNumbers) {
      const scored = slots.get(slot);
      if (!scored) {
        missingAttempts.push(slot);
        continue;
      }
      scoredAttempts.push(scored);
      if (scored.outcome === 'pass') unaidedPasses += 1;
      else if (scored.outcome === 'aided') aidedRuns += 1;
      else misses += 1;
    }

    const completedRuns = scoredAttempts.length;
    const ignoredRetests = retestsByProvider.get(providerName) ?? 0;
    const status: RehearsalStatus =
      completedRuns === ATTEMPTS_PER_PROVIDER ? 'complete' : 'incomplete';

    providerResults.push({
      provider: providerName,
      expectedRuns: ATTEMPTS_PER_PROVIDER,
      completedRuns,
      missingAttempts,
      unaidedPasses,
      aidedRuns,
      misses,
      ignoredRetests,
      status,
      attempts: scoredAttempts,
    });

    totalCompleted += completedRuns;
    totalUnaidedPasses += unaidedPasses;
    totalAidedRuns += aidedRuns;
    totalMisses += misses;
    totalIgnoredRetests += ignoredRetests;
  }

  const complete = totalCompleted === TOTAL_REHEARSAL_RUNS;

  return {
    expectedProviders: [...canonical],
    expectedRuns: TOTAL_REHEARSAL_RUNS,
    completedRuns: totalCompleted,
    missingRuns: TOTAL_REHEARSAL_RUNS - totalCompleted,
    unaidedPasses: totalUnaidedPasses,
    aidedRuns: totalAidedRuns,
    misses: totalMisses,
    ignoredRetests: totalIgnoredRetests,
    complete,
    status: complete ? 'complete' : 'incomplete',
    providers: providerResults,
  };
}

// ---------- 30-second steering test scoring ----------

function assertExpectedVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error('expectedVersion must be a positive integer.');
  }
  return value;
}

function assertTargetMs(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error('targetMs must be a positive finite number.');
  }
  return value;
}

function validateSteeringResponseShape(
  input: unknown,
  label: string
): {
  agent: string;
  elapsedMs: number;
  acknowledgedVersion: number;
  nextActionAppropriate: boolean;
  usedHint: boolean;
} {
  const raw = assertRecord(input, label);
  const agent = normalizeName(raw.agent, `${label}.agent`);

  if (typeof raw.elapsedMs !== 'number' || !Number.isFinite(raw.elapsedMs) || raw.elapsedMs < 0) {
    throw new Error(`${label}.elapsedMs must be a finite non-negative number.`);
  }
  const elapsedMs = raw.elapsedMs === 0 ? 0 : raw.elapsedMs;

  if (
    typeof raw.acknowledgedVersion !== 'number' ||
    !Number.isInteger(raw.acknowledgedVersion) ||
    raw.acknowledgedVersion < 0
  ) {
    throw new Error(`${label}.acknowledgedVersion must be a non-negative integer.`);
  }

  const nextActionAppropriate = assertBoolean(
    raw.nextActionAppropriate,
    `${label}.nextActionAppropriate`
  );
  const usedHint = assertBoolean(raw.usedHint, `${label}.usedHint`);

  return {
    agent,
    elapsedMs,
    acknowledgedVersion: raw.acknowledgedVersion,
    nextActionAppropriate,
    usedHint,
  };
}

// Score one active agent's steering acknowledgement against the version and timing target.
export function evaluateSteeringResponse(
  response: SteeringResponse,
  expectedVersion: number,
  targetMs: number = STEERING_TARGET_MS
): AgentSteeringResult {
  const validVersion = assertExpectedVersion(expectedVersion);
  const validTargetMs = assertTargetMs(targetMs);
  const clean = validateSteeringResponseShape(response, 'response');

  const withinTarget = clean.elapsedMs <= validTargetMs;
  const versionCorrect = clean.acknowledgedVersion === validVersion;
  const unaided = !clean.usedHint;

  const reasons: SteeringFailureReason[] = [];
  if (!withinTarget) reasons.push('late');
  if (!versionCorrect) reasons.push('wrong_version');
  if (!clean.nextActionAppropriate) reasons.push('wrong_next_action');
  if (!unaided) reasons.push('assisted');

  return {
    agent: clean.agent,
    responded: true,
    elapsedMs: clean.elapsedMs,
    acknowledgedVersion: clean.acknowledgedVersion,
    withinTarget,
    versionCorrect,
    nextActionAppropriate: clean.nextActionAppropriate,
    unaided,
    passed: reasons.length === 0,
    reasons,
  };
}

// Score a steering check requiring one timely, accurate, unaided acknowledgement per named active agent.
export function scoreSteeringTest(
  activeAgents: readonly string[],
  expectedVersion: number,
  responses: readonly SteeringResponse[],
  targetMs: number = STEERING_TARGET_MS
): SteeringReport {
  const { canonical, keyToCanonical } = parseDistinctNames(activeAgents, 'activeAgents');
  const validVersion = assertExpectedVersion(expectedVersion);
  const validTargetMs = assertTargetMs(targetMs);

  if (!Array.isArray(responses)) {
    throw new Error('responses must be an array.');
  }

  const resultsByAgent = new Map<string, AgentSteeringResult>();

  for (let i = 0; i < responses.length; i += 1) {
    const clean = validateSteeringResponseShape(responses[i], `responses[${i}]`);
    const canonicalAgent = keyToCanonical.get(toLookupKey(clean.agent));
    if (!canonicalAgent) {
      throw new Error(`Unknown active agent "${clean.agent}" in responses[${i}].`);
    }
    if (resultsByAgent.has(canonicalAgent)) {
      throw new Error(`Duplicate steering response for agent "${canonicalAgent}".`);
    }

    resultsByAgent.set(
      canonicalAgent,
      evaluateSteeringResponse(
        {
          agent: canonicalAgent,
          elapsedMs: clean.elapsedMs,
          acknowledgedVersion: clean.acknowledgedVersion,
          nextActionAppropriate: clean.nextActionAppropriate,
          usedHint: clean.usedHint,
        },
        validVersion,
        validTargetMs
      )
    );
  }

  const agents: AgentSteeringResult[] = [];
  const missingAgents: string[] = [];
  let respondedAgents = 0;
  let passedAgents = 0;
  let maxElapsedMs: number | null = null;

  for (const agentName of canonical) {
    const evaluated = resultsByAgent.get(agentName);
    if (!evaluated) {
      missingAgents.push(agentName);
      agents.push({
        agent: agentName,
        responded: false,
        elapsedMs: null,
        acknowledgedVersion: null,
        withinTarget: false,
        versionCorrect: false,
        nextActionAppropriate: false,
        unaided: false,
        passed: false,
        reasons: ['missing'],
      });
      continue;
    }

    respondedAgents += 1;
    if (evaluated.passed) passedAgents += 1;
    if (evaluated.elapsedMs !== null) {
      maxElapsedMs = maxElapsedMs === null ? evaluated.elapsedMs : Math.max(maxElapsedMs, evaluated.elapsedMs);
    }
    agents.push(evaluated);
  }

  const complete = missingAgents.length === 0;
  const passed = complete && passedAgents === canonical.length;

  return {
    expectedVersion: validVersion,
    targetMs: validTargetMs,
    expectedAgents: canonical.length,
    respondedAgents,
    passedAgents,
    failedAgents: canonical.length - passedAgents,
    missingAgents,
    maxElapsedMs,
    complete,
    passed,
    agents,
  };
}
