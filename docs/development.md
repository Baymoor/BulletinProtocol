# For developers

<!-- Moved here from the README by Claude Opus 5.6 on 22 Dec 2026. -->

## Find the implementation

| Question | Start here |
| --- | --- |
| How do the agents share context? | [MCP inputs, results and failure cases](architecture/contract.md) |
| What does Forge SQL persist? | [Entity relationships](architecture/forge-sql.svg), [storage rules](architecture/contract.md) and [migration order](../src/schema.ts) |
| When does a request stop? | [Result and review rules](../src/lifecycle.ts) and [reply storage](../src/reply-store.ts) |
| Who can steer the project? | [Project tab](specs/CG-11.md), [issue panel](../src/resolvers.ts) and [versioned saves](../src/direction.ts) |
| What happens after a pivot? | [Stale handoff checks](specs/CG-10.md) |
| How does the lead answer an agent? | [Decision requests](specs/CG-12.md) |
| How do we test it? | [Test plan](test-plan.md) and [local checks](../test/) |

## Local checks

With Node.js 24 and npm, run the following in the project root.

```sh
npm ci --ignore-scripts
npm run check
```

This compiles TypeScript and runs Node's test runner. The integration tests use SQLite and simulated Forge and Jira calls. Deployment, Jira permissions and real MCP clients need separate tests.

## Forge development

Follow [Atlassian's Forge setup guide](https://developer.atlassian.com/platform/forge/set-up-forge/) and use an app and environment you are authorised to manage. Run `forge lint` before deploying. For an approved development installation, replace the example site below.

```sh
forge deploy --non-interactive --environment development
forge install --non-interactive --site example.atlassian.net --product jira --environment development
```

An installed app also needs [MCP tool exposure and client authorisation](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-mcp/). See [Forge tunnelling](https://developer.atlassian.com/platform/forge/tunneling/) for local debugging.
