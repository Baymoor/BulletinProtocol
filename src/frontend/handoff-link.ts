import { view } from '@forge/bridge';
import { ISSUE_KEY } from '../contracts';

export interface HandoffLink {
  issueKey: string;
  handoffId: number;
  clear: () => void;
}

// Only read navigation hints. The resolver validates the project, Jira
// permissions and the handoff's membership of this issue on every read.
export async function readHandoffLink(): Promise<HandoffLink | null> {
  const history = await view.createHistory().catch(() => null);
  let search = history?.location.search;
  if (!search) {
    // Some hosts expose the original query only on the Jira page URL.
    const { extension } = await view.getContext();
    if (!extension.location) return null;
    search = new URL(extension.location).search;
  }
  const query = new URLSearchParams(search);
  const issueKey = query.get('bpIssue');
  const id = query.get('bpHandoff');
  if (query.getAll('bpIssue').length !== 1 || query.getAll('bpHandoff').length !== 1) return null;
  if (!issueKey || !ISSUE_KEY.test(issueKey)) return null;
  if (!id || !/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(Number(id))) return null;

  return {
    issueKey,
    handoffId: Number(id),
    clear: () => {
      query.delete('bpIssue');
      query.delete('bpHandoff');
      if (history) history.replace({ ...history.location, search: query.toString() });
    },
  };
}
