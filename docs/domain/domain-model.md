# Bulletin Protocol — Domain Model

*Working draft by Benjamin, with assistance from ChatGPT Astra 6.3 via Codex.*

Bulletin Protocol lets AI agents from different providers pass work to one another through Jira without asking the developer to copy messages between them. The developer can change the goal while an agent is working. How can the next agent tell whether the work still fits that goal?

**The direction applies to the whole project. A handoff belongs to one Jira issue.** Each handoff records the version of the direction that guided the work. Comparing that version with the project's current version tells the recipient when to review earlier work.

## 1. Domain Concepts (Ubiquitous Language)

| Term | Meaning in Bulletin Protocol | Story |
| --- | --- | --- |
| Developer (human) | The person who sets the goal, reviews progress and answers questions that require human judgement. | All |
| AI agent | A software participant that reads the direction, performs work and sends or receives handoffs. | All |
| Project | The Jira project whose issues share a direction. A change to one project's direction leaves other projects unaffected. | CG-8–CG-13 |
| Jira issue | The unit of work that a handoff concerns. Its issue key lets two agents find the same conversation. | CG-8 |
| Handoff | A message with a sender, recipient, summary, next step and the direction version the sender worked under. Each accepted handoff has its own ID. | CG-8 |
| Project direction | The developer's goal for the project, together with any constraints and instructions for agents. | CG-9 |
| Direction version | A number that identifies a particular direction within a project. Version `0` means the developer has yet to set a direction. | CG-9, CG-10 |
| Pivot | A change to an existing direction. The developer sets a new goal or constraints and records the reason for the change. | CG-9 |
| Stale handoff submission | A proposed handoff whose direction version differs from the active version when submitted. Bulletin rejects it. | CG-10 |
| Pre-pivot handoff | A handoff that Bulletin accepted under an earlier direction. It remains available for review. | CG-10, CG-11 |
| Decision request | A handoff addressed to the developer that identifies a question blocking the next step. | CG-12 |
| Artifact | Supporting material such as a file, design document or commit. | CG-13 |
| Reference | An attachment ID or link that tells the recipient where to find an artifact. | CG-13 |

The **Direction Board** (CG-11) is a view of these concepts. It shows the active direction alongside recent handoffs, including work that predates a pivot and questions awaiting a decision.

## 2. Relationships

The diagram shows how the concepts fit together. `1` means exactly one, `0..1` means optional and `0..*` means any number, including none.

```mermaid
classDiagram
    direction TB
    class Project {
        key
    }
    class JiraIssue["Jira issue"] {
        key
    }
    class ProjectDirection["Project direction"] {
        version
        goal
        constraints
        agentInstructions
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
        createdAt
    }
    class Reference {
        attachmentId or URL
    }
    class Artifact {
        name
    }
    Project "1" --> "0..*" JiraIssue : contains
    Project "1" --> "0..*" ProjectDirection : records
    JiraIssue "1" <-- "0..*" Handoff : concerns
    ProjectDirection "0..1" <-- "0..*" Handoff : based on
    Artifact "1" <-- "0..*" Reference : points to
    Reference "0..*" <-- "1" Handoff : includes
```

### How to read the diagram

Imagine you ask Claude to design a file upload screen. Claude sketches it and sends Codex a message on CG-8 asking, “Can you check what happens if someone chooses a file that’s too large?”

That message is **handoff #42**. Start at the **Handoff** box at the bottom of the diagram and follow its three arrows.

1. **Which task is this about?** Follow *concerns* to **Jira issue**. The `1` at that end means #42 belongs to exactly one issue, CG-8. Read the line in reverse and the `0..*` tells you that CG-8 can have any number of handoffs, including none when you first create it.
2. **What was the goal?** Follow *based on* to **Project direction**. Claude worked under v1, when the goal was to support uploads. The `0..1` allows for work that starts before you set the project's first direction.
3. **Where’s the sketch?** Follow *includes* to **Reference**, then *points to* to **Artifact**. Claude attached the sketch to CG-8. The attachment ID is the reference. The sketch itself is the artifact.

When Codex picks up #42, it knows what to check, why it matters and where to find the sketch. You never had to copy the conversation across.

### Senders, versions and replies

- **People and agents.** Each handoff has one sender and one intended recipient. Either role can be filled by a developer or an AI agent. The recipient is responsible for the next step. Anyone authorised to view the issue can read its handoffs. Choosing a recipient does not change Jira permissions.
- **Direction history.** A handoff always records a version. At version `0` there is no saved direction to point to. From version `1` onward, the project and version together identify the direction used.
- **Replies.** A handoff can answer one earlier handoff on the same issue. The reply has its own ID, version and next step. Following the replies shows how the work progressed.

## 3. Business Rules

These rules describe the intended MVP. The implementation notes below identify gaps in the current app.

| Rule | Expected behaviour | Story |
| --- | --- | --- |
| BR-01 · Share work | Only participants with access to the relevant Jira issue may post or read its handoffs. An authorised recipient can retrieve the same handoff ID, summary and next step across providers. | CG-8 |
| BR-02 · Steer the project | Only an authorised developer can set or change the direction. The first direction is version `1`. Each pivot adds a new version with a reason and preserves the earlier versions. The highest version is active. | CG-9 |
| BR-03 · Check the version | The sender supplies the version used for the work. On a mismatch, Bulletin returns `STALE_DIRECTION` and the active direction. It saves no handoff and leaves any handoff being answered unchanged. | CG-10 |
| BR-04 · Preserve history | A pivot flags previously accepted handoffs from older versions as pre-pivot. It leaves their content, original versions and work statuses intact. | CG-10, CG-11 |
| BR-05 · Show the current goal | The developer can see the active goal and version beside the issue's recent handoffs. Before the first direction, the view makes clear that no goal has been set. | CG-11 |
| BR-06 · Request a decision | An agent waiting for a human decision addresses a blocked handoff to the developer and states the question. A reply records the decision and the next step. | CG-12 |
| BR-07 · Share references | A recipient can retrieve the same reference the sender supplied. A Jira attachment must belong to the handoff's issue. Opening the artifact depends on the recipient's access to its source. | CG-13 |
| BR-08 · Complete a handoff | An accepted reply marks the handoff it answers as done. Completing a handoff leaves the Jira issue's workflow status unchanged. | CG-8, CG-12 |

### Handoff status and direction version

| Status | Meaning |
| --- | --- |
| `open` | The recipient has a next step to take. |
| `blocked` | Progress depends on a decision or missing information. |
| `done` | An accepted reply has closed this handoff. |

**Pre-pivot** is independent of status. An open handoff can become pre-pivot and still need a reply. A rejected submission never enters the handoff history.

## 4. Worked example — a pivot during a handoff

Suppose the developer's first goal is to support file uploads. On CG-8, Agent A posts handoff **#42** asking Agent B to review an upload design. Agent B starts work. The developer then changes the goal to sharing links only.

```mermaid
flowchart TD
    A["Handoff #42 accepted under v1"] --> B["Developer pivots to v2"]
    B --> C["#42 remains open under v1"]
    C --> D{"Reply version?"}
    D -->|v1| E["Reject reply, return v2 and keep #42 open"]
    D -->|v2| F["Accept revised reply and close #42"]
```

After the pivot, **#42 is pre-pivot**. A new reply based on v1 is **stale**. Agent B needs to review the design against v2 and can then propose a way to share links. Bulletin checks the version the agent supplies. It cannot tell whether the agent actually reconsidered the design.

## 5. From model to implementation

### First cross-provider check (CG-8)

1. Agent A reads the current direction and posts a handoff on CG-8 addressed to Agent B. Use a distinctive summary and next step. Record the ID Bulletin returns.
2. Give Agent B, running through a different provider, only the issue key. Ask it to retrieve its handoff through Bulletin.
3. Compare the retrieved ID with the ID Bulletin returned to Agent A. Compare the summary and next step with what Agent A sent. All three must match without the developer copying the message between clients.

This checks the sharing part of BR-01. A separate test with a user who lacks issue access is needed to verify the permission rule.

### Implementation status

| Area | Current implementation | Work still to verify or build |
| --- | --- | --- |
| Handoffs | The [MCP tools](../../src/tools.ts) support posting, listing, replying and checking direction versions. The backend checks Jira access as the caller before querying shared data. | Verify cross-provider retrieval. Verify allowed and denied reads and writes with separate Jira accounts. |
| Steering | The [Jira panel](../../src/frontend/index.tsx) reads the current direction and recent handoffs. | Add the developer's direction editor and test a pivot during active work. |
| Decisions | A blocked handoff can carry a question for the developer. | Verify how a developer responds. A blocked status alone cannot pause or restart an external agent. |
| References | Handoffs can reference Jira attachments by ID. | Add and test links to external documents and commits. |
