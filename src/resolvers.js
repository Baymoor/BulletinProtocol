// Backend for the Jira issue panel. Read-only for now: the Pivot button and
// the storage manager are the next things to add here.

import Resolver from '@forge/resolver';
import { sql } from '@forge/sql';
import { activeDirection } from './tools';

const resolver = new Resolver();

resolver.define('getPanelData', async ({ context }) => {
  const issueKey = context.extension.issue.key;
  const projectKey = context.extension.project.key;

  try {
    const direction = await activeDirection(projectKey);

    // JOIN without a foreign key: shows the goal each brief was written under.
    const result = await sql
      .prepare(
        `SELECT h.id, h.from_ai, h.to_ai, h.status, h.summary, h.next_prompt,
                h.direction_version, h.created_at, d.goal AS direction_goal
           FROM handoffs h
           LEFT JOIN directions d
             ON d.project_key = h.project_key AND d.version = h.direction_version
          WHERE h.issue_key = ?
          ORDER BY h.created_at DESC, h.id DESC
          LIMIT 20`
      )
      .bindParams(issueKey)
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
    console.error('getPanelData failed:', error?.code, error?.message);
    return { ready: false };
  }
});

export const handler = resolver.getDefinitions();
