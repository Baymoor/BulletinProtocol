# How to verify Bulletin Protocol

Before each change, choose one [story or quality target](requirements.md), an example that should succeed and the most costly failure to prevent. Record what you expect before running the check. Keep the case ID when a defect is fixed so the comparison uses the same inputs.

## Test levels

Use the V-model's relationship between design decisions and tests inside each iteration. A passing test at one level leaves the checks at the other levels open.

| Starting point | Check | Evidence |
| --- | --- | --- |
| Code and input rules | Component tests with Node's test runner | A field accepts its exact limit and rejects one more character. Mocked UI Kit callbacks preserve the draft. |
| Interfaces and data model | Local integration tests | The real handlers and resolver exchange rows through SQLite. Three checks also click through the Jira panel on top of them. The suite substitutes Jira responses, the Forge SQL driver, parts of the SQL dialect and the UI Kit components. |
| Architecture and external systems | System and system integration tests | Run the deployed app in Jira, then test the client → MCP → Forge SQL → Jira panel path with independent client sessions. |
| User need and acceptance criteria | Developer walkthrough | The intended user tries the task, records the outcome and decides whether it solves the original problem. Record self-evaluation separately from independent feedback. |

Run [the automated checks](testing.md) first. Use a disposable project and synthetic issues for the live cases. Record the deployed revision, test date, roles and client versions. Keep prompts, screenshots and logs free of credentials and personal information. Mark missing preconditions as **blocked**.

## Cases to repeat

| ID | Automated evidence | Live check and expected result |
| --- | --- | --- |
| CG-7 · feasibility | The local suite cannot establish a working MCP connection. | Authenticate a client. Call `get-direction` with a project key and `list-handoffs` with a visible issue key. Both return structured results. Empty history is valid. |
| CG-8 / N1 · exchange | [Handler and panel tests](../test/bulletin.test.ts) compare IDs, versions, summaries and next steps. | Run the blind exchange below in both directions. Each client retrieves the other provider's values without a shared context file. |
| CG-9 · steering | Check lead permissions and conflicting saves. [Editor tests](../test/direction-editor.test.ts) exercise draft retention and repeated clicks. | Open two owner tabs on v3. Save a pivot with a reason from one tab. The other save must show v4 and retain its draft. Verify one new version, preserved v3 and a fresh agent read of v4. |
| CG-10 / N3 · outdated work | [Ordered pivots and insert-time tests](../test/bulletin.test.ts) force an edit between the initial read and insert. | Repeat the ordered pivot below ten times. Require ten rejections, zero accepted stale rows and zero prematurely closed parents. Record true simultaneous saves separately. |
| CG-11 / N5 · visibility | [Panel tests](../test/direction-overview.test.ts) exercise empty, active and historical states with UI Kit doubles. | Check an empty project, then a populated issue. Confirm goal, version and pre-pivot labels after refresh. Separately time three pivots with the panel already open and untouched. N5 requires each update within 10 seconds. Manual refresh cannot satisfy N5. |
| CG-12 · decision | Keep a blocked human question visible after 20 newer ordinary messages. Verify stale replies preserve it and a corrected decision reaches the reader once. Finish an answer whose question stayed open after an interrupted save. Click through the panel: after an interrupted save or a lost response, the next attempt reloads the panel by itself with the already-saved notice and the question done. | Address a blocked question to a human. Answer in Jira. The agent retrieves the decision and next step, the parent is done and the Jira workflow status is unchanged. Check the reply after a reload. Then open the answer form for a new question in two tabs. Answer in the first tab and send from the second. Expect the second tab to reload by itself with the already-saved notice, one stored answer and the question done. |
| CG-12 · decision impact | [Rule tests](../test/impact-rules.test.ts) run every state of a question against both impacts the lead can ask for. [Handler tests](../test/decision-impact.test.ts) post, list, change and answer through the real handlers: a caller who is not the lead, another project, a stale version, an answered question, repeated and simultaneous changes, a missing table, and continued work on the same and on another issue. | An agent posts a question whose summary starts with `[BLOCKS_ALL]` and a reason. A second client lists the issue and reads `decision_hint`. The lead narrows the impact in Jira without answering. The second client lists again and is told that other work can continue, while the question still waits. Try the change as a user who is not the lead and expect a refusal with nothing stored. Answer the question and confirm that `pending_decisions` is empty. The change in Jira needs a board control that calls `overrideDecisionImpact`. |
| CG-13 · references | Try an unknown attachment ID and a repeated valid ID. The first is rejected and the second creates one link. | Link a synthetic attachment. A second authorised client reads the same ID and filename, then opens the file with its own tools. Record inaccessible content separately from missing metadata. |
| N2 · access | Simulate missing identity, a moved issue and denied access to one issue in a visible project. | Use a separate account. Verify a visible control issue first. On a restricted issue, deny listing, posting and attachment lookup. With project access removed, also deny direction reads. Try a direction edit as a non-owner. Compare history before and after each denial as an authorised user. |
| N4 · persistence | Repeated reads in one database return five distinct accepted records. | Record five accepted IDs and their contents. Disconnect and reconnect, list again with the same filters and confirm each ID, version, summary and next step exactly once. |

### Blind exchange

1. Client A reads the direction and posts a unique synthetic summary and next step. The tester records the result privately.
2. Start a fresh session with provider B. Give it only the issue key and the instruction to list handoffs. Keep the expected ID and message out of its prompt and files.
3. Compare ID, summary, direction version and next step with the sender's record and the Jira panel. Reverse the roles with a different example. Record both results separately.

### Ordered pivot

1. Create an open parent under version *n*. Keep the ID and draft a reply using *n*.
2. Finish a pivot to *n + 1*. Submit the original draft under *n*. Expect `STALE_DIRECTION` and the current direction.
3. List all statuses and check for the unchanged open parent and absence of the stale reply. Review the new goal, then send a revised reply. Expect one new reply and a closed parent.

### Human decision across a pivot

1. Let an agent ask whether to upload a file. Verify the question is visible and blocked. Leave a draft answer open under the current version.
2. Change the direction to links only from a second tab. Start the clock when Jira confirms the save. Submit the old draft. Expect rejection, a preserved draft and a question that is still waiting for a decision.
3. Answer under the new version. In a separate client, retrieve the answer with the issue key alone. Compare its text and parent ID, confirm the prior question is done and verify the proposed next action uses a link. Score retrieval and the proposed action separately. Either failure fails the workflow.
4. For each active agent, record the elapsed time until its own chat acknowledges the new version and describes a compatible next step without a hint. The limit is 30 seconds. Save supporting evidence from Bulletin if available. A panel refresh, a successful API response and a chat acknowledgement are distinct events.

### Scoring observations

Use three fresh attempts for each of three providers. Aim for 3/3 unaided successes per provider. Keep a failed observation, investigate it and mark any repeat with `isRetest: true`. Record a late acknowledgement as a failed timing check even when safeguards work. A separate decision to accept a documented limitation for a demo does not change the result.

Copy [the synthetic example](rehearsal.example.json) outside the repository. Replace the build label with the tested revision, supply the observations and omit any entire section that was not run. Score each steering trial separately.

```sh
npm run rehearsal -- path/to/observations.json
```

This command scores recorded observations. It never contacts a client or Jira. Exit status 0 means the supplied checks passed, 1 indicates a failure or incomplete set and 2 indicates invalid input. The supplied example deliberately fails.

## Result record

Use one row per trial. Preserve the failed row and add a new row after a fix. An automated pass cannot substitute for a user decision.

| Case and trial | Revision, environment, role | Input and expected result | Observed result and evidence | Pass, fail or blocked | Fix and retest ID |
| --- | --- | --- | --- | --- | --- |
| | | | | | |

For acceptance, ask the developer to resume an interrupted task using only the issue. Have them identify the current goal, say which earlier work still applies and respond to a blocked question. Record any help needed, their verdict and the change they would prioritise.
