# Bulletin Protocol · Data and MCP interface

The [manifest](../../manifest.yml) registers four tools. [tools.ts](../../src/tools.ts) handles their inputs and results. The [Jira project page](../../src/project.ts) and [issue panel](../../src/resolvers.ts) are separate UI Kit entry points. Both share the [direction rules](../../src/direction.ts). Only a Jira project lead can publish a direction.

## Start with the issue

![A handoff belongs to a Jira issue. Its project key and direction version locate its original goal. A parent links replies, and artifacts store Jira attachment metadata.](forge-sql.svg)

Trace one row in the middle table. If it says `DEMO-1` and version 2, match its project key `DEMO` and version 2 in `directions`. Other projects can also have a version 2. If the latest version in DEMO is 3, the reader sees `pre_pivot: true`. The app calculates that flag when reading. It preserves the original message and version.

- The [schema](../../src/schema.ts) has three tables, each with a numeric primary key. The unique direction key is `(project_key, version)`. Before the first publish there is no direction row and the active version is 0.
- A reply has a `parent_id` on the same issue. The column is nullable. Schema constraints alone do not restrict the number of replies.
- The unique attachment pair is `(handoff_id, attachment_id)`. The same Jira file may be referenced in different handoffs. The artifact records metadata. Jira hosts the file.
- A project viewer can read direction history on the project page without an issue. The page has no method to list issues or count handoffs. An issue-level read checks that issue with Jira as the current caller.

## Tool reference

All four actions require a signed-in caller. The server takes the account from Forge. Sender and recipient labels are supplied by the client. A recipient filter helps an agent find relevant work. Anyone with the appropriate Jira issue access can read the handoff.

| Tool | Required input | Optional input | Successful result |
| --- | --- | --- | --- |
| `get-direction` | `projectKey` | None | `project_key`, `direction` and `hint` |
| `post-handoff` | `issueKey`, `fromAi`, `toAi`, `summary`, `nextPrompt`, `directionVersion` | `status`, `replyTo`, `attachmentIds` | `handoff_id`, `issue_key`, `from_ai`, `to_ai`, `status`, `direction_version`, `closed_handoff_id` when applicable and `attachments_linked` |
| `list-handoffs` | `issueKey` | `toAi`, `status`, `limit` | `issue_key`, `active_direction_version`, `handoffs` ordered newest first |
| `list-attachments` | `issueKey` | None | `issue_key`, `attachments` with metadata and linked handoff IDs, plus a note |

Results have an `ok` boolean. Read `direction.version` before starting work and use that value on submission. A direction also carries `goal`, `constraints`, `agent_instructions`, `pivot_reason` and `since`. The issue list includes the message, its original direction version, reply relationship, pre-pivot flag, timestamp and attachment metadata.

**Limits.** Agent labels are `claude`, `gemini`, `chatgpt` and `human`. The summary accepts 2,000 characters and the next step 4,000. Both are required after trimming. Pass attachment IDs as comma-separated digits. New handoffs default to open and can be blocked. Lists default to open, accept blocked, done or all, and return 10 entries by default. The server bounds the limit to 1–25.

## An example exchange

The sender calls `get-direction` with `{"projectKey":"DEMO"}`. Suppose the result specifies v2 and a goal of sharing links. The following example would create a record through `post-handoff`.

```json
{
  "issueKey": "DEMO-1",
  "fromAi": "claude",
  "toAi": "gemini",
  "summary": "The project now uses links. The draft still mentions an upload.",
  "nextPrompt": "Identify the sentence that needs to change and suggest a replacement.",
  "directionVersion": 2
}
```

The next agent calls `list-handoffs` with `{"issueKey":"DEMO-1","toAi":"gemini","status":"open"}`. It can compare `direction_version` with `active_direction_version`. Reading the message leaves it open. A chat acknowledgement alone writes nothing to Bulletin.

## Failures worth testing

| Error | What the caller should do |
| --- | --- |
| `STALE_DIRECTION` | Review the returned direction and update the work before submitting again. The rejected attempt does not close its parent. |
| `ACCESS_DENIED` | Check Jira access and client authorisation. An agent label cannot grant access. |
| `UNKNOWN_HANDOFF` or `UNKNOWN_ATTACHMENT` | List records on this issue and check the identifier. |
| `HUMAN_DECISION_REQUIRED` | Leave the blocked question for the project lead in Jira. |
| `INVALID_INPUT` | Correct the field identified in the response. |
| `NOT_READY` or `INTERNAL_ERROR` | Recheck the issue before repeating a write. The initial insert and later attachment or status updates can fail separately. |

The [project-page tests](../../test/project-page.test.ts) exercise access, history and competing saves. The [handoff tests](../../test/bulletin.test.ts) cover issue access, delivery, pivots, references to Jira attachments and human decisions. Local tests simulate Jira and use SQLite. A live client exchange and a real installation still need their own verification.
