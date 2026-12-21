import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { newSubmissionId, prepareSubmission, replaySubmission } from '../src/submission';

const caller = { accountId: 'account-a', issueKey: 'DEMO-1' };
const fields = { toAi: 'gemini', summary: 'Check audio', directionVersion: 2, referenceUrls: 'https://example.org/a#L1' };
const id = newSubmissionId('event-45');

function prepare(key = id, data = fields) {
  const result = prepareSubmission(caller, 'post-handoff', key, data);
  assert.ok(result.ok);
  return result.submission;
}

test('A stable client operation ID works across retries and a fresh send gets a fresh ID', () => {
  assert.equal(newSubmissionId('event-45'), id);
  assert.notEqual(newSubmissionId(), newSubmissionId());
  assert.throws(() => newSubmissionId(' '), TypeError);
});

test('The server rejects a missing ID instead of inventing one after receipt', () => {
  for (const key of [undefined, null, 2, '', '  ', 'a b', 'x'.repeat(129)]) {
    const result = prepareSubmission(caller, 'post-handoff', key, fields);
    assert.ok(!result.ok && result.error === 'INVALID_INPUT');
  }
  for (const action of ['submit-result', 'review-handoff'] as const) {
    assert.equal(prepareSubmission(caller, action, undefined, fields).ok, false);
  }
  assert.equal(prepareSubmission(caller, 'post-handoff', id, { ...fields, directionVersion: NaN }).ok, false);
});

test('A lost confirmation replays one stored ID, including when input ordering changes', t => {
  // Isolate the intended storage rule from the deployed three-table schema.
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE submissions (
    id INTEGER PRIMARY KEY, actor TEXT NOT NULL, issue TEXT NOT NULL,
    client_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
    UNIQUE (actor, issue, client_id)
  )`);
  const save = db.prepare(`INSERT INTO submissions (actor, issue, client_id, fingerprint)
    VALUES (?, ?, ?, ?) ON CONFLICT(actor, issue, client_id) DO NOTHING`);
  const send = (request: ReturnType<typeof prepare>) => {
    const key = [request.accountId, request.issueKey, request.submissionId];
    save.run(...key, request.fingerprint);
    const stored = db.prepare(`SELECT * FROM submissions WHERE actor = ? AND issue = ? AND client_id = ?`).get(...key);
    assert.ok(stored);
    return replaySubmission(request, {
      accountId: String(stored.actor), issueKey: String(stored.issue), submissionId: String(stored.client_id),
      fingerprint: String(stored.fingerprint), recordId: Number(stored.id), published: true,
    });
  };
  send(prepare());
  const { directionVersion, summary, toAi, referenceUrls } = fields;
  assert.deepEqual(send(prepare(id, { directionVersion, summary, referenceUrls, toAi })),
    { ok: true, disposition: 'replay', recordId: 1 });
  const changed = send(prepare(id, { ...fields, summary: 'Different work' }));
  assert.ok(!changed.ok && changed.error === 'SUBMISSION_CONFLICT');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM submissions').get()?.n, 1);
  const next = send(prepare('event-46'));
  assert.ok(next.ok && next.recordId !== 1);
});

test('An interrupted save resumes without announcing delivery or exposing another caller’s record', () => {
  const submission = prepare();
  const stored = { ...submission, recordId: 7, published: false };
  assert.deepEqual(replaySubmission(submission, stored), { ok: true, disposition: 'resume', recordId: 7 });
  for (const change of [{ accountId: 'someone-else' }, { issueKey: 'OTHER-2' }, { submissionId: 'other' }]) {
    assert.deepEqual(replaySubmission({ ...submission, ...change }, stored), { ok: false, error: 'ACCESS_DENIED' });
  }
});

test('Changing the action, target, version or exact link under a used ID causes a conflict', () => {
  const stored = { ...prepare(), recordId: 8, published: true };
  const review = prepareSubmission(caller, 'review-handoff', id, fields);
  assert.ok(review.ok);
  for (const incoming of [
    review.submission, prepare(id, { ...fields, toAi: 'claude' }),
    prepare(id, { ...fields, directionVersion: 3 }), prepare(id, { ...fields, referenceUrls: 'https://example.org/a#L2' }),
  ]) {
    const result = replaySubmission(incoming, stored);
    assert.ok(!result.ok && result.error === 'SUBMISSION_CONFLICT');
  }
});
