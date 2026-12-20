# CG-8 — Share a handoff between AI providers

Status — In development

## User need

A developer wants two agents to share the next step on a Jira issue without copying the conversation between providers.

## Behaviour

Each agent acts with its caller's Jira access. A handoff belongs to one issue. The intended recipient indicates who should act next. Other authorised viewers can read it too. Both the sender and recipient labels are supplied by the caller.

## Acceptance checks

| Given | When | Then |
| --- | --- | --- |
| Two connected clients from different providers can view the same issue | The first posts a handoff and the second retrieves it using only the issue key | The ID, summary, next step and direction version match without a manual transfer. |
| A third viewer has issue access | They request the history without a recipient filter | They can see the same handoff. |
| A caller can see the project but cannot see a restricted issue | They request that issue's handoffs or attachments, or submit a handoff | No issue contents are disclosed and no records change. |
| A reply refers to a parent on another issue | The agent submits it | The request fails and the parent remains unchanged. |
| An assigned agent submits a result | The sender opens the issue | The request remains open and shows the result awaiting review. |
| The sender takes the fourth attempt | It posts its result and then accepts it using the original sender label and Jira account | Two separate records show who performed the work and who approved it. Self-review provides no independent verification. |
| The sender rejects the fourth attempt | The panel refreshes | The final review preserves the remaining work, shows that the lead must decide and creates no fifth attempt. |
| A caller loses confirmation | It repeats the same action with the original submission ID | It receives the same record ID. A changed submission under the same ID is refused. |

## Boundaries and questions

This story uses the current direction version. [CG-10](../requirements.md) covers pivot protection. The proposed posting policy uses issue visibility. A stricter author permission remains a separate decision.

## Verification

- Run [the local suite](../../test/bulletin.test.ts) using `npm run check`.
- Inspect the [decision rules](../../src/lifecycle.ts), [storage adapter](../../src/reply-store.ts) and [six-tool contract](../architecture/contract.md).
- Live transfer in both directions and the separate restricted-account test are pending. See [testing](../testing.md).
