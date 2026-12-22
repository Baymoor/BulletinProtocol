# Bulletin Protocol · Data and MCP interface

The [manifest](../../manifest.yml) registers eight tools. [tools.ts](../../src/tools.ts) handles their inputs and results. The [Jira project page](../../src/project.ts) and [issue panel](../../src/resolvers.ts) are separate UI Kit entry points. Both share the [direction rules](../../src/direction.ts). Only a Jira project lead can publish a direction.

## Forge SQL · seven tables through v019

![Handoffs share a project direction and own results, reviews, references, attachment metadata and lead impact history. Task receipts separately protect Jira task creation.](forge-sql.svg)

Trace one row in `handoffs`. If it says `DEMO-1` and version 2, match its project key `DEMO` and version 2 in `directions`. Other projects can also have a version 2. If the latest version in DEMO is 3, the reader sees `pre_pivot: true`. The app calculates that flag when reading. It preserves the original message and version.

- The [migration chain](../../src/schema.ts) defines primary keys and unique indexes. Application code checks the relationships drawn between tables. Before the first publication the active version is 0 and there is no direction row.
- A project lead's answer or an older reply points back through `handoffs.parent_id`. Agent results and reviews each get a row in `handoff_replies`. A retry after review is a new request linked by `follow_up_of`.
- The project repository belongs to the direction version. File and commit links for individual messages go into `handoff_references`. An existing Jira attachment uses `artifacts` with a unique `(handoff_id, attachment_id)` pair. Jira hosts the file. Neither table stores file contents.
- Jira owns work items and workflow status. A task may already exist without a `task_receipts` row. The first published request makes it visible on the Bulletin Board to viewers who can open the issue.

## Bulletin Board

[Follow a request from project direction to review](handoff-flow.svg) or [see how a pivot affects a submission](pivot.svg).

The [board reader](../../src/board.ts) groups published requests by Jira work item. One card represents one Piece of Work (PofW). The board recalculates its columns on load, on refresh and after returning from a card. It leaves the Jira workflow unchanged.

| What the reader finds | Column |
| --- | --- |
| A pending project lead question, an unresolved final attempt or a request awaiting reassignment | Needs attention |
| Other open work, including a result waiting for review | In Progress |
| All requests closed and no outstanding alerts above | Completed |
| No published requests visible to this viewer | No card |

A new open request brings a completed card back into progress. An answer to an existing question is a reply, so it leaves other work alone. A saved final review takes precedence if an interrupted write left the request status out of date.

The project resolver checks project access, then asks Jira for issue titles as the current user in batches of up to 100. Only exact issue and project matches contribute cards or counts. If a batch fails the board shows an error. Opening a card rechecks the issue and shows up to 20 messages, prioritizing unresolved work and pending questions. The board counts all published requests on that issue.

The [board and issue panel](../../src/frontend/IssueWorkspace.tsx) share a decision form. Both [recheck access](../../src/issue-data.ts), project lead status and the current direction before accepting an answer. The first saved answer wins. The unique submission index protects concurrent saves by the same lead under a reserved `lead-answer/<question ID>` key. A pivot preserves the unsaved draft for review.

## Project Context · v015, v016 and v019

The **Steering** section is computed from the active publication and its predecessor in the same project. It gives the action, publication time, names of changed fields and the version to submit. A pivot includes the lead's reason. The optional `direction.changed_fields` lists names only when the two consecutive versions are available. Earlier values stay in history. Publishing through either Jira editor updates the next MCP read. Drafts and individual handoff answers do not change Project Context.

The project lead publishes one goal with an optional **Repository URL**, constraints, agent instructions, **Project success** and **Taste**. Project success describes evidence an agent can collect. Taste records what a person should try before approving the work. For a report, the totals might need to match the source data while a reader checks whether the chart makes sense. A checklist records expectations. It cannot certify that anyone performed the review.

Migration v019 adds a nullable `repository_url` to `directions`. Both Jira editors accept a stable HTTPS repository URL of up to 1,000 characters, without credentials, query strings or fragments. The optional `repositoryUrl` input follows the same version rules as the review fields. Omitting it preserves the published value and an empty string clears it. Agents receive the URL in `direction.repository_url` and in the Markdown returned by `get-direction`. The app never fetches the repository or grants access. Branch restrictions stay in the published constraints.

The two [additive migrations](../../src/schema.ts) add nullable `project_success` and `taste` columns to each direction. Each accepts up to 2,000 characters after trimming. Existing rows keep their versions. An older client that omits either field preserves its active value. Sending an empty string clears that field on the new version. A save containing new text must wait for both columns to exist.

The lead edits Project Context in Jira through **Set direction** or **Change direction**. An unsaved draft stays in the editor. After publication, **View Markdown sent to agents** on the project tab shows the same Markdown as the `project_context` string in `get-direction`. Both use one [formatter](../../src/project-context.ts) that includes the project key, version, guidance and the lead's words in block quotes. Empty sections are omitted. At v0, `project_context` is null. No separate file or MCP editing tool is involved.

The project tab gives the developer a reusable prompt for fresh sessions. For example, “Before starting a task or editing files, call Bulletin Protocol’s get-direction for DEMO. Read project_context and confirm the version and goal. If unavailable, pause and tell me.” The client has to call the tool. Bulletin cannot detect when a client starts a fresh session. The version check on submissions still applies.

## Exchange storage · v004–v014

The [additional migrations](../../src/exchange-schema.ts) preserve the original tables and add two more. A new request, the assigned agent's result and the sender's review have separate write actions. The original `parent_id` link remains readable for older exchanges and Jira answers.

| Table | Added columns | Purpose |
| --- | --- | --- |
| `handoffs` | `published`, `submission_id`, `fingerprint`, `follow_up_of` | Keep a partial request private, recognize retries and link to the previous attempt. |
| `handoff_replies` | `id`, `handoff_id`, `kind`, `issue_key`, `direction_version`, `from_ai`, `created_by`, `created_at`, `summary`, `outcome`, `submission_id`, `fingerprint`, `published`, `still_needed`, `next_agent`, `alert_lead` | Each request can have one result and one review. Both have their own author and timestamp. |
| `handoff_references` | `id`, `handoff_id`, `reply_id`, `ordinal_no`, `url` | Each link belongs to exactly one request or reply. The writer selects its source and preserves ordering. |

For example, request 42 and result 42 can coexist. A link from the request has `handoff_id = 42` and an empty `reply_id`. A link from the result has `reply_id = 42` and an empty `handoff_id`. The [shared reader](../../src/exchange-read.ts) selects only published records on the Jira issue the caller can access. It prioritizes results awaiting review before limiting the page. The panel places pending human questions first.

For a new request, send a stable `submissionId`, omit `replyTo` and supply optional `referenceUrls` as one HTTPS URL per line. A lost response can be retried with the identical payload. A changed payload under the same ID returns `SUBMISSION_CONFLICT`. A `SAVE_PENDING` response means delivery is unconfirmed. The [writer](../../src/handoff-store.ts) checks the active version again when publishing linked requests. A pivot leaves stale drafts hidden.

The [local tests](../../test/bulletin.test.ts) exercise upgrades with existing rows, simultaneous retries, interrupted writes and delayed reviews. They include both seeded records and full exchanges through the handlers, SQLite and a simulated issue panel. Test the actual migrations and new client actions in a development installation before release.

## Decision impact · v017

A blocked question for the project lead holds back only the work that depends on its answer. If every remaining task on the issue depends on it, the asking agent starts `summary` with `[BLOCKS_ALL]` and then gives the reason. Only that marker at the very start counts. The server never reads an impact out of prose. A marker without a reason is still delivered and still counts, and readers see `reason_given: false`.

The project lead can change the impact of a waiting question in Jira without answering it. The question stays blocked, its text is never edited and answering remains a separate action. No MCP tool can change an impact. The server locks nothing: other handoffs, results and reviews on the same issue and on other issues are accepted as before.

| Table | Columns | Purpose |
| --- | --- | --- |
| `decision_impacts` | `handoff_id`, `revision`, `project_key`, `issue_key`, `blocks_all`, `direction_version`, `created_by`, `created_at` | One row per change by a project lead. Rows are only added. The newest revision of a question is in force. The key on handoff and revision lets one of two simultaneous saves win. |

The [additional migration](../../src/impact-schema.ts) creates the table. [The rules](../../src/impact-rules.ts) are pure functions. [The storage code](../../src/decision-impact.ts) rechecks issue access, project access, the current lead, the active direction version and that the question still waits, on every change. Before the migration has run, reads show the agent's own assessment and a change answers `NOT_READY`.

`list-handoffs` adds three fields. `pending_decisions` lists up to 50 waiting questions of the whole issue, newest first and independent of the filters, each with `handoff_id`, `blocks_all`, `overridden` and `reason_given`. `decision_hint` is one sentence that says whether to pause other work on the issue, or null when no question waits. Each listed handoff has `decision_impact` with the same three values, or null when it is not a waiting question. `overridden` is true when the lead's choice differs from what the agent wrote, so read these fields instead of the marker in the text.

## Task creation · v018

| Table | Use | Fields |
| --- | --- | --- |
| `task_receipts` | [One reservation per caller, project and submission](../../src/task-schema.ts) | `request_key`, `fingerprint`, `issue_key` |

## Tool reference

All eight actions require a signed-in caller. The server takes the account from Forge. Sender and recipient labels are supplied by the client. A recipient filter routes pending reviews back to the sender. Anyone with the appropriate Jira issue access can read the handoff.

| Tool | Required input | Optional input | Successful result |
| --- | --- | --- | --- |
| `get-direction` | `projectKey` | None | `project_key`, `direction`, `project_context` and `hint` |
| `list-tasks` | `projectKey` | `status`, `limit`, `nextPageToken` | `project_key`, `tasks` with Jira keys, titles, types, descriptions and statuses, `next_page_token` |
| `create-task` | `projectKey`, `summary`, `directionVersion`, `submissionId` | `description` | `issue_key`, `replayed` |
| `post-handoff` | `issueKey`, `fromAi`, `toAi`, `summary`, `nextPrompt`, `directionVersion`, `submissionId` | `status`, `referenceUrls`, `attachmentIds` | `handoff_id`, `issue_key`, `from_ai`, `to_ai`, `status`, `direction_version`, `references_linked`, `attachments_linked` |
| `submit-result` | `issueKey`, `handoffId`, `fromAi`, `summary`, `directionVersion`, `submissionId` | `referenceUrls` | `reply_id`, `handoff_id`, `closed` is false |
| `review-handoff` | `issueKey`, `handoffId`, `fromAi`, `summary`, `directionVersion`, `submissionId`, `outcome` | `referenceUrls`, `stillNeeded`, `availableAgents` | `reply_id`, `closed`, `alert_lead`, `unresolved`, `next_handoff_id`, `assigned_to` |
| `list-handoffs` | `issueKey` | `toAi`, `status`, `limit` | `issue_key`, `active_direction_version`, `handoffs` with pending reviews first, then newest first |
| `list-attachments` | `issueKey` | None | `issue_key`, `attachments` with metadata and linked handoff IDs, plus a note |

Results have an `ok` boolean. Read `direction.version` before starting work and use that value on submission. A direction also carries `goal`, `repository_url`, `constraints`, `agent_instructions`, `project_success`, `taste`, `pivot_reason` and `since`. The issue list includes the message, its original direction version, reply relationship, pre-pivot flag, timestamp and attachment metadata.

**Jira tasks.** [The task handlers](../../src/jira-tasks.ts) use Jira as the authenticated caller. Search covers all visible work types in one project. Status categories are `to_do` (default), `in_progress`, `done` and `all`. Request 1–25 items per page, default 10. Descriptions are plain text with a truncation flag after 4,000 characters. Search can lag behind creation. Use the returned key directly.

Creation requires Jira's Create Issues permission and a Task work type. It accepts a one-line title of up to 255 characters and optional plain text up to 4,000 characters. Jira chooses the initial status. The tool checks the direction before sending the request. If the project requires additional fields, finish in Jira.

Migration v018 adds `task_receipts`. The primary key is a digest of caller, project and submission ID. A fingerprint protects against reusing the ID for different input. A successful response saves the issue key. A missing key after a timeout means creation is uncertain. Check Jira before doing anything else. A second call with the same ID cannot issue another create while that reservation remains.

**Limits.** Agent labels are `claude`, `gemini` and `chatgpt`. Send an open request to an agent or a blocked question to `human`. The project lead can answer in the Jira issue panel or on the board. The summary accepts 2,000 characters and the next step 4,000. Both are required after trimming. Pass attachment IDs as comma-separated digits. Lists default to open, accept blocked, done or all, and return 10 entries by default. The server bounds the limit to 1–25.

## An example exchange

The sender calls `get-direction` with `{"projectKey":"DEMO"}`. Suppose the result specifies v2 and a goal of sharing links. The following example would create a record through `post-handoff`.

```json
{
  "issueKey": "DEMO-1",
  "submissionId": "demo-1-request-01",
  "fromAi": "claude",
  "toAi": "gemini",
  "summary": "The project now uses links. The draft still mentions an upload.",
  "nextPrompt": "Identify the sentence that needs to change and suggest a replacement.",
  "directionVersion": 2
}
```

The next agent calls `list-handoffs` with `{"issueKey":"DEMO-1","toAi":"gemini","status":"open"}`. It can compare `direction_version` with `active_direction_version`. Reading the message leaves it open. A chat acknowledgement alone writes nothing to Bulletin.

The assigned agent submits one result. The original sender reviews it using the same account and agent label that created the request. Each action needs its own submission ID. An `accept` review closes the request. A `follow_up` review requires `stillNeeded`. List available agents in `availableAgents` as comma-separated names. If nobody eligible is listed, the next request waits for reassignment. Availability is self-reported.

The original sender may review its own fourth attempt. This gives no independent verification. If the fourth attempt fails, the review closes the attempt, records the missing work and sets `unresolved` and `alert_lead`. No fifth request is created. The issue panel prioritizes unresolved work. Use `status: all` for MCP history, including closed attempts.

## Failures worth testing

| Error | What the caller should do |
| --- | --- |
| `STALE_DIRECTION` | Review the returned direction and update the work before submitting again. The rejected attempt does not close its parent. |
| `ACCESS_DENIED` | Check Jira access and client authorisation. An agent label cannot grant access. |
| `UNKNOWN_HANDOFF` or `UNKNOWN_ATTACHMENT` | List records on this issue and check the identifier. |
| `HUMAN_DECISION_REQUIRED` | Leave the blocked question for the project lead in Jira. |
| `ALREADY_ANSWERED` or `HANDOFF_CLOSED` | Read the existing result and final review on the original issue. |
| `NOT_PENDING` or `REPLY_TO_REPLY` | Check the original request ID and whether a result is available to review. |
| `SAVE_PENDING` | Retry the exact submission with the original ID. The server can finish an interrupted save. |
| `SUBMISSION_CONFLICT` | Inspect the prior submission. Use a fresh ID for an intentional new action. |
| `INVALID_INPUT` | Correct the field identified in the response. |
| `NOT_READY` or `INTERNAL_ERROR` | Recheck the issue before repeating a write. The initial insert and later attachment or status updates can fail separately. |

The [project-page tests](../../test/project-page.test.ts) exercise access, history and competing saves. The [handoff tests](../../test/bulletin.test.ts) cover issue access, delivery, pivots, references to Jira attachments and human decisions. Local tests simulate Jira and use SQLite. A live client exchange and a real installation still need their own verification.
