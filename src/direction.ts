// CG-9: set the first project direction, or change it (a "pivot").
//
// The project tab, issue panel and MCP share one direction read. Only
// the two Jira resolvers can publish a direction. MCP exposes no such action.
//
// A direction is never updated. Every save is one INSERT of the next version,
// so earlier versions and the handoffs written under them stay as they were.

import { sql, type UpdateQueryResponse } from '@forge/sql';
import { AccessDenied, isProjectLead, ISSUE_KEY, PROJECT_KEY, requireIssue } from './access';
import { DIRECTION_LIMITS, type Direction, type SaveDirectionResult } from './contracts';
import { validateRepositoryUrl } from './references';

interface DirectionRow {
  version: number;
  goal: string;
  repository_url?: string | null;
  constraints_text: string | null;
  agent_instructions: string | null;
  project_success?: string | null;
  taste?: string | null;
  pivot_reason: string | null;
  created_at: string;
}

// Only call after verifying access to the project or its Jira issue. Read
// the requested version and its predecessor together, so a concurrent pivot
// cannot mix the latest goal with another version's change summary.
export async function readDirection(projectKey: string, version?: number): Promise<Direction | null> {
  // A minor deploy can run before the hourly migration adds new columns.
  // Explicitly allow-list the public fields below. Never
  // return the SQL row itself, which also includes the author's account ID.
  const result = await sql.prepare<DirectionRow>(
    `SELECT *
       FROM directions
      WHERE project_key = ?${version === undefined ? '' : ' AND version <= ?'}
      ORDER BY version DESC
      LIMIT 2`
  ).bindParams(projectKey, ...(version === undefined ? [] : [version])).execute();
  const [row, previous] = result.rows;
  if (!row || (version !== undefined && Number(row.version) !== version)) return null;
  const changed: string[] = [];
  const canCompare = previous && Number(previous.version) + 1 === Number(row.version);
  if (canCompare) {
    if (previous.goal !== row.goal) changed.push('Project goal');
    if (previous.repository_url !== row.repository_url) changed.push('Repository URL');
    if (previous.constraints_text !== row.constraints_text) changed.push('Constraints');
    if (previous.agent_instructions !== row.agent_instructions) changed.push('Agent instructions');
    if (previous.project_success !== row.project_success) changed.push('Project success');
    if (previous.taste !== row.taste) changed.push('Taste');
  }
  return {
    version: Number(row.version),
    ...(canCompare ? { changed_fields: changed } : {}),
    goal: row.goal,
    repository_url: row.repository_url ?? null,
    constraints: row.constraints_text,
    agent_instructions: row.agent_instructions,
    project_success: row.project_success ?? null,
    taste: row.taste ?? null,
    pivot_reason: row.pivot_reason,
    since: row.created_at,
  };
}

export async function activeDirection(projectKey: string): Promise<Direction> {
  return (await readDirection(projectKey)) ?? {
    version: 0, goal: null, repository_url: null, constraints: null, agent_instructions: null,
    project_success: null, taste: null, pivot_reason: null, since: null,
  };
}

// Where the request came from. The resolver fills this from the Forge
// invocation context, never from the form, so a caller cannot choose another
// project or pretend to be another user. The values are typed as unknown
// because this module checks them itself instead of trusting the resolver.
export type DirectionCaller = {
  accountId: unknown;
  projectKey: unknown;
} & ({ surface: 'issue'; issueKey: unknown } | { surface: 'project' });

// The form's values after validation: trimmed, within the length limits, and
// with empty optional texts turned into null for the database.
type CheckedInput = {
  baseVersion: number;
  goal: string;
  repositoryUrl?: string | null;
  constraints: string | null;
  agentInstructions: string | null;
  projectSuccess?: string | null;
  taste?: string | null;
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
  const texts = {
    goal: '', repositoryUrl: '', constraints: '', agentInstructions: '', projectSuccess: '', taste: '', pivotReason: '',
  };
  for (const field of Object.keys(texts) as (keyof typeof texts)[]) {
    const value = raw[field];
    if (value === undefined && (field === 'repositoryUrl' || field === 'projectSuccess' || field === 'taste')) continue;
    if (typeof value !== 'string') return { problem: `${field} must be text.` };
    texts[field] = value.trim();
    if (texts[field].length > DIRECTION_LIMITS[field]) {
      return {
        problem: `${field} can be at most ${DIRECTION_LIMITS[field]} characters. Yours: ${texts[field].length}.`,
      };
    }
  }
  if (!texts.goal) return { problem: 'goal is required.' };
  if (texts.repositoryUrl) {
    const repository = validateRepositoryUrl(texts.repositoryUrl);
    if (!repository.ok) return { problem: repository.message };
    texts.repositoryUrl = repository.url;
  }

  // The first direction replaces nothing, so it has no reason and none is
  // stored. Every later change must say why, to keep the history readable.
  const pivot = baseVersion > 0;
  if (pivot && !texts.pivotReason) return { problem: 'pivotReason is required when you change an existing direction.' };

  return {
    baseVersion,
    goal: texts.goal,
    constraints: texts.constraints || null,
    agentInstructions: texts.agentInstructions || null,
    // Older clients omit these fields. Preserve them on a pivot, while
    // allowing a lead to explicitly clear one with an empty string.
    repositoryUrl: raw.repositoryUrl === undefined ? undefined : texts.repositoryUrl || null,
    projectSuccess: raw.projectSuccess === undefined ? undefined : texts.projectSuccess || null,
    taste: raw.taste === undefined ? undefined : texts.taste || null,
    pivotReason: pivot ? texts.pivotReason : null,
  };
}

// Save one new direction version for the caller's project.
//
// Order matters here: context, then the form values, then Jira, then SQL.
// If any step fails or cannot be completed, nothing is written.
export async function changeDirection(input: unknown, caller: DirectionCaller): Promise<SaveDirectionResult> {
  try {
    // The resolver supplies the entry point. Missing issue context must
    // never turn a panel invocation into a project-level request.
    const accountId = typeof caller.accountId === 'string' ? caller.accountId.trim() : '';
    const { projectKey } = caller;
    if (!accountId || typeof projectKey !== 'string' || !PROJECT_KEY.test(projectKey)) {
      throw new AccessDenied();
    }
    const issueKey = caller.surface === 'issue' ? caller.issueKey : undefined;
    if (caller.surface !== 'project' && (typeof issueKey !== 'string' || !ISSUE_KEY.test(issueKey)
        || issueKey.split('-')[0] !== projectKey)) {
      throw new AccessDenied();
    }

    // 2. Refuse bad values before asking Jira or the database anything.
    const checked = validate(input);
    if ('problem' in checked) return fail('INVALID_INPUT', checked.problem);
    const { baseVersion } = checked;

    // Both entry points recheck Browse Projects and the current lead via
    // Jira as the signed-in user. An issue panel also needs issue access.
    if (typeof issueKey === 'string') {
      const issue = await requireIssue(issueKey);
      if (issue.projectKey !== projectKey) throw new AccessDenied();
    }
    if (!(await isProjectLead(projectKey, accountId))) throw new AccessDenied();

    // 4. Early conflict check. It gives a quick, clear answer in the common
    //    case where someone else saved before this form was submitted.
    const active = await activeDirection(projectKey);
    if (active.version !== baseVersion) return staleDirection(active, baseVersion);

    const success = checked.projectSuccess === undefined ? active.project_success : checked.projectSuccess;
    const taste = checked.taste === undefined ? active.taste : checked.taste;
    const repositoryUrl = checked.repositoryUrl === undefined ? active.repository_url : checked.repositoryUrl;

    // Omit empty fields introduced by later migrations. That keeps normal
    // saves working while the site upgrades. A nonempty field must be part
    // of this same INSERT, even if it means waiting for its column to exist.
    // Only the fixed names below enter the SQL. All values remain bound.
    const extraFields: Record<string, string | null> = {};
    if (success || taste) {
      extraFields.project_success = success ?? null;
      extraFields.taste = taste ?? null;
    }
    if (repositoryUrl) extraFields.repository_url = repositoryUrl;
    const extraColumns = Object.keys(extraFields).map(name => ', ' + name).join('');
    const extraValues = Object.values(extraFields);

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
             (project_key, version, goal, constraints_text, agent_instructions, pivot_reason, created_by${extraColumns})
           SELECT ?, ?, ?, ?, ?, ?, ?${', ?'.repeat(extraValues.length)}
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
          ...extraValues,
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
    const direction = await readDirection(projectKey, baseVersion + 1);
    if (!direction) throw new Error('The saved direction could not be read back.');
    return { ok: true, direction };
  } catch (error) {
    // Fail closed: every unexpected problem ends here without a success
    // answer. One message covers a hidden issue, a missing issue and a user
    // who is not the lead, so the answer reveals nothing about the issue.
    if (error instanceof AccessDenied) {
      return fail('ACCESS_DENIED', 'Only the current Jira project lead with access can change the direction.');
    }
    // Log the kind of error only. The text could contain project details.
    console.error('saveDirection failed:', error instanceof Error ? error.name : 'Unknown error');
    if (error instanceof Error && (/doesn't exist|does not exist|no such table|unknown column|has no column named/i.test(error.message)
      || (error as { context?: { debug?: { errno?: number } } }).context?.debug?.errno === 1054)) {
      return fail('NOT_READY', 'The database is still being set up. Keep your draft open and try again after the next database update.');
    }
    // The wording covers the rare case where the row was written but could
    // not be read back: the developer reloads and sees what is really stored.
    return fail('INTERNAL_ERROR', 'The save could not be confirmed. Refresh to see the current direction.');
  }
}
