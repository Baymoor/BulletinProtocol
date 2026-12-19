// Local domain rules for a pull-based work queue. These functions cannot
// wake an agent or give it access to Jira. The caller must filter the data
// by current issue permission before passing any rows to this module.
export type Agent = 'claude' | 'chatgpt' | 'gemini';
export type Weight = 1 | 2 | 3 | 4 | 5;

export interface Priority {
  suggested: Weight;
  // Only an authorized project-lead operation may write this value.
  // Store it separately so a later agent suggestion cannot erase it.
  leadOverride?: Weight;
}

export interface WorkItem {
  id: number;
  issueKey: string;
  createdAtMs: number;
  assignedTo: Agent | null;
  kind: 'work' | 'review';
  state: 'ready' | 'blocked' | 'awaiting-reassignment' | 'done';
  published: boolean;
  directionVersion: number;
  priority: Priority;
}

export interface VisibleIssue {
  directionVersion: number;
  priority: Priority;
}

// The resolver supplies these identities after checking Jira access. Never
// construct this context from a client-supplied role or agent display name.
interface Actor {
  accountId: string;
  projectLeadId?: string;
}

function isLead(actor: Actor): boolean {
  return Boolean(actor.accountId.trim()) && actor.accountId === actor.projectLeadId;
}

// For the single-operator MVP the agent label is self-reported. A matching
// name is insufficient without the original authenticated Jira account.
export function canReview(
  original: { accountId: string; agent: Agent },
  reviewer: Actor & ({ via: 'jira' } | { via: 'mcp'; agent: Agent }),
): boolean {
  if (reviewer.via === 'jira') return isLead(reviewer);
  return Boolean(reviewer.accountId.trim()) && reviewer.accountId === original.accountId
    && reviewer.agent === original.agent;
}

function validateWeight(value: Weight): Weight {
  if (!Number.isInteger(value) || value < 1 || value > 5) {
    throw new RangeError('Priority must be an integer from 1 to 5.');
  }
  return value;
}

// An agent can relay a requested priority as a suggestion. The lead can
// change or clear an override through an authenticated lead action. Keep
// the latest suggestion so clearing the override restores the current one.
export function suggestPriority(priority: Priority, suggested: Weight): Priority {
  return { ...priority, suggested: validateWeight(suggested) };
}

export function setLeadPriority(priority: Priority, override: Weight | null, actor: Actor): Priority {
  if (!isLead(actor)) throw new Error('ACCESS_DENIED');
  if (override === null) return { suggested: priority.suggested };
  return { suggested: priority.suggested, leadOverride: validateWeight(override) };
}

function weight(priority: Priority): number {
  return validateWeight(priority.leadOverride ?? priority.suggested);
}

// Rank the full eligible set before taking a page. Otherwise old results
// can disappear behind unrelated new posts before we even see them.
export function workQueue(
  agent: Agent, issues: ReadonlyMap<string, VisibleIssue>, items: readonly WorkItem[],
): WorkItem[] {
  const eligible: { item: WorkItem; score: number }[] = [];
  for (const item of items) {
    const issue = issues.get(item.issueKey);
    if (!issue || !item.published || item.state !== 'ready' || item.assignedTo !== agent) continue;
    // A prior result remains available to review after a pivot. Old work
    // must be reconsidered and a review write must use the active version.
    if (item.kind === 'work' && item.directionVersion !== issue.directionVersion) continue;
    eligible.push({ item, score: weight(issue.priority) + weight(item.priority) });
  }
  return eligible.sort((a, b) =>
    Number(b.item.kind === 'review') - Number(a.item.kind === 'review')
    || b.score - a.score
    || a.item.createdAtMs - b.item.createdAtMs
    || a.item.id - b.item.id
  ).map(entry => entry.item);
}

// Called only for a newly confirmed failure. Re-reading a result, transport
// retries and unavailable assignees do not count as additional attempts.
export function afterFailedAttempt(
  failed: 1 | 2 | 3 | 4,
  original: Agent,
  assignee: Agent,
  available: ReadonlySet<Agent>,
) {
  if (!Number.isInteger(failed) || failed < 1 || failed >= 4) {
    return { state: 'stopped', alertLead: true } as const;
  }
  const target = failed === 1 ? assignee
    : failed === 2 ? [...available].find(agent => agent !== original && agent !== assignee)
    : original;
  if (!target || !available.has(target)) {
    return { state: 'awaiting-reassignment', alertLead: true } as const;
  }
  return { state: 'ready', assignedTo: target, alertLead: failed === 2 } as const;
}

// Identity here is a Jira account checked on the server. An agent's typed
// name cannot grant lead rights. Reassignment keeps the current attempt.
export function reassignWaitingItem(
  item: WorkItem, target: Agent, actor: Actor,
): WorkItem {
  if (!isLead(actor)) throw new Error('ACCESS_DENIED');
  if (item.state !== 'awaiting-reassignment' || item.kind !== 'work' || !item.published) {
    throw new Error('NOT_PENDING');
  }
  return { ...item, assignedTo: target, state: 'ready' };
}
