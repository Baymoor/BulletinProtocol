// Both the Jira panel and its backend resolver use this wire format. Keep it
// serialisable: the bridge transfers plain data, including dates as strings.
export const ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,31}-[1-9][0-9]{0,9}$/;

export type HandoffStatus = 'open' | 'blocked' | 'done';

export interface Direction {
  version: number;
  goal: string | null;
  // Older directions may have been published before repository links existed.
  repository_url?: string | null;
  constraints: string | null;
  agent_instructions: string | null;
  // Older directions predate the two optional review prompts.
  project_success?: string | null;
  taste?: string | null;
  pivot_reason: string | null;
  since: string | null;
  // Only field names cross the bridge. The previous text stays in history.
  changed_fields?: string[];
}

export type ReviewOutcome = 'accept' | 'follow_up' | 'close';

// A separate result or final review contribution attached to a parent handoff.
// Stored in its own table so each contribution keeps its own ID, author, timestamp,
// direction version, and validated reference links.
export interface PanelReply {
  id: number;
  fromAi: string;
  createdAt: string;
  directionVersion: number;
  summary: string;
  referenceUrls: string[];
  outcome?: ReviewOutcome;
  stillNeeded?: string;
}

export interface PanelHandoff {
  id: number;
  // Only the Jira issue panel needs an outbound link to the board.
  boardUrl?: string;
  // An older panel payload may omit this. The resolver checks the linked
  // request belongs to the same Jira issue before exposing its number.
  replyTo?: number | null;
  fromAi: string;
  toAi: string;
  status: HandoffStatus;
  summary: string;
  nextPrompt: string;
  directionVersion: number;
  directionGoal: string | null;
  prePivot: boolean;
  createdAt: string;
  // Optional enriched fields supplied by newer issue panel reads. Older payloads
  // may omit every field below without breaking the panel.
  referenceUrls?: string[];
  result?: PanelReply;
  review?: PanelReply;
  followUpOf?: number | null;
  awaitingReview?: boolean;
  alertLead?: boolean;
  unresolved?: boolean;
  awaitingReassignment?: boolean;
  // Only present for a question that still needs a decision.
  impact?: { blocksAll: boolean; overridden: boolean; reasonGiven: boolean };
  issueWeight?: number;
  handoffWeight?: number;
}

// canSteer tells the panel whether to offer the "Set direction" or "Change
// direction" button. It is only a hint for the UI: the server checks the
// caller again on every save, so hiding the button is never the protection.
export type PanelData =
  | { ready: false }
  | { ready: true; canAnswer: boolean; canSteer: boolean; direction: Direction; handoffs: PanelHandoff[] };

// Longest accepted text per field, counted after trimming. They match the
// column sizes of the directions table, so a valid form always fits.
export const DIRECTION_LIMITS = {
  goal: 2000,
  repositoryUrl: 1000,
  constraints: 4000,
  agentInstructions: 4000,
  projectSuccess: 2000,
  taste: 2000,
  pivotReason: 1000,
} as const;

// What the direction form sends. The panel never chooses the project or the
// author: the server takes both from the Jira context of the signed-in user.
// baseVersion is the version the form was opened on (0 when none is set yet).
// pivotReason is required for every change after the first direction.
export type SaveDirectionInput = {
  baseVersion: number;
  goal: string;
  // Omitting the field preserves the previous URL. An empty string clears it.
  repositoryUrl?: string;
  constraints: string;
  agentInstructions: string;
  projectSuccess: string;
  taste: string;
  pivotReason: string;
};

// On success, direction is the newly saved version. On STALE_DIRECTION it is
// the version someone else saved first, so the form can show it while the
// developer keeps the text they typed.
export type SaveDirectionResult =
  | { ok: true; direction: Direction }
  | { ok: false; error: string; message: string; direction?: Direction };

// The panel never chooses the project, issue, sender or recipient of a decision.
export type DecisionInput = {
  handoffId: number;
  directionVersion: number;
  decision: string;
  nextStep: string;
};

export type DecisionResult =
  | { ok: true; handoff_id: number }
  | { ok: false; error: string; message: string; direction?: Direction };

export type ImpactInput = {
  handoffId: number;
  directionVersion: number;
  blocksAll: boolean;
};
export type ImpactResult = { ok: true } | { ok: false; error: string; message: string };

export type PanelResolvers = {
  getPanelData: () => PanelData;
  answerDecision: (input: DecisionInput) => DecisionResult;
  changeDecisionImpact: (input: ImpactInput) => ImpactResult;
  saveDirection: (input: SaveDirectionInput) => SaveDirectionResult;
};

// The direction-only read stays independent of the board and issue permissions.
export type ProjectData =
  | { ready: false }
  | { ready: true; projectKey: string; canSteer: boolean; direction: Direction; earlier: Direction | null };

export type BoardLane = 'attention' | 'progress' | 'completed';
export interface BoardItem {
  issueKey: string;
  title: string;
  lane: BoardLane;
  active: number;
  decisions: number;
  completed: number;
  unresolved: number;
  unassigned: number;
}

export type BoardData = { ready: false } | { ready: true; items: BoardItem[] };
export type BoardDecisionInput = DecisionInput & { issueKey: string };

export type ProjectResolvers = {
  getBoard: () => BoardData;
  getBoardItem: (input: { issueKey: string; handoffId?: number }) => PanelData;
  answerBoardDecision: (input: BoardDecisionInput) => DecisionResult;
  changeBoardImpact: (input: ImpactInput & { issueKey: string }) => ImpactResult;
  getProjectData: (input: { earlierVersion?: number }) => ProjectData;
  saveProjectDirection: (input: SaveDirectionInput) => SaveDirectionResult;
};
