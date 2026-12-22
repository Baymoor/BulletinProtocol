// Shared write contract for MCP operations. The sender chooses
// one ID per intended action. Only a client preparing a NEW action may create
// an ID. A server generating one on receipt would lose track of retries.
import { createHash, randomUUID } from 'node:crypto';

export type WriteAction = 'post-handoff' | 'submit-result' | 'review-handoff' | 'create-task';
type Fields = Readonly<Record<string, string | number | boolean>>;

// Use a stable client operation ID where one exists. Otherwise generate a
// UUID once and keep it alongside the outgoing message until confirmation.
export function newSubmissionId(operationId: string = randomUUID()): string {
  if (!validId(operationId)) throw new TypeError('Invalid submission ID');
  return operationId;
}

function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(id);
}

export interface SubmissionKey {
  accountId: string;
  issueKey: string;
  submissionId: string;
}

export interface Submission extends SubmissionKey {
  fingerprint: string;
}

// Call after checking Jira access. Derive accountId and issueKey from Forge
// and Jira. Do not copy identity or access privileges from model input.
// Include every validated action field in the fingerprint, even the target,
// direction version and references. A changed field means changed work.
export function prepareSubmission(
  caller: Pick<SubmissionKey, 'accountId' | 'issueKey'>,
  action: WriteAction,
  submissionId: unknown,
  fields: Fields,
) {
  if (!caller.accountId.trim() || !caller.issueKey.trim()) {
    return { ok: false, error: 'ACCESS_DENIED' } as const;
  }
  if (!validId(submissionId)) {
    return {
      ok: false, error: 'INVALID_INPUT',
      message: 'Supply submissionId before sending. Keep the same ID when retrying the same action.',
    } as const;
  }
  const entries = Object.keys(fields).sort().map(key => [key, fields[key]]);
  // MCP inputs here are flat. Reject values that JSON can silently drop or
  // collapse to null, so two different requests cannot compare equal.
  if (entries.some(([, value]) => typeof value !== 'string' && typeof value !== 'boolean'
    && !Number.isFinite(value))) {
    return { ok: false, error: 'INVALID_INPUT', message: 'Expected flat action fields.' } as const;
  }
  const fingerprint = createHash('sha256').update(JSON.stringify([action, entries])).digest('hex');
  const submission: Submission = {
    accountId: caller.accountId, issueKey: caller.issueKey, submissionId, fingerprint,
  };
  return { ok: true, submission } as const;
}

// Apply this only to a row found by the scoped key. The storage adapter
// needs a unique constraint on that key. If two inserts race, read the
// winning row and apply this rule instead of inserting a second message.
export function replaySubmission(
  incoming: Submission,
  stored: Submission & { recordId: number; published: boolean },
) {
  if (incoming.accountId !== stored.accountId || incoming.issueKey !== stored.issueKey
    || incoming.submissionId !== stored.submissionId) {
    return { ok: false, error: 'ACCESS_DENIED' } as const;
  }
  if (incoming.fingerprint !== stored.fingerprint) {
    return {
      ok: false, error: 'SUBMISSION_CONFLICT',
      message: 'The original submission was preserved. Use a new ID for different work.',
    } as const;
  }
  // Never present a partially stored submission as delivered. To resume,
  // the writer must recheck the active direction before publication.
  return {
    ok: true, disposition: stored.published ? 'replay' : 'resume', recordId: stored.recordId,
  } as const;
}
