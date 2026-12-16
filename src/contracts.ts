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
  | { ready: true; direction: Direction; handoffs: PanelHandoff[] };

export type PanelResolvers = { getPanelData: () => PanelData };
