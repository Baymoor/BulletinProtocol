import { asUser, route } from '@forge/api';
import type { Request } from '@forge/resolver';
import { sql } from '@forge/sql';
import { ISSUE_KEY, requireProject } from './access';
import type { BoardData, BoardItem } from './contracts';
import { logOperationFailure } from './operation-error';
import { HAS_LEAD_ANSWER } from './exchange-read';

type IssueTitle = { key: string; fields?: { project?: { key?: string }; summary?: string } };
interface Totals {
  issue_key: string;
  total: number;
  completed: number;
  decisions: number;
  unresolved: number;
  unassigned: number;
}

// Jira checks issue security in the viewer's session. A returned key can
// differ after a move. Never attach old handoff data to a redirected issue,
// forward issueErrors or expose the number of unreturned keys to the browser.
async function visibleTitles(projectKey: string, keys: string[]) {
  const titles = new Map<string, string>();
  const candidates = new Set(keys.filter(key => ISSUE_KEY.test(key) && key.split('-')[0] === projectKey));
  if (!candidates.size) return titles;
  const response = await asUser().requestJira(route`/rest/api/3/issue/bulkfetch`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ issueIdsOrKeys: [...candidates], fields: ['project', 'summary'] }),
  });
  if (!response.ok) throw new Error('Jira board access unavailable');
  const data: { issues: IssueTitle[] } = await response.json();
  for (const issue of data.issues) {
    if (candidates.has(issue.key) && issue.fields?.project?.key === projectKey) {
      titles.set(issue.key, issue.fields.summary?.trim() || 'Untitled work item');
    }
  }
  return titles;
}

async function summarize(projectKey: string, titles: Map<string, string>): Promise<BoardItem[]> {
  if (!titles.size) return [];
  const keys = [...titles.keys()];
  // Count every published request, including ones outside the panel's page.
  // A lead's answer is a child message. Its legacy open status must never
  // reopen a completed card. A saved review wins over a stale cached status.
  const result = await sql.prepare<Totals>(
    `SELECT h.issue_key, COUNT(*) AS total,
        SUM(CASE WHEN v.id IS NOT NULL OR h.status = 'done' OR (${HAS_LEAD_ANSWER}) THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN v.id IS NULL AND h.status = 'blocked' AND h.to_ai = 'human'
          AND NOT (${HAS_LEAD_ANSWER}) THEN 1 ELSE 0 END) AS decisions,
        SUM(CASE WHEN v.outcome = 'follow_up' AND v.next_agent IS NULL AND v.alert_lead = 1 THEN 1 ELSE 0 END) AS unresolved,
        SUM(CASE WHEN v.id IS NULL AND h.status = 'open' AND h.to_ai = 'unassigned' THEN 1 ELSE 0 END) AS unassigned
       FROM handoffs h
       LEFT JOIN handoff_replies v ON v.handoff_id = h.id AND v.issue_key = h.issue_key
         AND v.kind = 'review' AND v.published = 1
      WHERE h.project_key = ? AND h.issue_key IN (${keys.map(() => '?').join(', ')})
        AND h.published = 1 AND h.parent_id IS NULL
      GROUP BY h.issue_key`
  ).bindParams(projectKey, ...keys).execute();
  const items: BoardItem[] = [];
  for (const row of result.rows) {
    const title = titles.get(row.issue_key);
    if (!title) continue;
    // SQL aggregates can arrive as strings. Separate stopped attempts from
    // successful closures so a fourth failure remains visible to the lead.
    const decisions = Number(row.decisions);
    const unresolved = Number(row.unresolved);
    const unassigned = Number(row.unassigned);
    const completed = Number(row.completed) - unresolved;
    const active = Number(row.total) - Number(row.completed) - decisions - unassigned;
    const lane = decisions || unresolved || unassigned ? 'attention' : active ? 'progress' : 'completed';
    items.push({ issueKey: row.issue_key, title, lane, active, decisions, completed, unresolved, unassigned });
  }
  return items;
}

// The browser never supplies a project key or a list of issues to enumerate.
// Read keys only after project authorization, then fetch counts only for
// issues Jira returned. A failed batch discards the entire partial result.
export async function getBoard({ context }: Request): Promise<BoardData> {
  const key: unknown = context.extension?.project?.key;
  if (typeof key !== 'string' || typeof context.accountId !== 'string' || !context.accountId.trim()) {
    return { ready: false };
  }
  try {
    await requireProject(key);
    const items: BoardItem[] = [];
    let after = '';
    for (;;) {
      const { rows } = await sql.prepare<{ issue_key: string }>(
        `SELECT DISTINCT issue_key FROM handoffs
          WHERE project_key = ? AND published = 1 AND parent_id IS NULL AND issue_key > ?
          ORDER BY issue_key LIMIT 100`
      ).bindParams(key, after).execute();
      const titles = await visibleTitles(key, rows.map(row => row.issue_key));
      items.push(...await summarize(key, titles));
      if (rows.length < 100) break;
      after = rows[rows.length - 1].issue_key;
    }
    return { ready: true, items };
  } catch (error) {
    logOperationFailure('getBoard', 'authorized issue summaries', error);
    return { ready: false };
  }
}
