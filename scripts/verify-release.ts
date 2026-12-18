import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

// A PR merge normally creates a different commit ID. Its Git tree identifies
// every tracked path and its contents, so we can detect a conflict resolution
// or a new main change that would alter what the developer actually tested.
interface Candidate {
  reviewed: string;
  merge: string;
  checkedOut: string;
  tree: string;
}

type ReadGitHub = (path: string) => Promise<unknown>;
// Git repositories can use either SHA-1 or SHA-256 object IDs.
const validSha = (value: string) => /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(value);

export async function verifyProduction(candidate: Candidate, read: ReadGitHub) {
  const { reviewed, merge, checkedOut, tree } = candidate;
  if (![reviewed, merge, checkedOut, tree].every(validSha) || merge !== checkedOut ||
      reviewed.length !== merge.length || tree.length !== merge.length) {
    throw new Error('Expected the exact merged commit and a valid reviewed revision.');
  }

  // GitHub records environment deployments even when a job fails. Check the
  // latest attempt AND its status. Never silently fall back to an older run.
  const deployments = await read('/deployments?environment=development&per_page=1');
  const last = Array.isArray(deployments) && deployments[0];
  if (!last || !Number.isSafeInteger(last.id) || last.id < 1 ||
      last.environment !== 'development' || last.sha !== reviewed) {
    throw new Error('The PR head must be the revision last deployed to development.');
  }
  const statuses = await read(`/deployments/${last.id}/statuses?per_page=1`);
  if (!Array.isArray(statuses) || statuses[0]?.state !== 'success') {
    throw new Error('The last development deployment has no successful status.');
  }

  const tested = await read(`/git/commits/${reviewed}`) as { tree?: { sha?: string } };
  if (tested?.tree?.sha !== tree) {
    throw new Error('The merge changed the tested files. Deploy and review the combined code first.');
  }
  const main = await read('/git/ref/heads/main') as { object?: { sha?: string } };
  if (main?.object?.sha !== merge) throw new Error('A newer commit is on main. Refusing an old deployment.');
}

async function run() {
  const env = process.env;
  const gitId = (revision: string) =>
    execFileSync('git', ['rev-parse', revision], { encoding: 'utf8' }).trim();
  const checkedOut = gitId('HEAD');
  if (checkedOut !== env.GITHUB_SHA) throw new Error('Checkout differs from the event revision.');

  if (env.FORGE_TARGET === 'development') {
    if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/development') {
      throw new Error('Select development when starting a manual test deployment.');
    }
  } else if (env.FORGE_TARGET === 'production' && env.GITHUB_EVENT_NAME === 'pull_request' &&
             env.GITHUB_REF === 'refs/heads/main') {
    if (!env.GH_TOKEN || !env.GITHUB_API_URL || !env.GITHUB_REPOSITORY) throw new Error('Missing GitHub context.');
    await verifyProduction({
      reviewed: env.REVIEWED_SHA ?? '', merge: env.MERGE_SHA ?? '', checkedOut, tree: gitId('HEAD^{tree}'),
    }, async path => {
      const response = await fetch(env.GITHUB_API_URL + '/repos/' + env.GITHUB_REPOSITORY + path, {
        headers: { Authorization: 'Bearer ' + env.GH_TOKEN, Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(15_000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error('Cannot verify release with GitHub. HTTP ' + response.status);
      return response.json();
    });
  } else {
    throw new Error('Unsupported deployment trigger or target.');
  }

  if (env.GITHUB_STEP_SUMMARY) {
    const source = env.FORGE_TARGET === 'production' ? env.REVIEWED_SHA : checkedOut;
    appendFileSync(env.GITHUB_STEP_SUMMARY, 'Review revision: ' + source + '\n\n');
  }
}

if (require.main === module) {
  run().catch(error => {
    console.error(error instanceof Error ? error.message : 'Release verification failed.');
    process.exitCode = 1;
  });
}
