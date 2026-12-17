// Load the Jira issue panel using the same issue visibility check as MCP.

import { makeResolver, type Request } from '@forge/resolver';
import { sql } from '@forge/sql';
import { activeDirection, recordDecision, type HandoffRow } from './tools';
import { isProjectLead, requireIssue } from './access';
import type { DecisionInput, DecisionResult, PanelData, PanelResolvers } from './contracts';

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

    // A project lookup is only necessary for a pending decision. If the lead
    // cannot be determined the issue remains readable but answers stay disabled.
    const hasQuestion = result.rows.some(row => row.status === 'blocked' && row.to_ai === 'human');
    const canAnswer = hasQuestion && await isProjectLead(projectKey, context.accountId).catch(() => false);
    return {
      ready: true,
      canAnswer,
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

async function answerDecision({ context, payload }: Request<DecisionInput>): Promise<DecisionResult> {
  const issueKey: unknown = context.extension?.issue?.key;
  const projectKey: unknown = context.extension?.project?.key;
  if (!context.accountId || typeof issueKey !== 'string' || typeof projectKey !== 'string'
      || issueKey.split('-')[0] !== projectKey) {
    return { ok: false, error: 'ACCESS_DENIED', message: 'Open the question on its Jira issue.' };
  }

  // Never forward the entire bridge payload. Only the four editable fields
  // cross this boundary. Jira rechecks access and the lead before any SQL.
  const result = await recordDecision({
    issueKey,
    replyTo: payload.handoffId,
    directionVersion: payload.directionVersion,
    summary: payload.decision,
    nextPrompt: payload.nextStep,
  }, { accountId: context.accountId });
  return result.ok ? { ok: true, handoff_id: result.handoff_id } : result;
}

export const handler = makeResolver<PanelResolvers>({ getPanelData, answerDecision });
