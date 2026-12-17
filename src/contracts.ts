// Both the Jira panel and its backend resolver use this wire format. Keep it
// serialisable: the bridge transfers plain data, including dates as strings.
export type HandoffStatus = 'open' | 'blocked' | 'done';

export interface Direction {
  version: number;
  goal: string | null;
  constraints: string | null;
  agent_instructions: string | null;
  pivot_reason: string | null;
  since: string | null;
}

export interface PanelHandoff {
  id: number;
  fromAi: string;
  toAi: string;
  status: HandoffStatus;
  summary: string;
  nextPrompt: string;
  directionVersion: number;
  directionGoal: string | null;
  prePivot: boolean;
  createdAt: string;
}

export type PanelData =
  | { ready: false }
  | { ready: true; canAnswer: boolean; direction: Direction; handoffs: PanelHandoff[] };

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

export type PanelResolvers = {
  getPanelData: () => PanelData;
  answerDecision: (input: DecisionInput) => DecisionResult;
};
