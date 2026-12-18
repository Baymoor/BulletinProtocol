import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyProduction } from '../scripts/verify-release';

const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const merge = 'c'.repeat(40);
const tree = 'd'.repeat(40);
const release = { reviewed: a, merge, checkedOut: merge, tree };

function github(options: { deployed?: string; state?: string; tree?: string; main?: string; empty?: boolean } = {}) {
  const fixtures: Record<string, unknown> = {
    '/deployments?environment=development&per_page=1': options.empty ? [] : [
      { id: 7, environment: 'development', sha: options.deployed ?? a },
    ],
    '/deployments/7/statuses?per_page=1': [{ state: options.state ?? 'success' }],
    [`/git/commits/${a}`]: { tree: { sha: options.tree ?? tree } },
    '/git/ref/heads/main': { object: { sha: options.main ?? merge } },
  };
  return async (path: string) => {
    assert.ok(Object.hasOwn(fixtures, path), 'Unexpected GitHub request: ' + path);
    return fixtures[path];
  };
}

test('Release: promote the tested A even if development has advanced to B', async () => {
  // The fake intentionally has no endpoint for the tip of development.
  await verifyProduction(release, github());
  await assert.rejects(verifyProduction({ ...release, reviewed: b }, github()), /PR head/);
});

test('Release: require a successful deployment of the PR head, even when re-running an older job', async () => {
  for (const state of ['queued', 'failure', 'inactive', 'in_progress', 'error']) {
    await assert.rejects(verifyProduction(release, github({ state })), /successful status/);
  }
  await assert.rejects(verifyProduction(release, github({ empty: true })), /PR head/);
  await assert.rejects(verifyProduction(release, github({ deployed: b })), /PR head/);
  await assert.rejects(verifyProduction(release, async () => { throw new Error('offline'); }), /offline/);
});

test('Release: refuse altered files, superseded main, stale checkout and malformed hashes', async () => {
  await assert.rejects(verifyProduction(release, github({ tree: b })), /changed the tested files/);
  await assert.rejects(verifyProduction(release, github({ main: b })), /newer commit/);
  await assert.rejects(verifyProduction({ ...release, checkedOut: a }, github()), /merged commit/);
  await assert.rejects(verifyProduction({ ...release, reviewed: '../main' }, github()), /valid reviewed/);
});

test('Release: accept the full SHA-256 identifiers used by this repository', async () => {
  const sha = '1'.repeat(64);
  const merged = '2'.repeat(64);
  const shaTree = '3'.repeat(64);
  const read = async (path: string) => {
    if (path === '/git/commits/' + sha) return { tree: { sha: shaTree } };
    return github({ deployed: sha, main: merged })(path);
  };
  await verifyProduction({ reviewed: sha, merge: merged, checkedOut: merged, tree: shaTree }, read);
});
