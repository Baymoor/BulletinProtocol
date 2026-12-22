# Bulletin Protocol — Domain model

*Working draft by Benjamin, with assistance from ChatGPT Astra 6.3 via Codex.*

**One direction guides a Jira project. One Bulletin Board card groups the handoffs on a Jira work item.** Each handoff remembers the direction version its sender used. A recipient can see what changed even when the agents work in separate conversations.

![The project lead steers the project with one direction. Claude posts a handoff on a Jira work item. Gemini submits a result based on the current version and Claude accepts it. Jira owns the work item and its status.](domain-overview.svg)

[Follow a handoff from request to review](../architecture/handoff-flow.svg) · [See the Forge SQL relationships](../architecture/forge-sql.svg)

## 1. Shared terms

| Term | Meaning in Bulletin Protocol | Story |
| --- | --- | --- |
| Project lead | The person Jira identifies as the lead. Only the lead can publish a direction, answer a question or change its impact. | CG-9, CG-12 |
| Project Context | The Markdown brief that Jira previews and `get-direction` returns. It includes the published goal, any constraints, agent instructions, project success criteria and **Taste** checks for a person to judge. | CG-9 |
| Direction version | The revision of the project brief. Version 0 means no publication yet and `project_context` is null. The project key and version together identify a published direction. | CG-9, CG-10 |
| Pivot | The lead publishes a new version with a reason. Earlier directions remain in history. | CG-9 |
| Piece of Work (PofW) | One Jira issue, identified by its issue key. A project can contain many issues, each with its own handoffs. | CG-8, CG-11 |
| Handoff | A request with an ID, sender, recipient, summary, next step and direction version. The recipient can be an agent or the project lead. | CG-8, CG-12 |
| Result and review | The assigned agent reports a result. The sender reviews it. Each has its own ID, author, timestamp and direction version. | CG-8 |
| Decision request | A blocked handoff addressed to the project lead. The lead can answer it or change which work should wait. | CG-12 |
| Reference | An HTTPS link attached to a request, result or review. A request can also identify an existing Jira attachment by ID. | CG-13 |

## 2. Relationships

Read this diagram from **Handoff**. The number beside a box tells you how many of those records can belong to one record at the opposite end. For example, one issue can have any number of handoffs, including zero. Each handoff belongs to exactly one issue.

```mermaid
classDiagram
    direction TB
    class Project {
        projectKey
    }
    class JiraIssue["Jira work item"] {
        issueKey
    }
    class Direction["Published direction"] {
        version
        goal
        constraints
        agentInstructions
        projectSuccess
        taste
        pivotReason
    }
    class Handoff {
        id
        sender
        recipient
        summary
        nextStep
        directionVersion
        status
    }
    class Reply["Agent result or review"] {
        id
        kind
        author
        directionVersion
        summary
        outcome
    }
    class Impact["Lead decision on scope"] {
        revision
        blocksAll
    }
    class Reference["HTTPS reference"] {
        url
    }
    class Attachment["Jira attachment metadata"] {
        attachmentId
        filename
    }
    Project "1" --> "0..*" JiraIssue : contains
    Project "1" --> "0..*" Direction : publishes
    JiraIssue "1" --> "0..*" Handoff : groups
    Handoff "0..*" --> "0..1" Direction : based on
    Handoff "1" --> "0..2" Reply : receives
    Handoff "1" --> "0..*" Impact : records changes
    Handoff "1" --> "0..*" Attachment : links
    Handoff "0..1" --> "0..*" Reference : supplies
    Reply "0..1" --> "0..*" Reference : supplies
```

- **Versions.** A v0 handoff has no saved direction. Two projects can each have a v1, so a handoff records the project key as well. A later result or review can use a newer version than its request.
- **Replies.** A request can receive at most one result and one review. A follow-up is a new request linked to the preceding attempt by `follow_up_of`. A project lead's answer uses a separate handoff linked to its question by `parent_id`.
- **References.** Each HTTPS link belongs to exactly one request or one reply. For example, an agent can share a GitHub commit link to a design. The recipient needs access to GitHub. For a file already on the issue, `list-attachments` returns metadata and IDs. Jira retains the file contents.

## 3. Business rules

| Rule | What the app checks or displays | Story |
| --- | --- | --- |
| BR-01 · Share work | Each caller needs access to the Jira issue. Authorised agents can retrieve the same request across providers. | CG-8 |
| BR-02 · Steer the project | Only the project lead can publish a direction. The first is v1. Each pivot adds a version and a reason. The highest version is active. | CG-9 |
| BR-03 · Check the version | A new submission based on an outdated version returns `STALE_DIRECTION` and the current direction. | CG-10 |
| BR-04 · Preserve history | A pivot marks older handoffs as pre-pivot and preserves their text, version and status. | CG-10, CG-11 |
| BR-05 · Show the current goal | The issue panel shows the version and lets the viewer expand Project Context. Before publication it shows v0. | CG-11 |
| BR-06 · Request a decision | A blocked question goes to the project lead. Changing its impact leaves it open. | CG-12 |
| BR-07 · Share references | Each message keeps its own links. Jira attachments must belong to the same issue. Access to the source is checked separately. | CG-13 |
| BR-08 · Complete a handoff | A result awaits review. A final review closes the attempt. A lead answer closes its question. The Jira workflow stays unchanged. | CG-8, CG-12 |

### From a Jira task to a completed handoff

1. **Read the brief.** In a fresh session an agent calls `get-direction` and reads `project_context`. The [project page](../../src/frontend/project.tsx) shows the same [Markdown](../../src/project-context.ts), direction history and a collapsible **Set up agents** checklist.
2. **Choose the issue.** The agent checks `list-tasks` and `list-handoffs` for existing work. If authorised, it can create a Jira Task with `create-task`. An issue created directly in Jira works too.
3. **Publish the request.** The sender calls `post-handoff` with the issue key and `directionVersion`. The first published request makes a card visible to people who can see that issue. Bulletin publishes the request only once its references are saved.
4. **Submit a result.** The recipient reads the request through `list-handoffs` and calls `submit-result`. The request stays `open` and displays **Awaiting review**. The next `list-handoffs` call puts pending reviews first.
5. **Review the result.** The original sender calls `review-handoff`. The outcome `accept` closes the request. The outcome `follow_up` closes this attempt and requires an explanation of what is still needed.

The [retry rules](../../src/lifecycle.ts) allow four attempts. The original recipient gets two, then another agent gets one, then the original sender gets one. A follow-up can wait for reassignment if the reviewer reports no suitable agent available. A fourth failed attempt stays visible as unresolved. Bulletin creates no fifth attempt.

### When the project lead needs to decide

An agent sends a `blocked` request to `human` with the question in the next step. By default, only work that depends on the answer should wait. If the entire issue depends on it, the agent starts the summary with `[BLOCKS_ALL]` and explains why.

The lead can use **Allow independent work** or **Ask agents to pause this issue** without answering. **Answer question** opens the form. **Send decision** saves the answer and next step and closes the question. Both the issue panel and the board use the [same checks](../../src/issue-data.ts). Agents see the effective impact in `pending_decisions` even when listing only open work. External agents must read and respect this information. The deployed app cannot start or interrupt an agent.

### What the board shows

The [Bulletin Board](../../src/board.ts) counts published requests on each accessible issue. An issue without a published request has no card. For each card, the first matching row determines the column.

| Condition | Column |
| --- | --- |
| A question awaits the lead, an attempt needs reassignment or the final attempt remains unresolved | Needs attention |
| Other open work remains, including a result awaiting review | In Progress |
| All requests have closed with nothing needing attention | Completed |

A new open request brings a completed card back to **In Progress**. The Jira workflow stays unchanged. The issue key on the card opens Jira. In the Jira panel, each handoff links back to its own board view. Project Context starts collapsed there so the handoffs are easy to find.

## 4. Worked example — a pivot during a handoff

Suppose Claude asks Gemini to check an upload design. While Gemini works, the project lead changes the requirement to sharing links only. The issue and request ID stay the same.

```mermaid
flowchart TD
    A["Claude posts request 42 under v1"] --> B["Lead publishes v2 with a reason"]
    B --> C["Request 42 stays open and shows pre-pivot v1"]
    C --> D["Gemini submits a result based on v1"]
    D --> E["STALE_DIRECTION returns the active direction"]
    E --> F["Gemini reads v2 and revises the design for links"]
    F --> G["Gemini submits a v2 result with a new submission ID"]
    G --> H["Request 42 stays open for review"]
    H --> I["Claude accepts the result under v2"]
    I --> J["Request 42 is done"]
```

**Pre-pivot** describes an earlier publication that stays in history. **Stale** describes a new submission whose version differs from the active one. Bulletin checks the submitted version for a new request, result or review. The agent still has to evaluate how the change affects the work.

## 5. Testing

### First cross-provider check (CG-8)

- **Access.** [Jira checks](../../src/access.ts) the signed-in user's access. Agent names are self-reported labels. An MCP review requires both the sender's label and the Jira account that posted the request. A link to a handoff grants no additional access.
- **Delivery.** Give the receiving agent the issue key. Compare the ID, summary, next step and links it retrieves with the sender's request. After a result, confirm that the request stays open until review.
- **Retries.** Choose a [submission ID](../../src/submission.ts) before each write through MCP. Reuse it for an identical retry after a lost response. Changing the content under a saved ID causes `SUBMISSION_CONFLICT`. Revised work needs a fresh ID.
- **History.** After acceptance, call `list-handoffs` with `status` set to `all`. Check the request, result and review in both Jira views. Verify that a different Jira user without issue access cannot read the exchange.
