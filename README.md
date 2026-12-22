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

## AI declaration

**I steer, AI agents type.** AI wrote nearly all of the code, tests and documentation. The problem, the big decisions, the final yes and the responsibility are mine. We worked the way the app works:

| | Step | What happened |
| --- | --- | --- |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/icons/on-dark/signal-direction.svg"><img src="docs/brand/icons/signal-direction.svg" alt="" width="36"></picture> | **I set the direction** | I chose the problem, came up with the name and wrote the six user stories. Gemini helped shape the idea, Claude checked the facts. |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/icons/on-dark/signal-question.svg"><img src="docs/brand/icons/signal-question.svg" alt="" width="36"></picture> | **They asked, I chose** | They laid out options with pros and cons. I made more than 30 design decisions. |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/icons/on-dark/signal-handoff.svg"><img src="docs/brand/icons/signal-handoff.svg" alt="" width="36"></picture> | **They built** | Codex, Claude Code and Antigravity worked on separate branches. Codex and Claude checked each other's code. Claude also made the brand kit and this README, jokes included. |
| <picture><source media="(prefers-color-scheme: dark)" srcset="docs/brand/icons/on-dark/signal-returned.svg"><img src="docs/brand/icons/signal-returned.svg" alt="" width="36"></picture> | **I tested and sent it back** | I couldn't find the app in Jira, so it got its own tab. A finished handoff wouldn't open (fixed in [#5](https://github.com/Baymoor/BulletinProtocol/pull/5)). The plan hid the conversation (folded away in [#7](https://github.com/Baymoor/BulletinProtocol/pull/7)). |

**How it was checked:** more than 400 tests run on every push. I tried the app in Jira myself and read samples of the code, not every line.

**My decisions in the app:** after four failed attempts, a human takes over. A **Taste** field holds what only a person can judge. One MCP connection covers tasks and handoffs.

**Claude's best idea:** refuse work that is based on an old plan. I kept it.

**My rule for Git:** every agent signs its own work, so `git blame` points at the right robot. The first commits, the merges and [#9](https://github.com/Baymoor/BulletinProtocol/pull/9) carry my name, but Claude, Codex and Atlassian's template did most of that work.

**Tools:** OpenAI Codex (Astra 6.3 and GPT-6), Claude (Fable 5.2 and Opus 5.6), Google Antigravity and the Gemini app (Gemini 4 Neon), and Nano Banana 3 for [one early picture](docs/domain/domain-overview.png).

I used to be the postman between my AI agents. This app is my resignation letter.
