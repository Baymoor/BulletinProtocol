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

[The workflow](../.github/workflows/bulletin.yml) runs checks on branch pushes, pull requests into main and manual runs. Ordinary checks use a read-only repository token and no Forge credentials.

For a development release, merge the reviewed workflow into the default branch and configure a GitHub environment named `development`. Restrict it to `main` and add the environment secrets `FORGE_EMAIL` and `FORGE_API_TOKEN` for the authorised Forge developer. Use a scoped Atlassian API token and enter it directly in GitHub's environment settings. See [Atlassian's continuous delivery instructions](https://developer.atlassian.com/platform/forge/set-up-cicd/).

Run **Actions → Bulletin Protocol → Run workflow** on `main`. Only a manual run on that branch can reach the deployment job. It repeats the checks, validates the manifest with Forge CLI 16.2.0 and deploys to Forge development. Installation, scope upgrades and production deployment stay separate. Confirm the target site and review the development installation before any live test.
