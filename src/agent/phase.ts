export type AgentPhase = "normal" | "memory";

export interface MutableAgentPhase {
  value: AgentPhase;
}

export interface ToolExecutionDecision {
  allowed: boolean;
  reason?: string;
}

export type ToolExecutionGuard = (toolName: string) => ToolExecutionDecision;
