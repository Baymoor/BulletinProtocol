import { readExchanges } from './exchange-read';
import { overrideDecisionImpact, pendingDecisions } from './decision-impact';
import { logOperationFailure } from './operation-error';
import { recordDecision } from './tools';
import { ISSUE_KEY, PROJECT_KEY, isProjectLead, needsConsent, requireIssue } from './access';
import { activeDirection } from './direction';
import type {
  DecisionInput, DecisionResult, ImpactInput, ImpactResult, PanelData,
} from './contracts';

// The panel gets its issue key from Forge. The board gets a selection from
// the browser, so both paths must verify it against the signed project and
// then ask Jira for the current user's access before reading any details.
export interface IssueCaller {
  accountId: unknown;
  projectKey: unknown;
  issueKey: unknown;
}

function validCaller(caller: IssueCaller): caller is { accountId: string; projectKey: string; issueKey: string } {
  const { accountId, projectKey, issueKey } = caller;
  return typeof accountId === 'string' && Boolean(accountId.trim())
    && typeof projectKey === 'string' && PROJECT_KEY.test(projectKey)
    && typeof issueKey === 'string' && ISSUE_KEY.test(issueKey) && issueKey.split('-')[0] === projectKey;
}

export async function loadIssue(caller: IssueCaller, handoffId?: number): Promise<PanelData> {
  if (!validCaller(caller)) return { ready: false };
  // A shared URL only selects a record. Never use it to establish access.
  if (handoffId !== undefined && (!Number.isSafeInteger(handoffId) || handoffId < 1)) {
    return { ready: false };
  }
  const { issueKey, accountId } = caller;
  let stage = 'issue access';
  try {
    // Derive the project from the visible Jira issue. A mismatched panel
    // context must never allow a project direction from another project.
    const { projectKey } = await requireIssue(issueKey);
    if (caller.projectKey !== projectKey) return { ready: false };
    stage = 'direction';
    const direction = await activeDirection(projectKey);

    stage = 'handoffs';
    const rows = await readExchanges(issueKey, projectKey, { panel: true, limit: 20, handoffId });
    if (handoffId !== undefined && !rows.length) return { ready: false };
    stage = 'decision impact';
    const hasQuestion = rows.some(row => row.status === 'blocked' && row.to_ai === 'human');
    // Use the same assessment as list-handoffs. Read all visible questions
    // together so a page of questions never needs one SQL call per card.
    const pending = hasQuestion ? await pendingDecisions(projectKey, issueKey) : [];
    const impacts = new Map(pending.map(({ id, ...impact }) => [id, impact]));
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
    const canSteer = await isProjectLead(projectKey, accountId).catch(() => false);
    const canAnswer = hasQuestion && canSteer;
    return {
      ready: true,
      canAnswer,
      canSteer,
      direction,
      handoffs: rows.map((row) => ({
        id: Number(row.id),
        impact: impacts.get(Number(row.id)),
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
    if (needsConsent(error)) throw error;
    logOperationFailure('getPanelData', stage, error);
    return { ready: false };
  }
}

export async function changeIssueImpact(caller: IssueCaller, input: ImpactInput): Promise<ImpactResult> {
  if (!validCaller(caller)) {
    return { ok: false, error: 'ACCESS_DENIED', message: 'Open the question on its Jira issue.' };
  }
  // The service rechecks Jira access, lead, version and question at save time.
  return overrideDecisionImpact(caller, {
    issueKey: caller.issueKey,
    handoffId: input?.handoffId,
    directionVersion: input?.directionVersion,
    blocksAll: input?.blocksAll,
  });
}

export async function answerIssueQuestion(caller: IssueCaller, payload: DecisionInput): Promise<DecisionResult> {
  if (!validCaller(caller)) {
    return { ok: false, error: 'ACCESS_DENIED', message: 'Open the question on its Jira issue.' };
  }
  if (!payload || !Number.isSafeInteger(payload.handoffId) || payload.handoffId < 1) {
    return { ok: false, error: 'INVALID_INPUT', message: 'Select a pending question.' };
  }
  const { issueKey, accountId } = caller;

  // Never forward the entire bridge payload. Only the four editable fields
  // cross this boundary. Jira rechecks access and the lead before any SQL.
  const result = await recordDecision({
    issueKey,
    replyTo: payload.handoffId,
    directionVersion: payload.directionVersion,
    summary: payload.decision,
    nextPrompt: payload.nextStep,
  }, { accountId });
  return result.ok ? { ok: true, handoff_id: result.handoff_id } : result;
}
