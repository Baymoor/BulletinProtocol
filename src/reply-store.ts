// Storage boundary for submit-result and review-handoff. The MCP wrapper
// has checked issue access. planAction remains the single source of rules.
// A published review is authoritative even when a follow-up needs repair.
import { sql, type UpdateQueryResponse } from '@forge/sql';
import { activeDirection } from './direction';
import { lookup, storeReferences } from './handoff-store';
import { planAction, type Action, type RequestState } from './lifecycle';
import type { Submission } from './submission';
import type { Agent } from './work-queue';

export function isAgent(value: string): value is Agent {
  return value === 'claude' || value === 'gemini' || value === 'chatgpt';
}

type Params = (string | number | null)[];
async function first<T>(text: string, ...args: Params): Promise<T | undefined> {
  const result = await sql.prepare<T>(text).bindParams(...args).execute();
  if (!Array.isArray(result.rows)) throw new Error('Expected query rows');
  return result.rows[0];
}
async function write(text: string, ...args: Params) {
  const result = await sql.prepare<UpdateQueryResponse>(text).bindParams(...args).execute();
  return Number(result.rows.affectedRows);
}

interface StoredRequest {
  id: number;
  status: RequestState['status'];
  from_ai: string;
  to_ai: string;
  created_by: string;
  parent_id: number | null;
  follow_up_of: number | null;
  result_id: number | null;
  review_id: number | null;
}

// A follow-up only names its immediate predecessor. Traverse at most three
// links on the same permitted issue. A missing link, loop or overlong chain
// must never let a caller start again at attempt one.
async function snapshot(action: Action, projectKey: string, version: number): Promise<RequestState | undefined> {
  const { issueKey, handoffId } = action;
  const row = await first<StoredRequest>(
    `SELECT h.id, h.status, h.from_ai, h.to_ai, h.created_by, h.parent_id, h.follow_up_of,
            COALESCE(r.id, (SELECT MIN(l.id) FROM handoffs l WHERE l.parent_id = h.id
              AND l.issue_key = h.issue_key AND l.project_key = h.project_key
              AND l.published = 1 AND l.status <> 'blocked' AND l.from_ai <> 'human')) AS result_id,
            v.id AS review_id
       FROM handoffs h
       LEFT JOIN handoff_replies r ON r.handoff_id = h.id AND r.issue_key = h.issue_key
         AND r.kind = 'result' AND r.published = 1
       LEFT JOIN handoff_replies v ON v.handoff_id = h.id AND v.issue_key = h.issue_key
         AND v.kind = 'review' AND v.published = 1
      WHERE h.id = ? AND h.issue_key = ? AND h.project_key = ? AND h.published = 1`,
    handoffId, issueKey, projectKey);
  if (!row) return undefined;
  // Legacy human replies are readable but never agent work. Their label
  // cannot be converted into a trusted MCP reviewer.
  if (!isAgent(row.from_ai)) return undefined;
  let previous = row.follow_up_of;
  let original: Agent = row.from_ai;
  let attempt: RequestState['attempt'] = 1;
  while (previous != null) {
    if (attempt === 4) return undefined;
    const source = await first<Pick<StoredRequest, 'from_ai' | 'follow_up_of'>>(
      `SELECT from_ai, follow_up_of FROM handoffs WHERE id = ? AND issue_key = ?
         AND project_key = ? AND published = 1 AND parent_id IS NULL`,
      Number(previous), issueKey, projectKey);
    if (!source || !isAgent(source.from_ai)) return undefined;
    previous = source.follow_up_of;
    original = source.from_ai;
    attempt = attempt === 1 ? 2 : attempt === 2 ? 3 : 4;
  }
  return {
    id: Number(row.id), issueKey, published: true, status: row.status,
    sender: row.from_ai, senderAccountId: row.created_by, original, attempt,
    assignee: isAgent(row.to_ai) ? row.to_ai : null,
    isLegacyReply: row.parent_id != null, activeVersion: version,
    resultId: row.result_id == null ? null : Number(row.result_id),
    reviewId: row.review_id == null ? null : Number(row.review_id),
  };
}

interface SavedReply {
  handoff_id: number;
  kind: Action['kind'];
  next_agent: string | null;
  alert_lead: number;
  outcome: string | null;
}

const pending = {
  ok: false, error: 'SAVE_PENDING',
  message: 'Delivery is unconfirmed. Retry exactly the same submission with its original submissionId.',
} as const;

// Repeating this step after a timeout is safe. The original reviewer,
// decision, version and selected receiver come from storage. In particular,
// a later retry can never upgrade a follow-up to a newer direction.
async function finish(id: number, issueKey: string, projectKey: string) {
  const row = await first<SavedReply>(
    `SELECT handoff_id, kind, next_agent, alert_lead, outcome FROM handoff_replies
      WHERE id = ? AND issue_key = ? AND published = 1`, id, issueKey);
  if (!row) return pending;
  const handoffId = Number(row.handoff_id);
  let nextId: number | null = null;
  if (row.kind === 'review') {
    try {
      await write(`UPDATE handoffs SET status = 'done' WHERE id = ? AND issue_key = ?
        AND project_key = ? AND status = 'open' AND published = 1`, handoffId, issueKey, projectKey);
    } catch {
      // The review already exists. The reader derives closure from it, and
      // the same submission can retry this update without a second review.
      return pending;
    }
    if (row.next_agent != null) {
      const child = () => first<{ id: number }>(
        'SELECT id FROM handoffs WHERE follow_up_of = ? AND issue_key = ? AND project_key = ? AND published = 1',
        handoffId, issueKey, projectKey);
      let saved = await child();
      if (!saved) {
        try {
          await write(
            `INSERT INTO handoffs (project_key, issue_key, direction_version, follow_up_of,
               from_ai, to_ai, summary, next_prompt, status, created_by)
             SELECT h.project_key, h.issue_key, v.direction_version, h.id, h.from_ai,
                    v.next_agent, v.summary, v.still_needed, 'open', h.created_by
               FROM handoffs h JOIN handoff_replies v ON v.handoff_id = h.id AND v.issue_key = h.issue_key
              WHERE h.id = ? AND h.issue_key = ? AND h.project_key = ? AND h.published = 1
                AND v.id = ? AND v.published = 1 AND v.kind = 'review' AND v.outcome = 'follow_up'`,
            handoffId, issueKey, projectKey, id);
        } catch {
          // A concurrent retry can win the unique follow_up_of slot.
        }
        saved = await child();
        if (!saved) return pending;
      }
      nextId = Number(saved.id);
    }
  }
  return {
    ok: true as const, issue_key: issueKey, handoff_id: handoffId, reply_id: id, kind: row.kind,
    closed: row.kind === 'review', alert_lead: Number(row.alert_lead) === 1,
    unresolved: row.outcome === 'follow_up' && row.next_agent == null,
    next_handoff_id: nextId, assigned_to: row.next_agent,
  };
}

export async function saveReply(
  projectKey: string, action: Action, submission: Submission, summary: string, references: string[],
) {
  const { handoffId, issueKey, kind, directionVersion } = action;
  const { accountId, submissionId, fingerprint } = submission;
  const prior = await lookup(submission);
  if (prior && !prior.ok) return prior;
  if (prior?.disposition === 'replay') return finish(prior.recordId, issueKey, projectKey);

  const active = await activeDirection(projectKey);
  const request = await snapshot(action, projectKey, active.version);
  const plan = planAction(request, action);
  if (!plan.ok) {
    // A concurrent retry may have published after lookup but before the
    // snapshot. An exact replay still gets its receipt, even after closure.
    const winner = await lookup(submission);
    if (winner && !winner.ok) return winner;
    if (winner?.disposition === 'replay') return finish(winner.recordId, issueKey, projectKey);
    return plan.error === 'STALE_DIRECTION' ? { ...plan, direction: active } : plan;
  }
  const next = plan.next ? plan.next.assignedTo ?? 'unassigned' : null;
  const outcome = action.kind === 'review' ? action.outcome : null;
  const needed = action.kind === 'review' ? action.stillNeeded ?? null : null;
  const label = action.actor.via === 'jira' ? 'human' : action.actor.agent;
  const stale = async () => ({
    ok: false as const, error: 'STALE_DIRECTION', direction: await activeDirection(projectKey),
    message: 'Review the new direction and submit revised work with a new submissionId.',
  });

  // Release only an abandoned, unpublished slot from an older direction.
  // An old writer cannot publish it after the pivot. A published result or
  // review is immutable. A current draft may only be resumed by its owner.
  if (!prior) {
    const draft = await first<{ id: number; direction_version: number }>(
      `SELECT id, direction_version FROM handoff_replies
        WHERE handoff_id = ? AND issue_key = ? AND kind = ? AND published = 0`,
      handoffId, issueKey, kind);
    if (draft && Number(draft.direction_version) < active.version) {
      const removed = await write(`DELETE FROM handoff_replies WHERE id = ? AND published = 0
        AND issue_key = ? AND direction_version < ?`, Number(draft.id), issueKey, active.version);
      if (removed === 1) {
        await write('DELETE FROM handoff_references WHERE reply_id = ? AND handoff_id IS NULL',
          Number(draft.id));
      }
    }
  }

  let id = prior?.recordId;
  if (!id) {
    // The unique (handoff_id, kind) index arbitrates two simultaneous writes.
    // Recheck the version inside the INSERT, including for no-link replies.
    try {
      const inserted = await sql.prepare<UpdateQueryResponse>(
        `INSERT INTO handoff_replies (handoff_id, kind, issue_key, direction_version, from_ai,
           created_by, summary, outcome, submission_id, fingerprint, published, still_needed, next_agent, alert_lead)
         SELECT h.id, ?, h.issue_key, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           FROM handoffs h WHERE h.id = ? AND h.issue_key = ? AND h.project_key = ?
            AND h.status = 'open' AND h.published = 1 AND h.parent_id IS NULL
            AND ? = (SELECT COALESCE(MAX(version), 0) FROM directions WHERE project_key = ?)
            AND NOT EXISTS (SELECT 1 FROM handoffs WHERE issue_key = ? AND created_by = ? AND submission_id = ?)
            AND NOT EXISTS (SELECT 1 FROM handoff_replies WHERE handoff_id = h.id AND kind = 'review' AND published = 1)`
      ).bindParams(kind, directionVersion, label, accountId, summary, outcome, submissionId, fingerprint,
        references.length ? 0 : 1, needed, next, plan.alertLead ? 1 : 0,
        handoffId, issueKey, projectKey, directionVersion, projectKey, issueKey, accountId, submissionId).execute();
      if (Number(inserted.rows.affectedRows)) id = Number(inserted.rows.insertId);
    } catch {
      // Re-read the scoped receipt. Never assume that a timeout means failure.
    }
    if (!id) {
      const winner = await lookup(submission);
      if (winner && !winner.ok) return winner;
      if (winner?.disposition === 'replay') return finish(winner.recordId, issueKey, projectKey);
      if (!winner) {
        const current = await activeDirection(projectKey);
        const decision = planAction(await snapshot(action, projectKey, current.version), action);
        if (!decision.ok) return decision.error === 'STALE_DIRECTION' ? { ...decision, direction: current } : decision;
        return pending;
      }
      id = winner.recordId;
    }
  }
  if (references.length) {
    try {
      await storeReferences('reply_id', id, references);
      await write(
        `UPDATE handoff_replies SET published = 1 WHERE id = ? AND issue_key = ?
           AND published = 0 AND created_by = ? AND submission_id = ? AND fingerprint = ?
           AND direction_version = (SELECT COALESCE(MAX(version), 0) FROM directions WHERE project_key = ?)
           AND EXISTS (SELECT 1 FROM handoffs WHERE id = ? AND issue_key = ? AND project_key = ?
             AND status = 'open' AND published = 1)
           AND (SELECT COUNT(*) FROM handoff_references WHERE reply_id = ? AND handoff_id IS NULL) = ?`,
        id, issueKey, accountId, submissionId, fingerprint, projectKey,
        handoffId, issueKey, projectKey, id, references.length);
    } catch {
      // Use the receipt to distinguish missing confirmation from missing work.
    }
    const saved = await lookup(submission);
    if (saved && !saved.ok) return saved;
    if (saved?.disposition !== 'replay') {
      if ((await activeDirection(projectKey)).version !== directionVersion) return stale();
      return pending;
    }
  }
  return finish(id, issueKey, projectKey);
}
