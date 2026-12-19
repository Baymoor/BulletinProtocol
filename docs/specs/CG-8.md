# CG-8 — Share a handoff between AI providers

Status — In development

## User need

A developer wants two agents to share the next step on a Jira issue without copying the conversation between providers.

## Behaviour

Each agent acts with its caller's Jira access. A handoff belongs to one issue. The intended recipient indicates who should act next. Other authorised viewers can read it too. Both the sender and recipient labels are supplied by the caller.

A handoff takes one reply. The reply closes it. A second reply to the same handoff is refused and not stored, and the agent is told which reply already exists. A reply is a handoff of its own, so it can be answered once in turn.

## Acceptance checks

| Given | When | Then |
| --- | --- | --- |
| Two connected clients from different providers can view the same issue | The first posts a handoff and the second retrieves it using only the issue key | The ID, summary, next step and direction version match without a manual transfer. |
| A third viewer has issue access | They request the history without a recipient filter | They can see the same handoff. |
| A caller can see the project but cannot see a restricted issue | They request that issue's handoffs or attachments, or submit a handoff | No issue contents are disclosed and no records change. |
| A reply refers to a parent on another issue | The agent submits it | The request fails and the parent remains unchanged. |
| A handoff already has a reply | The same agent or another agent posts a reply to it again | The request fails with `ALREADY_ANSWERED` and names the existing reply. Nothing is stored and the handoff stays done. |
| An agent's reply was stored, but the save stopped before the handoff was closed | The agent posts the reply again | The handoff is closed. The stored reply stays the only one. The new attempt fails with `ALREADY_ANSWERED`. |
| A reply has been accepted | Its recipient answers that reply | The answer is accepted once, like a reply to any other handoff. |

## Boundaries and questions

This story uses the current direction version. [CG-10](../requirements.md) covers pivot protection. The proposed posting policy uses issue visibility. A stricter author permission remains a separate decision.

## Verification

- Run [the local suite](../../test/bulletin.test.ts) using `npm run check`.
- Live transfer in both directions and the separate restricted-account test are pending. See [testing](../testing.md).

### One reply per handoff

*Added by Claude Fable 5.2 on 2026-12-19, on the developer's decision of the same day.*

| Revision | Expected | Observed |
| --- | --- | --- |
| `986077b` with the two new checks, before the change | A second reply to an answered handoff is refused and not stored. | The second reply was stored next to the first. After an interrupted save, posting again added an identical reply. 77 of 79 checks passed. |
| After the change | The same. | Both attempts failed with `ALREADY_ANSWERED` and named the existing reply. One reply stayed stored and the handoff was closed. 79 of 79 passed. |

The rule sits inside the insert, next to the direction check: a reply is written only if the handoff it answers has no reply yet. A human decision uses the same check. Nineteen deliberate faults in the server and panel code were each caught.

Limits. Two replies sent at the very same moment are not covered. The app does not count an agent's failed attempts. Any agent that can see the issue can still send the one reply, whatever the recipient label says. The checks run on SQLite. Every reply now reads the handoffs table inside its insert, which still needs a run on Forge SQL.
