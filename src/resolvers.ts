// Load the Jira issue panel using the same issue visibility check as MCP.

import { makeResolver, type Request } from '@forge/resolver';
import { readExchanges } from './exchange-read';
import { logOperationFailure } from './operation-error';
import { recordDecision } from './tools';
import { isProjectLead, requireIssue } from './access';
import { activeDirection, changeDirection } from './direction';
import type {
  DecisionInput, DecisionResult, PanelData, PanelResolvers, SaveDirectionInput, SaveDirectionResult,
} from './contracts';

async function getPanelData({ context }: Request): Promise<PanelData> {
  const issueKey: unknown = context.extension?.issue?.key;
  if (!context.accountId || typeof issueKey !== 'string') return { ready: false };

  let stage = 'issue access';
  try {
    // Derive the project from the visible Jira issue. A mismatched panel
    // context must never allow a project direction from another project.
    const { projectKey } = await requireIssue(issueKey);
    if (context.extension.project?.key !== projectKey) return { ready: false };
    stage = 'direction';
    const direction = await activeDirection(projectKey);

    stage = 'handoffs';
    const rows = await readExchanges(issueKey, projectKey, { panel: true, limit: 20 });
    stage = 'panel data';
    const panelReply = (reply: typeof rows[number]['result']) => reply && ({
      id: reply.id, fromAi: reply.from_ai, summary: reply.summary,
      directionVersion: reply.direction_version, createdAt: reply.created_at,
      referenceUrls: reply.reference_urls, outcome: reply.outcome,
      stillNeeded: reply.still_needed,
    });

    // One project lookup decides both buttons. Provisional policy: only the
    // project lead may answer a question or change the direction. If the lead
    // cannot be determined the issue remains readable but both stay disabled.
    // These flags only shape the UI. Each save checks the lead again.
    const canSteer = await isProjectLead(projectKey, context.accountId).catch(() => false);
    const hasQuestion = rows.some(row => row.status === 'blocked' && row.to_ai === 'human');
    const canAnswer = hasQuestion && canSteer;
    return {
      ready: true,
      canAnswer,
      canSteer,
      direction,
      handoffs: rows.map((row) => ({
        id: Number(row.id),
        replyTo: row.parent_id == null ? null : Number(row.parent_id),
        followUpOf: row.follow_up_of,
        referenceUrls: row.reference_urls,
        result: panelReply(row.result),
        review: panelReply(row.review),
        awaitingReview: row.awaiting_review,
        alertLead: row.alert_lead,
        awaitingReassignment: row.awaiting_reassignment,
        unresolved: row.unresolved,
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
    logOperationFailure('getPanelData', stage, error);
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
  // Never forward the entire bridge payload. Only known form fields cross
  // this boundary. The user, issue and project come from the Forge context,
  // which the browser cannot change. changeDirection validates all of them
  // and asks Jira about issue access and the project lead before any SQL.
  return changeDirection({
    baseVersion: payload?.baseVersion,
    goal: payload?.goal,
    constraints: payload?.constraints,
    agentInstructions: payload?.agentInstructions,
    projectSuccess: payload?.projectSuccess,
    taste: payload?.taste,
    pivotReason: payload?.pivotReason,
  }, {
    surface: 'issue',
    accountId: context.accountId,
    issueKey: context.extension?.issue?.key,
    projectKey: context.extension?.project?.key,
  });
}

export const handler = makeResolver<PanelResolvers>({ getPanelData, answerDecision, saveDirection });
