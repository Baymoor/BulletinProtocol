// Forge invokes each action with model-supplied inputs and an invocation
// context. Treat every input as untrusted, including the agent labels.
import { sql, type UpdateQueryResponse } from '@forge/sql';
import { AccessDenied, isProjectLead, ISSUE_KEY, needsConsent, PROJECT_KEY, requireIssue, requireProject } from './access';
import type { Direction } from './contracts';
import { pendingDecisions } from './decision-impact';
import { activeDirection } from './direction';
import { createJiraTask, listJiraTasks } from './jira-tasks';
import { decisionHint, type PendingDecision } from './impact-rules';
import { projectContext } from './project-context';
import { MAX_HANDOFFS, readExchanges } from './exchange-read';
import { logOperationFailure } from './operation-error';
import { saveRequest } from './handoff-store';
import { parseReferenceUrlsInput } from './references';
import { prepareSubmission } from './submission';
import { isAgent, saveReply } from './reply-store';
import type { Action } from './lifecycle';
import type { Agent } from './work-queue';

type Input = Record<string, unknown>;
type Invocation = { principal?: { accountId?: string }; accountId?: string };

interface ArtifactRow {
  handoff_id: number;
  attachment_id: string;
  filename: string;
  mime_type: string | null;
}

const PARTIES = ['claude', 'chatgpt', 'gemini', 'human'];
const POST_STATUSES = ['open', 'blocked'];
const LIST_STATUSES = ['open', 'blocked', 'done', 'all'];
const ATTACHMENT_ID = /^[0-9]{1,20}$/;
const MAX_SUMMARY = 2000;
const MAX_NEXT_PROMPT = 4000;
const DEFAULT_LIMIT = 10;

// ---------- helpers ----------

const fail = (error: string, message: string, extra: { direction?: Direction } = {}) =>
  ({ ok: false as const, error, message, ...extra });

// post-handoff checks the version twice. Both checks give this same answer.
const staleDirection = (active: Direction, usedVersion: number) =>
  fail(
    'STALE_DIRECTION',
    `The project direction is now version ${active.version}, your work used version ${usedVersion}. ` +
      'Read the direction below, check your work against it, then post again.',
    { direction: active }
  );

const clean = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

const toInt = (value: unknown) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return NaN;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : NaN;
};

// All values supplied by the caller go through Forge SQL parameter binding.
const query = async <Row>(statement: string, ...params: (number | string | null)[]): Promise<Row[]> => {
  const result = await sql.prepare<Row>(statement).bindParams(...params).execute();
  return result.rows as Row[];
};

// Mark a handoff as answered. Running this again changes nothing, so it is
// safe to repeat after a save that stopped halfway.
const closeHandoff = (id: number, issueKey: string) =>
  query(`UPDATE handoffs SET status = 'done' WHERE id = ? AND issue_key = ?`, id, issueKey);

// Use Forge's execution context for the audit identity. The caller cannot
// acquire rights by claiming to be "human" or choosing a recipient.
const tool = <Result>(name: string, handler: (input: Input, accountId: string) => Promise<Result>) =>
  async (payload: Input, context: Invocation) => {
    try {
      const accountId = clean(context?.principal?.accountId ?? context?.accountId);
      if (!accountId) throw new AccessDenied();
      return await handler(payload ?? {}, accountId);
    } catch (error) {
      if (error instanceof AccessDenied) {
        return fail('ACCESS_DENIED', 'Check your Jira access and the app connection.');
      }
      if (needsConsent(error)) throw error;
      // Avoid recording issue details, query parameters or credentials in logs.
      logOperationFailure(name, 'tool', error);
      if (error instanceof Error && /doesn't exist|does not exist|no such (table|column)|unknown column/i.test(error.message)) {
        return fail('NOT_READY', 'The database is still being set up. Try again in a minute.');
      }
      return fail('INTERNAL_ERROR', 'The request failed. Check app consent and try again.');
    }
  };

// Jira work items and Bulletin handoffs have separate lifecycles. These two
// actions use Jira as the source of truth for the project's task list.
export const listTasks = tool('list-tasks', listJiraTasks);
export const createTask = tool('create-task', createJiraTask);

// ---------- tool 1: get-direction ----------

export const getDirection = tool('get-direction', async (payload) => {
  const projectKey = clean(payload.projectKey).toUpperCase();
  if (!PROJECT_KEY.test(projectKey)) {
    return fail('INVALID_INPUT', 'projectKey must be a Jira project key, for example CG.');
  }
  await requireProject(projectKey);
  const direction = await activeDirection(projectKey);
  return {
    ok: true as const,
    project_key: projectKey,
    direction,
    project_context: projectContext(projectKey, direction),
    hint:
      direction.version === 0
        ? 'No direction is set for this project yet. Ask the project lead to set one in Jira. Use directionVersion 0 until then.'
        : 'Read project_context before starting work. Pass direction.version as directionVersion when submitting work.',
  };
});

// ---------- tool 2: list-handoffs ----------

export const listHandoffs = tool('list-handoffs', async (payload) => {
  const issueKey = clean(payload.issueKey).toUpperCase();
  if (!ISSUE_KEY.test(issueKey)) {
    return fail('INVALID_INPUT', 'issueKey must be a Jira issue key, for example CG-12.');
  }
  const toAi = clean(payload.toAi).toLowerCase();
  if (toAi && !PARTIES.includes(toAi)) {
    return fail('INVALID_INPUT', `toAi must be one of: ${PARTIES.join(', ')}.`);
  }
  const status = clean(payload.status).toLowerCase() || 'open';
  if (!LIST_STATUSES.includes(status)) {
    return fail('INVALID_INPUT', `status must be one of: ${LIST_STATUSES.join(', ')}.`);
  }
  const requested = toInt(payload.limit);
  const limit = requested !== null && Number.isInteger(requested) ? Math.min(MAX_HANDOFFS, Math.max(1, requested)) : DEFAULT_LIMIT;

  // Anyone who can see this issue can read its handoffs. toAi only filters results.
  const issue = await requireIssue(issueKey);
  const rows = await readExchanges(issueKey, issue.projectKey, { limit, toAi, status });
  const ids = rows.map((row) => Number(row.id));
  const files = ids.length
    ? await query<ArtifactRow>(
        `SELECT handoff_id, attachment_id, filename, mime_type
           FROM artifacts
          WHERE issue_key = ? AND handoff_id IN (${ids.map(() => '?').join(', ')})`,
        issueKey, ...ids
      )
    : [];

  const active = await activeDirection(issue.projectKey);

  // CG-12: every question on this issue that still waits for the project
  // lead, with the impact that is in force. It is read for the whole issue,
  // so a reader who lists open work only still learns that a question waits.
  const decisions = await pendingDecisions(issue.projectKey, issueKey);
  const impactOf = (decision: PendingDecision) => ({
    blocks_all: decision.blocksAll,
    overridden: decision.overridden,
    reason_given: decision.reasonGiven,
  });
  const impacts = new Map(decisions.map((decision) => [decision.id, impactOf(decision)]));

  return {
    ok: true as const,
    issue_key: issueKey,
    active_direction_version: active.version,
    pending_decisions: decisions.map((decision) => ({ handoff_id: decision.id, ...impactOf(decision) })),
    decision_hint: decisionHint(issueKey, decisions),
    handoffs: rows.map((row) => ({
      id: Number(row.id),
      from_ai: row.from_ai,
      to_ai: row.to_ai,
      status: row.status,
      summary: row.summary,
      next_prompt: row.next_prompt,
      reply_to: row.parent_id === null ? null : Number(row.parent_id),
      direction_version: Number(row.direction_version),
      pre_pivot: Number(row.direction_version) < active.version,
      created_at: row.created_at,
      reference_urls: row.reference_urls,
      follow_up_of: row.follow_up_of,
      result: row.result,
      review: row.review,
      awaiting_review: row.awaiting_review,
      alert_lead: row.alert_lead,
      unresolved: row.unresolved,
      awaiting_reassignment: row.awaiting_reassignment,
      // Null for everything that is not a waiting question.
      decision_impact: impacts.get(Number(row.id)) ?? null,
      attachments: files
        .filter((file) => Number(file.handoff_id) === Number(row.id))
        .map((file) => ({
          attachment_id: String(file.attachment_id),
          filename: file.filename,
          mime_type: file.mime_type,
        })),
    })),
  };
});

// ---------- tool 3: post-handoff ----------

export const postHandoff = tool('post-handoff', async (payload, accountId) => {
  if (payload.replyTo !== undefined) {
    return fail('INVALID_INPUT', 'Use submit-result to report work on an existing handoff.');
  }
  if (payload.attachmentIds !== undefined && typeof payload.attachmentIds !== 'string') {
    return fail('INVALID_INPUT', 'attachmentIds must be comma-separated Jira attachment IDs.');
  }
  const input = parseHandoff(payload, false);
  if (!input.ok) return input;
  const { issueKey, fromAi, toAi, summary, nextPrompt, status, directionVersion, attachmentIds } = input;
  if (fromAi === 'human') return fail('INVALID_INPUT', 'Only the project lead in Jira can send a human answer.');
  if ((toAi === 'human') !== (status === 'blocked')) {
    return fail('INVALID_INPUT', 'Use blocked for project lead questions and open for agent work.');
  }
  const urls = parseReferenceUrlsInput(payload.referenceUrls);
  if (!urls.ok) return fail('INVALID_INPUT', urls.message);
  const fields = { fromAi, toAi, summary, nextPrompt, status, directionVersion };
  const submission = prepareSubmission({ accountId, issueKey }, 'post-handoff', payload.submissionId, {
    ...fields, attachmentIds: attachmentIds.join(','), referenceUrls: JSON.stringify(urls.references),
  });
  if (!submission.ok) return fail(submission.error, submission.message ?? 'Check the signed-in Jira account.');
  const issue = await requireIssue(issueKey, attachmentIds.length > 0);
  return saveRequest(issue, submission.submission, {
    ...fields, attachmentIds, references: urls.references,
  });
});

function parseHandoff(payload: Input, decision: boolean) {
  const issueKey = clean(payload.issueKey).toUpperCase();
  const fromAi = decision ? 'human' : clean(payload.fromAi).toLowerCase();
  const toAi = clean(payload.toAi).toLowerCase();
  const summary = clean(payload.summary);
  const nextPrompt = clean(payload.nextPrompt);
  const status = clean(payload.status).toLowerCase() || 'open';
  const directionVersion = toInt(payload.directionVersion);
  const replyTo = toInt(payload.replyTo);
  const attachmentIds = [
    ...new Set(
      clean(payload.attachmentIds)
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
    ),
  ];

  if (!ISSUE_KEY.test(issueKey)) {
    return fail('INVALID_INPUT', 'issueKey must be a Jira issue key, for example CG-12.');
  }
  if (!PARTIES.includes(fromAi) || (!decision && !PARTIES.includes(toAi))) {
    return fail('INVALID_INPUT', `fromAi and toAi must each be one of: ${PARTIES.join(', ')}.`);
  }
  if (!summary || summary.length > MAX_SUMMARY) {
    return fail('INVALID_INPUT', `summary is required, max ${MAX_SUMMARY} characters. Yours: ${summary.length}.`);
  }
  if (!nextPrompt || nextPrompt.length > MAX_NEXT_PROMPT) {
    return fail(
      'INVALID_INPUT',
      `nextPrompt is required, max ${MAX_NEXT_PROMPT} characters. Yours: ${nextPrompt.length}.`
    );
  }
  if (!POST_STATUSES.includes(status)) {
    return fail('INVALID_INPUT', `status must be one of: ${POST_STATUSES.join(', ')}.`);
  }
  if (directionVersion === null || !Number.isInteger(directionVersion) || directionVersion < 0) {
    return fail('INVALID_INPUT', 'directionVersion must be the version returned by get-direction.');
  }
  if (replyTo === null ? decision : !(Number.isInteger(replyTo) && replyTo > 0)) {
    return fail('INVALID_INPUT', 'replyTo must be a handoff id from list-handoffs.');
  }
  if (attachmentIds.some((id) => !ATTACHMENT_ID.test(id))) {
    return fail('INVALID_INPUT', 'attachmentIds must be comma-separated ids from list-attachments.');
  }

  return { ok: true as const, issueKey, fromAi, toAi, summary, nextPrompt, status, directionVersion, replyTo, attachmentIds };
}

// The action key is chosen by Forge. No caller-supplied role or "via"
// property can turn a tool invocation into a project lead decision.
export const submitResult = tool('submit-result', (payload, accountId) =>
  respond(payload, accountId, 'result'));
export const reviewHandoff = tool('review-handoff', (payload, accountId) =>
  respond(payload, accountId, 'review'));

async function respond(payload: Input, accountId: string, kind: 'result' | 'review') {
  const issueKey = clean(payload.issueKey).toUpperCase();
  const agent = clean(payload.fromAi).toLowerCase();
  const handoffId = toInt(payload.handoffId);
  const directionVersion = toInt(payload.directionVersion);
  const summary = clean(payload.summary);
  if (!ISSUE_KEY.test(issueKey) || !isAgent(agent) || !handoffId || handoffId < 1
      || directionVersion === null || !Number.isInteger(directionVersion) || directionVersion < 0
      || !summary || summary.length > MAX_SUMMARY) {
    return fail('INVALID_INPUT', 'Check issueKey, handoffId, directionVersion, fromAi and summary (1–2000 characters).');
  }
  const urls = parseReferenceUrlsInput(payload.referenceUrls);
  if (!urls.ok) return fail('INVALID_INPUT', urls.message);
  const base = { issueKey, handoffId, directionVersion, actor: { via: 'mcp' as const, agent, accountId } };
  const stillNeeded = clean(payload.stillNeeded);
  const outcome = clean(payload.outcome);
  const available = new Set<Agent>();
  let action: Action;
  if (kind === 'review') {
    if (outcome !== 'accept' && outcome !== 'follow_up') {
      return fail('INVALID_INPUT', 'Choose accept or follow_up. Direct closure is reserved for the project lead in Jira.');
    }
    if (stillNeeded.length > MAX_NEXT_PROMPT ||
        (payload.stillNeeded !== undefined && typeof payload.stillNeeded !== 'string') ||
        (payload.availableAgents !== undefined && typeof payload.availableAgents !== 'string')) {
      return fail('INVALID_INPUT', 'Use up to 4000 characters for stillNeeded and a comma-separated availableAgents list.');
    }
    // A reviewer can name available clients but cannot grant them Jira
    // access. An empty list pauses this task when a new attempt is needed.
    for (const name of clean(payload.availableAgents).toLowerCase().split(',').map(s => s.trim()).filter(Boolean)) {
      if (!isAgent(name)) return fail('INVALID_INPUT', 'Use claude, gemini or chatgpt in availableAgents.');
      available.add(name);
    }
    action = { ...base, kind, outcome, stillNeeded, available };
  } else {
    if (payload.outcome !== undefined || payload.stillNeeded !== undefined || payload.availableAgents !== undefined) {
      return fail('INVALID_INPUT', 'Review fields belong on review-handoff.');
    }
    action = { ...base, kind };
  }
  const prepared = prepareSubmission({ accountId, issueKey }, kind === 'result' ? 'submit-result' : 'review-handoff',
    payload.submissionId, { handoffId, directionVersion, agent, summary, outcome, stillNeeded,
      availableAgents: [...available].sort().join(','), referenceUrls: JSON.stringify(urls.references) });
  if (!prepared.ok) return fail(prepared.error, prepared.message ?? 'Check the signed-in Jira account.');
  const issue = await requireIssue(issueKey);
  const result = await saveReply(issue.projectKey, action, prepared.submission, summary, urls.references);
  if (result.ok) return result;
  return fail(result.error, result.message ?? 'Check issue access.',
    'direction' in result ? { direction: result.direction } : {});
}

// The Jira issue panel and board share this lead-only action. Only this
// action may set the human label or create a parent_id link. A second save
// repairs an interrupted close while preserving the original answer.
export const recordDecision = tool('answer-decision', async (payload, accountId) => {
  const input = parseHandoff(payload, true);
  if (!input.ok) return input;
  const { issueKey, summary, nextPrompt, directionVersion, replyTo } = input;
  if (!replyTo) return fail('INVALID_INPUT', 'Choose a pending question.');
  const issue = await requireIssue(issueKey);
  if (!(await isProjectLead(issue.projectKey, accountId))) throw new AccessDenied();
  const active = await activeDirection(issue.projectKey);
  if (directionVersion !== active.version) return staleDirection(active, directionVersion);
  const [parent] = await query<{ from_ai: string; to_ai: string; status: string }>(
    'SELECT from_ai, to_ai, status FROM handoffs WHERE id = ? AND issue_key = ? AND project_key = ? AND published = 1',
    replyTo, issueKey, issue.projectKey);
  if (!parent) return fail('UNKNOWN_HANDOFF', 'This question does not exist on the selected issue.');
  if (parent.status !== 'blocked' || parent.to_ai !== 'human') {
    return fail('NOT_PENDING', 'This question is no longer waiting for a decision.');
  }
  // Two tabs can both see an unanswered question. Use the existing unique
  // (issue, account, submission) index to arbitrate simultaneous saves by
  // the lead. A slash is outside the ID alphabet accepted from MCP clients.
  const answerKey = 'lead-answer/' + replyTo;
  const inserted = await sql.prepare<UpdateQueryResponse>(
    `INSERT INTO handoffs
       (project_key, issue_key, direction_version, parent_id, from_ai, to_ai, summary, next_prompt, status, created_by, submission_id)
     SELECT q.project_key, q.issue_key, ?, q.id, 'human', q.from_ai, ?, ?, 'open', ?, ?
       FROM handoffs q LEFT JOIN handoffs a ON a.parent_id = q.id AND a.issue_key = q.issue_key
      WHERE q.id = ? AND q.issue_key = ? AND q.project_key = ? AND q.published = 1
        AND q.status = 'blocked' AND q.to_ai = 'human' AND a.id IS NULL
        AND ? = (SELECT COALESCE(MAX(version), 0) FROM directions WHERE project_key = ?)`
  ).bindParams(directionVersion, summary, nextPrompt, accountId, answerKey, replyTo, issueKey,
    issue.projectKey, directionVersion, issue.projectKey).execute().catch(async error => {
    // A competing save or lost SQL acknowledgement can look like an error.
    // Never close the question unless the matching published answer exists.
    const [saved] = await query<{ id: number }>(
      `SELECT id FROM handoffs WHERE project_key = ? AND issue_key = ? AND parent_id = ?
         AND created_by = ? AND submission_id = ? AND from_ai = 'human' AND published = 1`,
      issue.projectKey, issueKey, replyTo, accountId, answerKey);
    if (!saved) throw error;
    return { rows: { affectedRows: 0, insertId: saved.id } };
  });
  if (Number(inserted.rows.affectedRows) === 0) {
    const current = await activeDirection(issue.projectKey);
    if (current.version !== directionVersion) return staleDirection(current, directionVersion);
    await closeHandoff(replyTo, issueKey);
    return fail('NOT_PENDING', 'An earlier answer to this question is already saved. This one was not saved.');
  }
  await closeHandoff(replyTo, issueKey);
  return { ok: true as const, handoff_id: Number(inserted.rows.insertId) };
});

// ---------- tool 6: list-attachments ----------

export const listAttachments = tool('list-attachments', async (payload) => {
  const issueKey = clean(payload.issueKey).toUpperCase();
  if (!ISSUE_KEY.test(issueKey)) {
    return fail('INVALID_INPUT', 'issueKey must be a Jira issue key, for example CG-12.');
  }
  const issue = await requireIssue(issueKey, true);

  const links = await query<Pick<ArtifactRow, 'handoff_id' | 'attachment_id'>>(
    `SELECT a.attachment_id, a.handoff_id FROM artifacts a
       JOIN handoffs h ON h.id = a.handoff_id AND h.issue_key = a.issue_key
      WHERE a.issue_key = ? AND h.project_key = ? AND h.published = 1 ORDER BY a.handoff_id`,
    issueKey, issue.projectKey
  );

  return {
    ok: true as const,
    issue_key: issueKey,
    attachments: issue.attachments.map((file) => ({
      ...file,
      handoff_ids: links
        .filter((link) => String(link.attachment_id) === file.attachment_id)
        .map((link) => Number(link.handoff_id)),
    })),
    note: 'File content is not sent over MCP. Ask the human to open the file in Jira if you need to see it.',
  };
});
