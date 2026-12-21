// Load the Jira issue panel using the same issue visibility check as MCP.

import { makeResolver, type Request } from '@forge/resolver';
import { answerIssueQuestion, changeIssueImpact, loadIssue } from './issue-data';
import { changeDirection } from './direction';
import type { DecisionInput, PanelResolvers, SaveDirectionInput, SaveDirectionResult } from './contracts';

function panelCaller({ context }: Request) {
  return {
    accountId: context.accountId,
    projectKey: context.extension?.project?.key,
    issueKey: context.extension?.issue?.key,
  };
}

function answerDecision(request: Request<DecisionInput>) {
  return answerIssueQuestion(panelCaller(request), request.payload);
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

export const handler = makeResolver<PanelResolvers>({
  getPanelData: request => loadIssue(panelCaller(request)),
  changeDecisionImpact: request => changeIssueImpact(panelCaller(request), request.payload),
  answerDecision, saveDirection,
});
