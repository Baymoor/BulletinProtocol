// CG-9: set the first project direction, or change it (a "pivot").
//
// Only the Jira panel resolver calls this module. It is deliberately not part
// of tools.ts and has no entry in the manifest, so an agent connected through
// MCP has no tool that can reach it.
//
// A direction is never updated. Every save is one INSERT of the next version,
// so earlier versions and the handoffs written under them stay as they were.

import { sql, type UpdateQueryResponse } from '@forge/sql';
import { AccessDenied, isProjectLead, ISSUE_KEY, PROJECT_KEY, requireIssue } from './access';
import { activeDirection } from './tools';
import { DIRECTION_LIMITS, type Direction, type SaveDirectionResult } from './contracts';

// Where the request came from. The resolver fills this from the Forge
// invocation context, never from the form, so a caller cannot choose another
// project or pretend to be another user. The values are typed as unknown
// because this module checks them itself instead of trusting the resolver.
export type DirectionCaller = {
  accountId: unknown;
  issueKey: unknown;
  projectKey: unknown;
};

// The form's values after validation: trimmed, within the length limits, and
// with empty optional texts turned into null for the database.
type CheckedInput = {
  baseVersion: number;
  goal: string;
  constraints: string | null;
  agentInstructions: string | null;
  pivotReason: string | null;
};

const fail = (error: string, message: string, direction?: Direction): SaveDirectionResult =>
  (direction ? { ok: false, error, message, direction } : { ok: false, error, message });

// The same answer whether the early check or the INSERT found the conflict.
// It carries the current direction so the form can show what changed.
const staleDirection = (current: Direction, baseVersion: number) =>
  fail(
    'STALE_DIRECTION',
    `The direction is now version ${current.version}, but this form was opened on version ${baseVersion}. ` +
      'Review the current direction, then save again if your change still applies.',
    current
  );

// Check every value the form sent. Returns the cleaned values, or a sentence
// that says what to correct. Nothing is converted from another type: a number
// sent as text, or text sent as a number, is refused instead of guessed at.
function validate(input: unknown): CheckedInput | { problem: string } {
  if (typeof input !== 'object' || input === null) return { problem: 'The direction form sent no values.' };
  const raw = input as Record<string, unknown>;

  const { baseVersion } = raw;
  if (typeof baseVersion !== 'number' || !Number.isSafeInteger(baseVersion) || baseVersion < 0) {
    return { problem: 'baseVersion must be the direction version the form was opened on.' };
  }

  // Trim first, then measure, so spaces around the text never count.
  const texts = { goal: '', constraints: '', agentInstructions: '', pivotReason: '' };
  for (const field of Object.keys(texts) as (keyof typeof texts)[]) {
    const value = raw[field];
    if (typeof value !== 'string') return { problem: `${field} must be text.` };
    texts[field] = value.trim();
    if (texts[field].length > DIRECTION_LIMITS[field]) {
      return {
        problem: `${field} can be at most ${DIRECTION_LIMITS[field]} characters. Yours: ${texts[field].length}.`,
      };
    }
  }
  if (!texts.goal) return { problem: 'goal is required.' };

  // The first direction replaces nothing, so it has no reason and none is
  // stored. Every later change must say why, to keep the history readable.
  const pivot = baseVersion > 0;
  if (pivot && !texts.pivotReason) return { problem: 'pivotReason is required when you change an existing direction.' };

  return {
    baseVersion,
    goal: texts.goal,
    constraints: texts.constraints || null,
    agentInstructions: texts.agentInstructions || null,
    pivotReason: pivot ? texts.pivotReason : null,
  };
}

// Save one new direction version for the caller's project.
//
// Order matters here: context, then the form values, then Jira, then SQL.
// If any step fails or cannot be completed, nothing is written.
export async function changeDirection(input: unknown, caller: DirectionCaller): Promise<SaveDirectionResult> {
  try {
    // 1. The request must come from a signed-in user on a Jira issue whose
    //    key belongs to the panel's project.
    const accountId = typeof caller.accountId === 'string' ? caller.accountId.trim() : '';
    const { issueKey, projectKey } = caller;
    if (!accountId || typeof issueKey !== 'string' || typeof projectKey !== 'string'
        || !ISSUE_KEY.test(issueKey) || !PROJECT_KEY.test(projectKey)
        || issueKey.split('-')[0] !== projectKey) {
      throw new AccessDenied();
    }

    // 2. Refuse bad values before asking Jira or the database anything.
    const checked = validate(input);
    if ('problem' in checked) return fail('INVALID_INPUT', checked.problem);
    const { baseVersion } = checked;

    // 3. Ask Jira, as the signed-in user, on every save. The panel may have
    //    shown the button minutes ago. Since then the user can have lost
    //    access to the issue, or the project can have a different lead.
    //    Provisional policy: only the current project lead may steer.
    const issue = await requireIssue(issueKey);
    if (issue.projectKey !== projectKey) throw new AccessDenied();
    if (!(await isProjectLead(projectKey, accountId))) throw new AccessDenied();

    // 4. Early conflict check. It gives a quick, clear answer in the common
    //    case where someone else saved before this form was submitted.
    const active = await activeDirection(projectKey);
    if (active.version !== baseVersion) return staleDirection(active, baseVersion);

    // 5. The write itself decides who wins. Another save can land between
    //    step 4 and this statement, and Forge SQL has no transactions, so a
    //    separate check could never close that gap. Two things protect it:
    //    - The inner SELECT finds the newest version at the moment of the
    //      INSERT (0 if there is none). The row is only written if that is
    //      still the version the form was opened on.
    //    - The unique key on (project_key, version) rejects a second row for
    //      the same version, also when two saves run at the very same time.
    //    Every value goes through parameter binding, never into the SQL text.
    let saved = false;
    let failure: unknown = new Error('The direction insert wrote no row.');
    try {
      const inserted = await sql
        .prepare<UpdateQueryResponse>(
          `INSERT INTO directions
             (project_key, version, goal, constraints_text, agent_instructions, pivot_reason, created_by)
           SELECT ?, ?, ?, ?, ?, ?, ?
             FROM (SELECT COALESCE(MAX(version), 0) AS version FROM directions WHERE project_key = ?) AS latest
            WHERE latest.version = ?`
        )
        .bindParams(
          projectKey,
          baseVersion + 1,
          checked.goal,
          checked.constraints,
          checked.agentInstructions,
          checked.pivotReason,
          accountId,
          // Parameters of the version check inside the INSERT.
          projectKey,
          baseVersion
        )
        .execute();
      saved = Number(inserted.rows.affectedRows) === 1;
    } catch (error) {
      failure = error;
    }

    // 6. No row written. Look at the active version instead of at the
    //    database's error code, whose location differs between @forge/sql
    //    versions. A newer version means someone else was first. The same
    //    version means the database itself failed, which is reported as an
    //    error and never as another person's change.
    if (!saved) {
      const current = await activeDirection(projectKey);
      if (current.version !== baseVersion) return staleDirection(current, baseVersion);
      throw failure;
    }

    // 7. Return exactly the row this save wrote. Reading "the newest" here
    //    could return an even later version saved by someone else.
    const result = await sql
      .prepare<{
        version: number;
        goal: string;
        constraints_text: string | null;
        agent_instructions: string | null;
        pivot_reason: string | null;
        created_at: string;
      }>(
        `SELECT version, goal, constraints_text, agent_instructions, pivot_reason, created_at
           FROM directions
          WHERE project_key = ? AND version = ?`
      )
      .bindParams(projectKey, baseVersion + 1)
      .execute();
    const row = result.rows[0];
    if (!row) throw new Error('The saved direction could not be read back.');
    return {
      ok: true,
      direction: {
        version: Number(row.version),
        goal: row.goal,
        constraints: row.constraints_text,
        agent_instructions: row.agent_instructions,
        pivot_reason: row.pivot_reason,
        since: row.created_at,
      },
    };
  } catch (error) {
    // Fail closed: every unexpected problem ends here without a success
    // answer. One message covers a hidden issue, a missing issue and a user
    // who is not the lead, so the answer reveals nothing about the issue.
    if (error instanceof AccessDenied) {
      return fail('ACCESS_DENIED', 'Only the Jira project lead can change the direction, from an issue they can open.');
    }
    // Log the kind of error only. The text could contain project details.
    console.error('saveDirection failed:', error instanceof Error ? error.name : 'Unknown error');
    if (error instanceof Error && /doesn't exist|does not exist|no such table/i.test(error.message)) {
      return fail('NOT_READY', 'The database is still being set up. Try again in a minute.');
    }
    // The wording covers the rare case where the row was written but could
    // not be read back: the developer reloads and sees what is really stored.
    return fail('INTERNAL_ERROR', 'The save could not be confirmed. Reload the issue to see the current direction.');
  }
}
