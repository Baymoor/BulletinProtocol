// Only Forge supplies the project and actor. The board may select a Jira
// issue, but the shared issue service verifies its project and permissions.
import { makeResolver, type Request } from '@forge/resolver';
import { needsConsent, requireProject } from './access';
import { activeDirection, changeDirection, readDirection } from './direction';
import { getBoard } from './board';
import { answerIssueQuestion, changeIssueImpact, loadIssue } from './issue-data';
import type { BoardDecisionInput, ProjectData, ProjectResolvers, SaveDirectionInput } from './contracts';

async function getProjectData({ context, payload }: Request<{ earlierVersion?: number }>): Promise<ProjectData> {
  const key: unknown = context.extension?.project?.key;
  const accountId: unknown = context.accountId;
  const version = payload?.earlierVersion;
  if (typeof key !== 'string' || typeof accountId !== 'string' || !accountId.trim()
      || (version !== undefined && (!Number.isSafeInteger(version) || version < 1))) {
    return { ready: false };
  }
  try {
    // GET project as the caller checks Browse Projects. Jira also returns
    // the lead, so a separate request to decide button visibility is needless.
    const project = await requireProject(key);
    const direction = await activeDirection(key);
    let earlier = null;
    if (version !== undefined) {
      if (version >= direction.version) return { ready: false };
      earlier = await readDirection(key, version);
      if (!earlier) return { ready: false };
    }
    return { ready: true, projectKey: key, direction, earlier, canSteer: project.lead?.accountId === accountId };
  } catch (error) {
    if (needsConsent(error)) throw error;
    console.error('getProjectData failed:', error instanceof Error ? error.name : 'Unknown error');
    return { ready: false };
  }
}

function saveProjectDirection({ context, payload }: Request<SaveDirectionInput>) {
  // changeDirection validates the editable fields and rechecks the
  // lead. A claimed account, issue or project inside the draft has no role.
  return changeDirection(payload, {
    surface: 'project',
    accountId: context.accountId,
    projectKey: context.extension?.project?.key,
  });
}

function boardCaller({ context, payload }: Request<{ issueKey: string }>) {
  return {
    accountId: context.accountId,
    projectKey: context.extension?.project?.key,
    issueKey: payload?.issueKey,
  };
}

export const handler = makeResolver<ProjectResolvers>({
  getProjectData, saveProjectDirection, getBoard,
  getBoardItem: request => loadIssue(boardCaller(request), request.payload?.handoffId),
  changeBoardImpact: request => changeIssueImpact(boardCaller(request), request.payload),
  answerBoardDecision: (request: Request<BoardDecisionInput>) =>
    answerIssueQuestion(boardCaller(request), request.payload),
});
