// Load the Jira issue panel using the same issue visibility check as MCP.

import { makeResolver, type Request } from '@forge/resolver';
import { sql } from '@forge/sql';
import { recordDecision, type HandoffRow } from './tools';
import { isProjectLead, requireIssue } from './access';
import { activeDirection, changeDirection } from './direction';
import type {
  DecisionInput, DecisionResult, PanelData, PanelResolvers, SaveDirectionInput, SaveDirectionResult,
} from './contracts';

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
    // The panel only has room for 20 rows. A question still waiting for the
    // developer (blocked AND addressed to 'human') sorts first so that newer
    // messages cannot push it out of view. Other blocked requests are not
    // lifted. Inside each group the newest row still comes first, with the
    // higher ID breaking a tie. Once answered, a question sorts normally.
    // Read the parent's ID from the matching row. Even a damaged link to
    // another issue must never disclose its ID. The primary key also makes
    // this join safe for the 20-row limit, with one result per card.
    const result = await sql
      .prepare<HandoffRow & { direction_goal: string | null }>(
        `SELECT h.id, p.id AS parent_id, h.from_ai, h.to_ai, h.status, h.summary, h.next_prompt,
                h.direction_version, h.created_at, d.goal AS direction_goal
           FROM handoffs h
           LEFT JOIN handoffs p
             ON p.id = h.parent_id AND p.issue_key = h.issue_key AND p.project_key = h.project_key
            AND p.id <> h.id
           LEFT JOIN directions d
             ON d.project_key = h.project_key AND d.version = h.direction_version
          WHERE h.issue_key = ? AND h.project_key = ?
          ORDER BY CASE WHEN h.status = 'blocked' AND h.to_ai = 'human' THEN 0 ELSE 1 END,
                   h.created_at DESC, h.id DESC
          LIMIT 20`
      )
      .bindParams(issueKey, projectKey)
      .execute();

    // One project lookup decides both buttons. Provisional policy: only the
    // project lead may answer a question or change the direction. If the lead
    // cannot be determined the issue remains readable but both stay disabled.
    // These flags only shape the UI. Each save checks the lead again.
    const canSteer = await isProjectLead(projectKey, context.accountId).catch(() => false);
    const hasQuestion = result.rows.some(row => row.status === 'blocked' && row.to_ai === 'human');
    const canAnswer = hasQuestion && canSteer;
    return {
      ready: true,
      canAnswer,
      canSteer,
      direction,
      handoffs: result.rows.map((row) => ({
        id: Number(row.id),
        replyTo: row.parent_id == null ? null : Number(row.parent_id),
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

async function saveDirection({ context, payload }: Request<SaveDirectionInput>): Promise<SaveDirectionResult> {
  // Never forward the entire bridge payload. Only the five form fields cross
  // this boundary. The user, issue and project come from the Forge context,
  // which the browser cannot change. changeDirection validates all of them
  // and asks Jira about issue access and the project lead before any SQL.
  return changeDirection({
    baseVersion: payload?.baseVersion,
    goal: payload?.goal,
    constraints: payload?.constraints,
    agentInstructions: payload?.agentInstructions,
    pivotReason: payload?.pivotReason,
  }, {
    surface: 'issue',
    accountId: context.accountId,
    issueKey: context.extension?.issue?.key,
    projectKey: context.extension?.project?.key,
  });
}

export const handler = makeResolver<PanelResolvers>({ getPanelData, answerDecision, saveDirection });
