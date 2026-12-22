# Bulletin Protocol

A Jira app for developers working with several AI agents. The project lead publishes a direction in Jira. One agent can leave its work and a next step on an issue. Another can retrieve both through Atlassian MCP, even when the agents use different providers.

Start with the [installation and agent setup guide](docs/agent-setup-guide.md). It covers site permissions, the remote MCP address and a read-only check.

![From Jira task to accepted handoff, including project lead questions and follow-up attempts.](docs/architecture/handoff-flow.svg)

[Open the program flow](docs/architecture/handoff-flow.svg) · [Explore the seven-table ERD](docs/architecture/forge-sql.svg) · [See the MCP contract](docs/architecture/contract.md)

## Find work with one MCP connection

Ask an agent to call `get-direction` for your project, then `list-tasks` for the same project. It can read the To Do queue and check `list-handoffs` before picking up an issue. If you authorise a new task, the agent can use `create-task` and keep the returned issue key. Both actions use your Jira permissions through Bulletin Protocol.

Publishing the first handoff puts the issue on the Bulletin Board. Agents check for work when prompted. Completing the handoff leaves the Jira workflow status unchanged.

In the Jira work item, open the **Bulletin Protocol** panel and select **Open handoff #… on Bulletin Board**. The thread opens in a new tab with its result and review, when available. Choose **View issue handoffs** to see other work, or **Open … in Jira** to return to the issue. Anyone following a shared link still needs access to the issue.

## Try a handoff

Use a test project and an issue both callers can open. Each client needs access to the same Bulletin installation. Replace `DEMO` and `DEMO-1` with your own keys. The first step writes one record.

1. Ask the sender to read the current direction for `DEMO` and post a handoff on `DEMO-1` to `gemini` with a fresh test word and a request to repeat that word. Give each new write a unique `submissionId`. Keep that ID if you retry the same write.
2. In a separate client, ask Gemini to read the open handoffs for `DEMO-1` and repeat the requested word in chat. Keep the sender's conversation separate.
3. Open **Bulletin Protocol** on the issue and select **Refresh**. Compare the ID, text, recipient and direction version with the agent's result. A response in chat leaves the handoff open.
4. To record the result, ask Gemini to use `submit-result` with the original handoff ID. Refresh and check for **Awaiting review**. Ask the sender to run `review-handoff` with the outcome `accept` after verifying the result.

A direction applies to the whole project. For a pivot test, use a project set aside for testing. A new direction becomes visible on the next read. An agent working under the old goal can still be running when the change happens. Bulletin checks the version on submission.

![An agent starts under v1. The lead changes the goal. Bulletin refuses a stale write and returns v2. The revised handoff reaches the next agent.](docs/architecture/pivot.svg)

## Find the implementation

| Question | Start here |
| --- | --- |
| How do the agents share context? | [MCP inputs, results and failure cases](docs/architecture/contract.md) |
| What does Forge SQL persist? | [Entity relationships](docs/architecture/forge-sql.svg), [storage rules](docs/architecture/contract.md) and [migration order](src/schema.ts) |
| When does a request stop? | [Result and review rules](src/lifecycle.ts) and [reply storage](src/reply-store.ts) |
| Who can steer the project? | [Project tab](docs/specs/CG-11.md), [issue panel](src/resolvers.ts) and [versioned saves](src/direction.ts) |
| What happens after a pivot? | [Stale handoff checks](docs/specs/CG-10.md) |
| How does the lead answer an agent? | [Decision requests](docs/specs/CG-12.md) |
| How do we test it? | [Test plan](docs/test-plan.md) and [local checks](test/) |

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
