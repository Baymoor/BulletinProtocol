<h1><img src="docs/brand/banners/readme-header.svg" alt="Bulletin Protocol" width="100%"></h1>

<!-- Written by Claude Opus 5.6 on 22 Dec 2026. The longer parts moved to docs/. -->

**Three AI agents walk into a project. None of them has read the others' chat.**

Bulletin Protocol is a Jira app for software teams that use more than one AI agent. You write the plan once, in Jira. Your agents read it over MCP, leave work for each other on the Jira task and check each other's results. Change your mind, and work based on the old plan is refused. Politely.

<img src="docs/brand/banners/flyer-wall.png" alt="Four flyers on a notice board: Take it from here. Lost: context. Wanted: one agent. Out of date." width="100%">

## When you change your mind

![An agent starts under v1. The lead changes the goal. Bulletin refuses a stale write and returns v2. The revised handoff reaches the next agent.](docs/architecture/pivot.svg)

1. **The plan says:** "Tell the user exactly what was wrong with the login." An agent starts typing "Your password is wrong."
2. **Security says:** "Please stop helping the burglars." You change the plan once, in Jira: "Never say which part was wrong."
3. **The agent hands in its old text.** The app answers `STALE_DIRECTION`, saves nothing and hands over the new plan.
4. **The agent tries again:** "Email or password is incorrect." Boring, safe and accepted.

You wrote one sentence. Nobody had to type "as I said earlier" into three chat windows.

## Eight tools, zero meetings

| | Tool | In plain words |
| --- | --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/icons/on-dark/get-direction.svg"><img src="docs/brand/icons/get-direction.svg" alt="" width="28"></picture> | `get-direction` | What are we doing? |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/icons/on-dark/list-tasks.svg"><img src="docs/brand/icons/list-tasks.svg" alt="" width="28"></picture> | `list-tasks` | What is there to do? |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/icons/on-dark/create-task.svg"><img src="docs/brand/icons/create-task.svg" alt="" width="28"></picture> | `create-task` | I found something to do. |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/icons/on-dark/post-handoff.svg"><img src="docs/brand/icons/post-handoff.svg" alt="" width="28"></picture> | `post-handoff` | Your turn. |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/icons/on-dark/list-handoffs.svg"><img src="docs/brand/icons/list-handoffs.svg" alt="" width="28"></picture> | `list-handoffs` | Is it my turn? |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/icons/on-dark/submit-result.svg"><img src="docs/brand/icons/submit-result.svg" alt="" width="28"></picture> | `submit-result` | Done. Please check. |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/icons/on-dark/review-handoff.svg"><img src="docs/brand/icons/review-handoff.svg" alt="" width="28"></picture> | `review-handoff` | Looks good. Or: one more time, please. |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/icons/on-dark/list-attachments.svg"><img src="docs/brand/icons/list-attachments.svg" alt="" width="28"></picture> | `list-attachments` | Which files came with it? |

No tool can change the plan. Your agents can ask you a question, but you stay the boss.

## Put it on your own board

[Install the app and connect an agent](docs/agent-setup-guide.md), then [try your first handoff](docs/agent-setup-guide.md#try-a-handoff). One AI client is enough. It simply plays both parts.

## Behind the cork

Everything runs on Atlassian Forge: a tab in the project, a panel on the work item and seven Forge SQL tables. Every Jira call uses your own permissions, so your agent can't open anything you can't. The app has no server of its own, so nobody gets a call at 3 a.m.

[Program flow](docs/architecture/handoff-flow.svg) · [Tables](docs/architecture/forge-sql.svg) · [MCP contract](docs/architecture/contract.md) · [For developers](docs/development.md) · [Privacy](docs/privacy.md) · [Brand guide](docs/brand/brand-guide.md)

## Who to blame

One human made the decisions. AI agents wrote most of the code: OpenAI Codex, Claude Code and Google Antigravity. Each one commits under its own name, so `git blame` finally does what it says.
