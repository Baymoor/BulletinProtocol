# Testing and development delivery

Use Node.js 24 (24.23 or newer in the 24.x line). From the root of your own checkout, run these commands.

```sh
npm ci --ignore-scripts
npm run check
```

The same command works for a developer, a coding agent and GitHub Actions. It compiles the app and tests with strict TypeScript checks into the ignored `dist` folder, then runs the Node test runner. Use `npm run typecheck` to check types alone. The suite uses Node's experimental module mocks to replace Forge services and an in-memory SQLite database to run the application's SQL. It never needs a site, secrets or a live installation.

Use the [test plan and result template](test-plan.md) to trace each requirement to a check and record the outcome.

## What counts as evidence

| Check | Who runs it | What to record |
| --- | --- | --- |
| Local regression | Developer or agent | Branch, commit, command, pass count and any failures. The tests cover model input, visibility, replies, stale versions, the panel resolver and attachments. |
| Live integration | Two independently connected clients | Follow [the CG-8 check](domain/domain-model.md#first-cross-provider-check-cg-8). Compare sender and receiver values after retrieval, then repeat in reverse. Verify the Jira issue panel. |
| Permissions | Developer with separate test accounts | Run the permitted and denied cases in [N2](requirements.md#proposed-quality-targets). Check that a user denied one issue can still read another permitted issue in the same project. Check stored records after denials. |
| User experience | Developer in Jira | Check empty, populated, loading, denied, retry and refresh behaviour. Verify blocked questions and pre-pivot labels remain understandable without colour. |

Use synthetic data. Keep client approval URLs, account details and private work out of commits, test fixtures and screenshots. Report checks that need Jira as pending until they run on a site.

## GitHub Actions

[The workflow](../.github/workflows/bulletin.yml) runs the same TypeScript and behaviour checks on branch pushes, pull requests into `development` or `main`, and manual runs. Ordinary checks use a read-only repository token without Forge secrets.

### One-time setup

1. Review the workflow on the default branch before using the [Run workflow button](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow). The first setup must preserve the production review requirement. An initial workflow-only change does not constitute a tested release.
2. Configure [GitHub environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) named `development` and `production`. Restrict them to the branches `development` and `main`, respectively. Store `FORGE_EMAIL` and `FORGE_API_TOKEN` in each environment following [Atlassian's setup instructions](https://developer.atlassian.com/platform/forge/set-up-cicd/). Grant the minimum Forge permissions needed. Keep credentials out of Git and logs.
3. Require passing checks and a pull request before merging into `main`. Reserve release merges for the human owner. GitHub sees the authenticated account, so an agent sharing the owner's credentials must never approve or merge a release. Use separate credentials or an independent environment reviewer for stronger enforcement.
4. Confirm the Forge development installation and target site. Installation and permission upgrades are separate operations.

### Reviewing a single version

1. Integrate passing changes into `development`. When the owner is ready, use **Actions → Bulletin Protocol → Run workflow** and select **development**. Save the full revision A from the job summary. The workflow rechecks it, runs Forge lint and deploys to Forge development.
2. Leave the Jira test site on A while other changes reach `development`. A push alone only runs checks. Avoid local deployments to the same site during review because GitHub cannot track those changes.
3. [Run the walkthrough](test-plan.md#human-decision-across-a-pivot) and record expected and observed behaviour. If a fix is required, review a newly deployed revision and retain the original result.
4. On approval, create a release branch at A, even if `development` is now at B. Open a same-repository pull request from that fixed branch into `main`. The owner reviews the change and merges it. Direct pushes to `main` do not deploy.

After the owner merges, CI runs again. The [release check](../scripts/verify-release.ts) requires A to match the latest successful development attempt, the merge to contain exactly the tested files and the merged commit to remain the tip of `main`. If verification fails, the workflow stops before Forge deployment. This guard runs after the merge. It cannot undo a merge or establish that a person tested the app. Inspect the Actions result and confirm the installed version separately.
