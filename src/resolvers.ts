// Load the Jira issue panel using the same issue visibility check as MCP.

import { makeResolver, type Request } from '@forge/resolver';
import { getAppContext } from '@forge/api';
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

// Build links only after Jira confirms the viewer can read this issue.
// Relative paths stay on the current site. Forge supplies the installation's
// app and environment identifiers, so DEV links cannot point at production.
async function getPanelData(request: Request) {
  const caller = panelCaller(request);
  const data = await loadIssue(caller);
  const type = request.context.extension?.project?.type;
  if (!data.ready || !data.handoffs.length || typeof type !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(type)) {
    return data;
  }
  try {
    const { appAri, environmentAri } = getAppContext();
    // Jira's web addresses use another word for two of the project types.
    const section = type === 'business' ? 'core' : type === 'service_desk' ? 'servicedesk' : type;
    const page = `/jira/${section}/projects/${caller.projectKey}/apps/${appAri.appId}/${environmentAri.environmentId}`;
    for (const handoff of data.handoffs) {
      handoff.boardUrl = `${page}?bpIssue=${caller.issueKey}&bpHandoff=${handoff.id}`;
    }
  } catch {
    // Missing route metadata should never hide the issue history.
    console.warn('Jira handoff links unavailable: missing Forge app context');
  }
  return data;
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
    repositoryUrl: payload?.repositoryUrl,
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
  getPanelData,
  changeDecisionImpact: request => changeIssueImpact(panelCaller(request), request.payload),
  answerDecision, saveDirection,
});
