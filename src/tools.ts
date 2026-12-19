// Forge invokes each action with model-supplied inputs and an invocation
// context. Treat every input as untrusted, including the agent labels.
import { sql, type UpdateQueryResponse } from '@forge/sql';
import { AccessDenied, isProjectLead, ISSUE_KEY, PROJECT_KEY, requireIssue, requireProject } from './access';
import type { Direction, HandoffStatus } from './contracts';

type Input = Record<string, unknown>;
type Invocation = { principal?: { accountId?: string }; accountId?: string };

interface DirectionRow {
  version: number;
  goal: string;
  constraints_text: string | null;
  agent_instructions: string | null;
  pivot_reason: string | null;
  created_at: string;
}

export interface HandoffRow {
  id: number;
  direction_version: number;
  parent_id: number | null;
  from_ai: string;
  to_ai: string;
  summary: string;
  next_prompt: string;
  status: HandoffStatus;
  created_at: string;
}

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
const MAX_LIMIT = 25;

// ---------- helpers ----------

const fail = (error: string, message: string, extra: { direction?: Direction; answered_by?: number } = {}) =>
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

// A handoff takes one reply. Refuse a second one and name the reply that
// already exists, so the agent reads that one instead of posting again.
const alreadyAnswered = async (handoffId: number) => {
  // A handoff is only closed by a stored reply, so the first reply exists.
  const [reply] = await query<Pick<HandoffRow, 'id'>>(
    'SELECT id FROM handoffs WHERE parent_id = ? ORDER BY id LIMIT 1',
    handoffId
  );
  const replyId = Number(reply.id);
  return fail(
    'ALREADY_ANSWERED',
    `Handoff ${handoffId} already has a reply, handoff ${replyId}, so this one was not saved. ` +
      `A handoff takes one reply. Read handoff ${replyId} with list-handoffs. ` +
      `To continue the work, reply to handoff ${replyId} or post a new handoff without replyTo.`,
    { answered_by: replyId }
  );
};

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
      // Avoid recording issue details, query parameters or credentials in logs.
      console.error(name, error instanceof Error ? error.name : 'Unknown error');
      if (error instanceof Error && /doesn't exist|does not exist|no such table/i.test(error.message)) {
        return fail('NOT_READY', 'The database is still being set up. Try again in a minute.');
      }
      return fail('INTERNAL_ERROR', 'The request failed. Check app consent and try again.');
    }
  };

// Call only after Jira confirms access to this project or one of its issues.
export const activeDirection = async (projectKey: string): Promise<Direction> => {
  const rows = await query<DirectionRow>(
    `SELECT version, goal, constraints_text, agent_instructions, pivot_reason, created_at
       FROM directions
      WHERE project_key = ?
      ORDER BY version DESC
      LIMIT 1`,
    projectKey
  );
  if (rows.length === 0) {
    return { version: 0, goal: null, constraints: null, agent_instructions: null, pivot_reason: null, since: null };
  }
  const row = rows[0];
  return {
    version: Number(row.version),
    goal: row.goal,
    constraints: row.constraints_text,
    agent_instructions: row.agent_instructions,
    pivot_reason: row.pivot_reason,
    since: row.created_at,
  };
};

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
    hint:
      direction.version === 0
        ? 'No direction is set for this project yet. Ask the human to set one in Jira. Use directionVersion 0 until then.'
        : 'Work toward this goal within these constraints. Pass direction.version as directionVersion in post-handoff.',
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
  const limit = requested !== null && Number.isInteger(requested) ? Math.min(MAX_LIMIT, Math.max(1, requested)) : DEFAULT_LIMIT;

  // Anyone who can see this issue can read its handoffs. toAi only filters results.
  const issue = await requireIssue(issueKey);
  const conditions = ['issue_key = ?', 'project_key = ?'];
  const params = [issueKey, issue.projectKey];
  if (toAi) {
    conditions.push('to_ai = ?');
    params.push(toAi);
  }
  if (status !== 'all') {
    conditions.push('status = ?');
    params.push(status);
  }

  // limit is a validated integer between 1 and 25, so it is safe to inline.
  const rows = await query<HandoffRow>(
    `SELECT id, direction_version, parent_id, from_ai, to_ai, summary, next_prompt, status, created_at
       FROM handoffs
      WHERE ${conditions.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT ${limit}`,
    ...params
  );

  const ids = rows.map((row) => Number(row.id));
  const files = ids.length
    ? await query<ArtifactRow>(
        `SELECT handoff_id, attachment_id, filename, mime_type
           FROM artifacts
          WHERE handoff_id IN (${ids.map(() => '?').join(', ')})`,
        ...ids
      )
    : [];

  const active = await activeDirection(issue.projectKey);

  return {
    ok: true as const,
    issue_key: issueKey,
    active_direction_version: active.version,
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

// Only the panel resolver calls recordDecision. The MCP manifest exposes
// postHandoff. No value in an untrusted payload can switch these entry points.
export const postHandoff = tool('post-handoff', (payload, accountId) =>
  writeHandoff(payload, accountId, 'mcp'));
export const recordDecision = tool('answer-decision', (payload, accountId) =>
  writeHandoff(payload, accountId, 'panel'));

async function writeHandoff(payload: Input, accountId: string, origin: 'mcp' | 'panel') {
  const decision = origin === 'panel';
  const issueKey = clean(payload.issueKey).toUpperCase();
  const fromAi = decision ? 'human' : clean(payload.fromAi).toLowerCase();
  let toAi = clean(payload.toAi).toLowerCase();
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

  const issue = await requireIssue(issueKey, attachmentIds.length > 0);

  if (decision && !(await isProjectLead(issue.projectKey, accountId))) throw new AccessDenied();

  // The pivot guard: work based on an old direction is rejected, not stored.
  // This first check catches most old work early. The INSERT below checks again.
  const active = await activeDirection(issue.projectKey);
  if (directionVersion !== active.version) return staleDirection(active, directionVersion);

  // Logical foreign key: the parent handoff must exist on the same issue.
  if (replyTo !== null) {
    const [parent] = await query<Pick<HandoffRow, 'from_ai' | 'to_ai' | 'status'>>(
      'SELECT from_ai, to_ai, status FROM handoffs WHERE id = ? AND issue_key = ? AND project_key = ?',
      replyTo, issueKey, issue.projectKey
    );
    if (!parent) {
      return fail('UNKNOWN_HANDOFF', `Handoff ${replyTo} does not exist on ${issueKey}. Call list-handoffs.`);
    }
    const needsHuman = parent.status === 'blocked' && parent.to_ai === 'human';
    if (decision) {
      if (!needsHuman) return fail('NOT_PENDING', 'This question is no longer waiting for a decision.');
      toAi = parent.from_ai;
    } else if (needsHuman) {
      return fail('HUMAN_DECISION_REQUIRED', 'The project lead must answer this question in the Jira panel.');
    }
  }

  // Logical foreign key: every referenced file must be attached to the issue.
  const unknown = attachmentIds.filter((id) => !issue.attachments.some((file) => file.attachment_id === id));
  if (unknown.length > 0) {
    return fail('UNKNOWN_ATTACHMENT', `Not attached to ${issueKey}: ${unknown.join(', ')}. Call list-attachments.`);
  }

  // The direction can change while this function is running, after the first
  // check. Forge SQL has no transactions, so one more separate check would leave
  // the same gap. Instead, the INSERT does the check itself: the inner SELECT
  // finds the project's newest version (0 if none is set), and the row is only
  // written if that is still the version this work was based on.
  // The same goes for a reply: it is only written if the handoff it answers
  // has no reply yet. A previous reply may already be stored even if the
  // separate update that closes the handoff has not finished. A human decision
  // also requires that the handoff is still a waiting question. Only these
  // constant SQL fragments vary between a new handoff, a reply and a decision.
  const isReply = replyTo !== null;
  const unanswered = isReply ? `
         JOIN handoffs AS parent ON parent.id = ? AND parent.issue_key = ?${decision ? `
           AND parent.status = 'blocked' AND parent.to_ai = 'human'` : ''}
         LEFT JOIN handoffs AS answer ON answer.parent_id = parent.id` : '';
  const inserted = await sql
    .prepare<UpdateQueryResponse>(
      `INSERT INTO handoffs
         (project_key, issue_key, direction_version, parent_id, from_ai, to_ai, summary, next_prompt, status, created_by)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         FROM (SELECT COALESCE(MAX(version), 0) AS version FROM directions WHERE project_key = ?) AS latest${unanswered}
        WHERE latest.version = ?${isReply ? ' AND answer.id IS NULL' : ''}`
    )
    .bindParams(
      issue.projectKey,
      issueKey,
      directionVersion,
      replyTo,
      fromAi,
      toAi,
      summary,
      nextPrompt,
      status,
      accountId,
      // Bind the parameters of the direction check and the optional reply check.
      issue.projectKey,
      ...(isReply ? [replyTo, issueKey] : []),
      directionVersion
    )
    .execute();

  // Nothing was written, so no attachment is linked. The handoff being
  // answered stays as it is, except in the one case explained below.
  if (Number(inserted.rows.affectedRows) === 0) {
    const current = await activeDirection(issue.projectKey);
    if (replyTo !== null && current.version === directionVersion) {
      // The direction is unchanged, so the insert wrote nothing because this
      // handoff already has a reply. Normally the handoff is closed too. But
      // storing a reply and closing the handoff are two statements, and an
      // earlier save can have stopped between them. The handoff would then
      // stay open forever, because every new reply ends up here. So finish
      // that earlier save. The stored reply stays the only one, and this
      // attempt is not saved.
      await closeHandoff(replyTo, issueKey);
      return decision
        ? fail('NOT_PENDING', 'An earlier answer to this question is already saved. This one was not saved.')
        : alreadyAnswered(replyTo);
    }
    return staleDirection(current, directionVersion);
  }
  const handoffId = Number(inserted.rows.insertId);

  // One statement per query and no cross-statement transaction: the handoff is
  // written first, so the worst case is a brief with fewer file links.
  for (const id of attachmentIds) {
    const file = issue.attachments.find((candidate) => candidate.attachment_id === id)!;
    await query(
      `INSERT INTO artifacts (handoff_id, issue_key, attachment_id, filename, mime_type, size_bytes)
       VALUES (?, ?, ?, ?, ?, ?)`,
      handoffId,
      issueKey,
      file.attachment_id,
      file.filename,
      file.mime_type,
      file.size_bytes
    );
  }

  // A reply closes the handoff it answers. If the save stops before this
  // statement, the next attempt finishes it (see the refusal above).
  if (replyTo !== null) await closeHandoff(replyTo, issueKey);

  return {
    ok: true as const,
    handoff_id: handoffId,
    issue_key: issueKey,
    from_ai: fromAi,
    to_ai: toAi,
    status,
    direction_version: directionVersion,
    closed_handoff_id: replyTo,
    attachments_linked: attachmentIds.length,
  };
}

// ---------- tool 4: list-attachments ----------

export const listAttachments = tool('list-attachments', async (payload) => {
  const issueKey = clean(payload.issueKey).toUpperCase();
  if (!ISSUE_KEY.test(issueKey)) {
    return fail('INVALID_INPUT', 'issueKey must be a Jira issue key, for example CG-12.');
  }
  const issue = await requireIssue(issueKey, true);

  const links = await query<Pick<ArtifactRow, 'handoff_id' | 'attachment_id'>>(
    'SELECT attachment_id, handoff_id FROM artifacts WHERE issue_key = ? ORDER BY handoff_id',
    issueKey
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
