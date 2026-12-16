# Bulletin Protocol MVP requirements

These six stories describe the behaviour to build. The [domain model](domain/domain-model.md) defines the terms and gives a worked example. Each check describes what a tester should observe. Passing a local test alone does not establish that a live provider supports the workflow.

## Functional requirements

| Story | User goal | Acceptance check |
| --- | --- | --- |
| CG-8 | Share work between AI providers without copying context. | One agent posts a handoff for a Jira issue. Give another provider only the issue key. It retrieves the same ID, summary, next step and direction version. Another authorised issue viewer can also read it, regardless of the recipient label. |
| CG-9 | Set and change the project's direction. | An authorised developer sets a goal in Bulletin, then changes it with a reason. The next agent read returns the new goal and a higher version. The previous direction remains in the history. |
| CG-10 | Prevent a reply to an outdated goal from entering the handoff history. | After a pivot, a submission using the old version returns `STALE_DIRECTION` with the active direction. No handoff is saved and its parent remains open. Accepting a revised reply closes the parent. |
| CG-11 | See what the agents are working towards. | The issue panel shows the current goal and version, recent handoffs and a visible distinction between current and pre-pivot work. A project with no goal shows an empty state. |
| CG-12 | Know when an agent needs a decision. | A blocked handoff addressed to a human shows the question. A human response records the decision and the next step so the agent can continue. |
| CG-13 | Give agents access to supporting material. | A recipient retrieves the submitted file reference or document link unchanged and can use its own authorised tools to open it. |

## Proposed quality targets

These are candidate release checks for the prototype. Record the observed result before marking any target met.

| Quality | Pass condition |
| --- | --- |
| N1 · Interoperability | Repeat CG-8 in both directions with two providers. Each agent can send and receive without a shared file or manual copy of the message. |
| N2 · Access control | A caller without project access receives no direction or issue data. A caller denied access to a restricted issue in a visible project cannot read its handoffs or attachment metadata, or post to it. An unauthorised editor cannot change the direction. Each denial leaves stored data unchanged. |
| N3 · Consistency | In ten trials where a pivot completes before the old reply arrives, reject every stale reply with no new record or parent closure. Test concurrent writes separately. |
| N4 · Persistence | After reconnecting, retrieve five accepted handoffs with their original IDs, versions, summaries and next steps, each appearing once. |
| N5 · Visibility | In three trials, an already open panel shows a saved direction change within ten seconds without manual refresh. |

## First development slice

Start with CG-8 and the read and post checks from N2. An agent's sender and recipient labels describe the workflow. Jira determines who can see the issue. For this prototype, posting a Bulletin handoff also requires issue visibility. Whether posting should require an additional Jira permission is open for review.

Use synthetic data and separate sessions for the cross-provider test. Keep the sender's values out of the receiving client's prompt. Compare the returned values after retrieval. Record which calls succeeded and whether the Jira panel shows the same handoff.

Manual refresh can demonstrate CG-11 while automatic updates remain a separate N5 check. A blocked status alone cannot suspend or restart a third-party agent.
