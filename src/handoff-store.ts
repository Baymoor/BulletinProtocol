import { sql, type UpdateQueryResponse } from '@forge/sql';
import type { requireIssue } from './access';
import type { Direction } from './contracts';
import { activeDirection } from './direction';
import { MAX_REFERENCES_PER_HANDOFF, validateHttpsReference } from './references';
import { replaySubmission, type Submission } from './submission';

type Issue = Awaited<ReturnType<typeof requireIssue>>;
interface Request {
  fromAi: string;
  toAi: string;
  directionVersion: number;
  summary: string;
  nextPrompt: string;
  status: string;
  attachmentIds: string[];
  references: string[];
}

interface Receipt {
  id: number;
  fingerprint: string;
  published: number;
  issue_key: string;
  created_by: string;
  submission_id: string;
}

// Check the actual stored identity and content after Jira authorizes this
// issue. A database uniqueness conflict can be a concurrent, identical send.
// It must never turn a different message into a successful acknowledgement.
export async function lookup(submission: Submission) {
  const { accountId, issueKey, submissionId } = submission;
  const result = await sql.prepare<Receipt>(
    `SELECT id, fingerprint, published, issue_key, created_by, submission_id
       FROM handoffs WHERE issue_key = ? AND created_by = ? AND submission_id = ?
     UNION ALL
     SELECT id, fingerprint, published, issue_key, created_by, submission_id
       FROM handoff_replies WHERE issue_key = ? AND created_by = ? AND submission_id = ?`
  ).bindParams(issueKey, accountId, submissionId, issueKey, accountId, submissionId).execute();
  if (result.rows.length > 1) {
    return { ok: false, error: 'SUBMISSION_CONFLICT', message: 'ID reused across actions. Check issue history.' } as const;
  }
  const row = result.rows[0];
  return row && replaySubmission(submission, {
    recordId: Number(row.id), published: Number(row.published) === 1,
    accountId: row.created_by, issueKey: row.issue_key,
    submissionId: row.submission_id, fingerprint: row.fingerprint,
  });
}

// The source is selected by backend code. No user string is interpolated.
// A single multi-row insert stores the ordered list. If the response was
// lost or another retry won, only an exact match counts as success.
export async function storeReferences(source: 'handoff_id' | 'reply_id', id: number, urls: string[]) {
  if (!urls.length) return;
  if (!Number.isSafeInteger(id) || id < 1 || urls.length > MAX_REFERENCES_PER_HANDOFF ||
      urls.some(url => !validateHttpsReference(url).ok)) throw new Error('Invalid reference set');
  const other = source === 'handoff_id' ? 'reply_id' : 'handoff_id';
  try {
    await sql.prepare<UpdateQueryResponse>(
      `INSERT INTO handoff_references (${source}, ordinal_no, url)
       VALUES ${urls.map(() => '(?, ?, ?)').join(', ')}`
    ).bindParams(...urls.flatMap((url, index) => [id, index, url])).execute();
  } catch (error) {
    const saved = await sql.prepare<{ url: string; ordinal_no: number }>(
      `SELECT ordinal_no, url FROM handoff_references
        WHERE ${source} = ? AND ${other} IS NULL ORDER BY ordinal_no`
    ).bindParams(id).execute();
    if (saved.rows.length !== urls.length || saved.rows.some((row, i) =>
      Number(row.ordinal_no) !== i || row.url !== urls[i])) throw error;
  }
}

async function storeAttachments(id: number, issueKey: string, files: Issue['attachments']) {
  if (!files.length) return;
  try {
    await sql.prepare<UpdateQueryResponse>(
      `INSERT INTO artifacts (handoff_id, issue_key, attachment_id, filename, mime_type, size_bytes)
       VALUES ${files.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}`
    ).bindParams(...files.flatMap(file =>
      [id, issueKey, file.attachment_id, file.filename, file.mime_type, file.size_bytes])).execute();
  } catch (error) {
    const saved = await sql.prepare<{ attachment_id: string }>(
      'SELECT attachment_id FROM artifacts WHERE handoff_id = ? AND issue_key = ?'
    ).bindParams(id, issueKey).execute();
    const expected = new Set(files.map(file => file.attachment_id));
    if (saved.rows.length !== expected.size || saved.rows.some(row => !expected.has(String(row.attachment_id)))) {
      throw error;
    }
  }
}

// The entry point validates inputs, obtains accountId from Forge and calls
// requireIssue before reaching here. No server-generated submission IDs.
// The common case without links or attachments needs only one guarded write.
export async function saveRequest(issue: Issue, submission: Submission, request: Request) {
  const { accountId, issueKey, submissionId, fingerprint } = submission;
  const { projectKey } = issue;
  const { fromAi, toAi, summary, nextPrompt, status, directionVersion, references, attachmentIds } = request;
  const receipt = (id: number) => ({
    ok: true as const, handoff_id: id, issue_key: issueKey, from_ai: fromAi,
    to_ai: toAi, status, direction_version: directionVersion,
    attachments_linked: attachmentIds.length, references_linked: references.length,
  });
  const stale = (direction: Direction) => ({
    ok: false as const, error: 'STALE_DIRECTION',
    message: 'Read the new direction, revise the work and send it with a new submissionId.',
    direction,
  });
  const waiting = {
    ok: false as const, error: 'SAVE_PENDING',
    message: 'Delivery is unconfirmed. Retry the identical request with the same submissionId.',
  };

  let prior = await lookup(submission);
  if (prior && !prior.ok) return prior;
  if (prior?.disposition === 'replay') return receipt(prior.recordId);

  const files = issue.attachments.filter(file => attachmentIds.includes(file.attachment_id));
  if (files.length !== attachmentIds.length) {
    return { ok: false as const, error: 'UNKNOWN_ATTACHMENT', message: 'Check list-attachments on this issue.' };
  }

  let id: number;
  if (prior) {
    const active = await activeDirection(projectKey);
    if (active.version !== directionVersion) return stale(active);
    id = prior.recordId;
  } else {
    const complete = !references.length && !files.length;
    try {
      const insert = await sql.prepare<UpdateQueryResponse>(
        `INSERT INTO handoffs (project_key, issue_key, direction_version, from_ai, to_ai, summary,
           next_prompt, status, created_by, submission_id, fingerprint, published)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           FROM (SELECT COALESCE(MAX(version), 0) AS version FROM directions WHERE project_key = ?) AS latest
          WHERE latest.version = ?
            AND NOT EXISTS (SELECT 1 FROM handoff_replies WHERE issue_key = ? AND created_by = ? AND submission_id = ?)`
      ).bindParams(projectKey, issueKey, directionVersion, fromAi, toAi, summary, nextPrompt,
        status, accountId, submissionId, fingerprint, complete ? 1 : 0, projectKey, directionVersion,
        issueKey, accountId, submissionId).execute();
      if (Number(insert.rows.affectedRows) === 0) {
        const winner = await lookup(submission);
        if (winner && !winner.ok) return winner;
        if (winner?.disposition === 'replay') return receipt(winner.recordId);
        return stale(await activeDirection(projectKey));
      }
      id = Number(insert.rows.insertId);
      if (complete) return receipt(id);
    } catch (error) {
      prior = await lookup(submission);
      if (!prior) throw error;
      if (!prior.ok) return prior;
      if (prior.disposition === 'replay') return receipt(prior.recordId);
      id = prior.recordId;
    }
  }

  // Partial saves have published=0. Do not expose them on any read path.
  // Recheck the version inside the final UPDATE, since a pivot could arrive
  // between the initial insert and the last link. A retry can resume here.
  try {
    await storeReferences('handoff_id', id, references);
    await storeAttachments(id, issueKey, files);
    const update = await sql.prepare<UpdateQueryResponse>(
      `UPDATE handoffs SET published = 1
        WHERE id = ? AND issue_key = ? AND project_key = ? AND published = 0
          AND created_by = ? AND submission_id = ? AND fingerprint = ?
          AND direction_version = (SELECT COALESCE(MAX(version), 0) FROM directions WHERE project_key = ?)
          AND (SELECT COUNT(*) FROM handoff_references WHERE handoff_id = ? AND reply_id IS NULL) = ?
          AND (SELECT COUNT(*) FROM artifacts WHERE handoff_id = ? AND issue_key = ?) = ?`
    ).bindParams(id, issueKey, projectKey, accountId, submissionId, fingerprint, projectKey,
      id, references.length, id, issueKey, files.length).execute();
    if (Number(update.rows.affectedRows) === 1) return receipt(id);
  } catch {
    // A timeout can mean the UPDATE committed but its confirmation was lost.
    // Reconcile below. Never leak a Forge error containing bound parameters.
  }
  const confirmed = await lookup(submission);
  if (confirmed?.ok && confirmed.disposition === 'replay') return receipt(confirmed.recordId);
  const active = await activeDirection(projectKey);
  if (active.version !== directionVersion) return stale(active);
  return waiting;
}
