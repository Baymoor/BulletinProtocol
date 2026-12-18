import { readFileSync } from 'node:fs';
import { scoreRehearsal, scoreSteeringTest } from './rehearsal';

// Evaluate observations recorded by the reviewer. This command never talks
// to Jira or prompts a model. Its output cannot substitute for the live run.
export function scoreObservations(json: string) {
  const data = JSON.parse(json);
  if (!data || typeof data !== 'object' || (!data.rehearsal && !data.steering)) {
    throw new Error('Supply a rehearsal or a steering trial, or both.');
  }
  if (typeof data.build !== 'string' || !data.build.trim()) {
    throw new Error('Record the tested revision in build.');
  }
  for (const section of ['rehearsal', 'steering']) {
    if (!Object.hasOwn(data, section)) continue;
    const value = data[section];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Invalid observation section: ' + section);
    }
  }
  const rehearsal = data.rehearsal && scoreRehearsal(data.rehearsal.providers, data.rehearsal.attempts);
  const steering = data.steering && scoreSteeringTest(
    data.steering.activeAgents, data.steering.expectedVersion, data.steering.responses,
  );
  const results: string[] = ['Tested revision: ' + data.build];
  let passed = true;
  if (rehearsal) {
    const ok = rehearsal.complete && rehearsal.unaidedPasses === rehearsal.expectedRuns;
    passed = passed && ok;
    results.push('Handoffs: ' + (!rehearsal.complete ? 'INCOMPLETE' : ok ? 'PASS' : 'FAIL'));
    for (const provider of rehearsal.providers) {
      results.push(`  ${provider.provider}: ${provider.unaidedPasses}/${provider.expectedRuns} unaided, ` +
        `${provider.missingAttempts.length} missing, ${provider.ignoredRetests} retests excluded`);
      for (const item of provider.attempts) {
        if (item.passed) continue;
        const issues = [];
        if (!item.retrievedCorrectly) issues.push('retrieval');
        if (!item.nextStepCorrect) issues.push('next action');
        if (item.neededHelp) issues.push('needed help');
        results.push(`    Attempt ${item.attempt}: ${issues.join(', ')}`);
      }
    }
  }
  if (steering) {
    passed = passed && steering.passed;
    results.push(`Steering within ${steering.targetMs} ms: ${steering.passed ? 'PASS' : 'FAIL'}`);
    for (const agent of steering.agents) {
      const timing = agent.elapsedMs === null ? 'no acknowledgement' : agent.elapsedMs + ' ms';
      results.push(`  ${agent.agent}: ${timing}, ${agent.passed ? 'pass' : agent.reasons.join(', ')}`);
    }
  }
  return { passed, report: results.join('\n') };
}

if (require.main === module) {
  try {
    const file = process.argv[2];
    if (!file) throw new Error('Usage: npm run rehearsal -- path/to/observations.json');
    const result = scoreObservations(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    console.log(result.report);
    if (!result.passed) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid input');
    process.exitCode = 2;
  }
}
