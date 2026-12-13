// The 4 MCP tools. Forge calls each handler with (payload, context) and passes
// the returned JSON back to the AI client. Spec: see TOOLS.md.
//
// Security notes (hand-review these, they belong in the report):
// - Every input comes from an LLM, so every input is validated here.
// - from_ai is self-reported by the model. The server cannot verify which AI
//   is calling. created_by (Atlassian accountId) is the only verified identity.
// - Jira is read with asApp(): Atlassian documents that asUser() can fail for
//   external MCP clients. asApp() does not apply the caller's Jira permissions.
// - Forge SQL has no foreign keys, so relations are checked before each insert.

import api, { route } from '@forge/api';
import { sql } from '@forge/sql';

const PARTIES = ['claude', 'chatgpt', 'gemini', 'human'];
const POST_STATUSES = ['open', 'blocked'];
const LIST_STATUSES = ['open', 'blocked', 'done', 'all'];
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,31}$/;
const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,31}-[1-9][0-9]{0,9}$/;
const ATTACHMENT_ID = /^[0-9]{1,20}$/;
const MAX_SUMMARY = 2000;
const MAX_NEXT_PROMPT = 4000;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 25;

// ---------- helpers ----------

const fail = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

const clean = (value) => (typeof value === 'string' ? value.trim() : '');

const toInt = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isInteger(number) ? number : NaN;
};

const projectOf = (issueKey) => issueKey.slice(0, issueKey.lastIndexOf('-'));

const query = async (statement, ...params) => {
  const result = await sql.prepare(statement).bindParams(...params).execute();
  return result.rows;
};

// Wraps a handler so an AI client always gets a readable JSON answer.
const tool = (name, handler) => async (payload, context) => {
  try {
    return await handler(payload ?? {}, context ?? {});
  } catch (error) {
    console.error(`${name} failed:`, error?.code, error?.message);
    if (/doesn't exist|does not exist|no such table/i.test(error?.message ?? '')) {
      return fail('NOT_READY', 'The database is still being set up. Try again in a minute.');
    }
    return fail('INTERNAL_ERROR', 'The tool failed. The app owner can find details in the Forge logs.');
  }
};

// The active direction is the highest version for the project. Version 0 = none set yet.
export const activeDirection = async (projectKey) => {
  const rows = await query(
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

// Reads the issue's project and attachment metadata from Jira. Returns null if not found.
const fetchIssue = async (issueKey) => {
  const response = await api
    .asApp()
    .requestJira(route`/rest/api/3/issue/${issueKey}?fields=project,attachment`, {
      headers: { Accept: 'application/json' },
    });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Jira returned ${response.status} for ${issueKey}`);
  const issue = await response.json();
  return {
    projectKey: issue.fields.project.key,
    attachments: (issue.fields.attachment ?? []).map((file) => ({
      attachment_id: String(file.id),
      filename: file.filename,
      mime_type: file.mimeType ?? null,
      size_bytes: file.size ?? null,
      created: file.created ?? null,
      content_url: file.content ?? null,
    })),
  };
};

// ---------- tool 1: get-direction ----------

export const getDirection = tool('get-direction', async (payload) => {
  const projectKey = clean(payload.projectKey).toUpperCase();
  if (!PROJECT_KEY.test(projectKey)) {
    return fail('INVALID_INPUT', 'projectKey must be a Jira project key, for example CG.');
  }
  const direction = await activeDirection(projectKey);
  return {
    ok: true,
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
  const limit = Number.isInteger(requested) ? Math.min(MAX_LIMIT, Math.max(1, requested)) : DEFAULT_LIMIT;

  const conditions = ['issue_key = ?'];
  const params = [issueKey];
  if (toAi) {
    conditions.push('to_ai = ?');
    params.push(toAi);
  }
  if (status !== 'all') {
    conditions.push('status = ?');
    params.push(status);
  }

  // limit is a validated integer between 1 and 25, so it is safe to inline.
  const rows = await query(
    `SELECT id, direction_version, parent_id, from_ai, to_ai, summary, next_prompt, status, created_at
       FROM handoffs
      WHERE ${conditions.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT ${limit}`,
    ...params
  );

  const ids = rows.map((row) => Number(row.id));
  const files = ids.length
    ? await query(
        `SELECT handoff_id, attachment_id, filename, mime_type
           FROM artifacts
          WHERE handoff_id IN (${ids.map(() => '?').join(', ')})`,
        ...ids
      )
    : [];

  const active = await activeDirection(projectOf(issueKey));

  return {
    ok: true,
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

export const postHandoff = tool('post-handoff', async (payload, context) => {
  const issueKey = clean(payload.issueKey).toUpperCase();
  const fromAi = clean(payload.fromAi).toLowerCase();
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
  if (!PARTIES.includes(fromAi) || !PARTIES.includes(toAi)) {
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
  if (!Number.isInteger(directionVersion) || directionVersion < 0) {
    return fail('INVALID_INPUT', 'directionVersion must be the version returned by get-direction.');
  }
  if (replyTo !== null && !(Number.isInteger(replyTo) && replyTo > 0)) {
    return fail('INVALID_INPUT', 'replyTo must be a handoff id from list-handoffs.');
  }
  if (attachmentIds.some((id) => !ATTACHMENT_ID.test(id))) {
    return fail('INVALID_INPUT', 'attachmentIds must be comma-separated ids from list-attachments.');
  }

  const issue = await fetchIssue(issueKey);
  if (!issue) return fail('ISSUE_NOT_FOUND', `No Jira issue with key ${issueKey}.`);

  // The pivot guard: work based on an old direction is rejected, not stored.
  const active = await activeDirection(issue.projectKey);
  if (directionVersion !== active.version) {
    return fail(
      'STALE_DIRECTION',
      `The project direction is now version ${active.version}, your work used version ${directionVersion}. ` +
        'Read the direction below, check your work against it, then post again.',
      { direction: active }
    );
  }

  // Logical foreign key: the parent handoff must exist on the same issue.
  if (replyTo !== null) {
    const parent = await query('SELECT id FROM handoffs WHERE id = ? AND issue_key = ?', replyTo, issueKey);
    if (parent.length === 0) {
      return fail('UNKNOWN_HANDOFF', `Handoff ${replyTo} does not exist on ${issueKey}. Call list-handoffs.`);
    }
  }

  // Logical foreign key: every referenced file must be attached to the issue.
  const unknown = attachmentIds.filter((id) => !issue.attachments.some((file) => file.attachment_id === id));
  if (unknown.length > 0) {
    return fail('UNKNOWN_ATTACHMENT', `Not attached to ${issueKey}: ${unknown.join(', ')}. Call list-attachments.`);
  }

  const inserted = await sql
    .prepare(
      `INSERT INTO handoffs
         (project_key, issue_key, direction_version, parent_id, from_ai, to_ai, summary, next_prompt, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
      context.accountId ?? 'unknown'
    )
    .execute();
  const handoffId = Number(inserted.rows.insertId);

  // One statement per query and no cross-statement transaction: the handoff is
  // written first, so the worst case is a brief with fewer file links.
  for (const id of attachmentIds) {
    const file = issue.attachments.find((candidate) => candidate.attachment_id === id);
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

  if (replyTo !== null) {
    await query(`UPDATE handoffs SET status = 'done' WHERE id = ? AND issue_key = ?`, replyTo, issueKey);
  }

  return {
    ok: true,
    handoff_id: handoffId,
    issue_key: issueKey,
    from_ai: fromAi,
    to_ai: toAi,
    status,
    direction_version: directionVersion,
    closed_handoff_id: replyTo,
    attachments_linked: attachmentIds.length,
  };
});

// ---------- tool 4: list-attachments ----------

export const listAttachments = tool('list-attachments', async (payload) => {
  const issueKey = clean(payload.issueKey).toUpperCase();
  if (!ISSUE_KEY.test(issueKey)) {
    return fail('INVALID_INPUT', 'issueKey must be a Jira issue key, for example CG-12.');
  }
  const issue = await fetchIssue(issueKey);
  if (!issue) return fail('ISSUE_NOT_FOUND', `No Jira issue with key ${issueKey}.`);

  const links = await query(
    'SELECT attachment_id, handoff_id FROM artifacts WHERE issue_key = ? ORDER BY handoff_id',
    issueKey
  );

  return {
    ok: true,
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
