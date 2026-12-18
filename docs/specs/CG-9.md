# CG-9 — Set and change project direction

Status — Local implementation under review. Jira acceptance is pending.

## User need

A developer steering several agents needs one current goal for the project. Earlier handoffs must still show which goal they followed.

## Behaviour

The Jira issue panel opens a draft based on the displayed direction version. The developer can add constraints and agent instructions. The first save creates v1. Every later save adds a version and a reason. The active version is the highest one in this project. Agents see it on their next direction read or when submitting an outdated handoff.

## Acceptance checks

| Given | When | Then |
| --- | --- | --- |
| No direction | The owner sets a goal | The project has v1. Another project stays unchanged. |
| An open handoff under v1 | The owner changes the goal with a reason | The next read returns v2. The handoff keeps its original goal and remains open. |
| Two tabs editing v1 | One saves first and the other tries to save | Only one v2 exists. The other tab shows v2 and keeps its draft. Reviewing it does not submit it. |
| The goal is blank, a pivot has no reason or an input is too long | The developer submits | No version is added. The developer can correct the draft. |
| A reader lacks steering access or loses it after opening the panel | They submit a change | The server refuses the save. No version is added. |
| The project has moved to v2 | An agent replies using v1 | The reply is rejected with v2. Only a revised reply using v2 can close the original handoff. |

## Boundaries and questions

Use one transferable human owner. The prototype uses the current Jira project lead with access to the issue. Confirm that this role matches the intended owner. The lead can differ from the creator. If Jira cannot identify a lead, steering stays disabled.

The server checks access on each save and takes the project and user from Forge. The form remembers the version it opened on. The database checks that version when inserting and permits only one row for each project and version. See [BR-02](../domain/domain-model.md) and [CG-10](CG-10.md).

## Verification

Run `npm run check` for the [resolver and handoff scenarios](../../test/bulletin.test.ts), [form](../../test/direction-form.test.ts) and [overview](../../test/direction-overview.test.ts). Jira and Forge are simulated locally. The local tests passed. Two saves based on v1 produced one v2. The rejected v1 reply left its parent open. The revised v2 reply closed it. A regression test also caught an initial reason field whose text would have been discarded. The form now asks for a reason only when changing an existing goal.

Repeat the two-tab check with a real Jira lead, an ordinary reader and an MCP client on the development installation. Record the observed versions and handoff status before accepting.
