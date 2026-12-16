// Load the Jira issue panel using the same issue visibility check as MCP.

import { makeResolver, type Request } from '@forge/resolver';
import { sql } from '@forge/sql';
import { activeDirection, type HandoffRow } from './tools.ts';
import { requireIssue } from './access.ts';
import type { PanelData, PanelResolvers } from './contracts.ts';

async function getPanelData({ context }: Request): Promise<PanelData> {
  const issueKey: unknown = context.extension?.issue?.key;
  if (!context.accountId || typeof issueKey !== 'string') return { ready: false };

  try {
    // Derive the project from the visible Jira issue. A mismatched panel
    // context must never allow a project direction from another project.
    const { projectKey } = await requireIssue(issueKey);
    if (context.extension.project?.key !== projectKey) return { ready: false };
    const direction = await activeDirection(projectKey);

    // JOIN without a foreign key: shows the goal each brief was written under.
    const result = await sql
      .prepare<Omit<HandoffRow, 'parent_id'> & { direction_goal: string | null }>(
        `SELECT h.id, h.from_ai, h.to_ai, h.status, h.summary, h.next_prompt,
                h.direction_version, h.created_at, d.goal AS direction_goal
           FROM handoffs h
           LEFT JOIN directions d
             ON d.project_key = h.project_key AND d.version = h.direction_version
          WHERE h.issue_key = ? AND h.project_key = ?
          ORDER BY h.created_at DESC, h.id DESC
          LIMIT 20`
      )
      .bindParams(issueKey, projectKey)
      .execute();

    return {
      ready: true,
      direction,
      handoffs: result.rows.map((row) => ({
        id: Number(row.id),
        fromAi: row.from_ai,
        toAi: row.to_ai,
        status: row.status,
        summary: row.summary,
        nextPrompt: row.next_prompt,
        directionVersion: Number(row.direction_version),
        directionGoal: row.direction_goal,
        prePivot: Number(row.direction_version) < direction.version,
        createdAt: row.created_at,
      })),
    };
  } catch (error) {
    console.error('getPanelData failed:', error instanceof Error ? error.name : 'Unknown error');
    return { ready: false };
  }
}

export const handler = makeResolver<PanelResolvers>({ getPanelData });
