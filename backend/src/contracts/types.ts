/**
 * Shared types used by the whole team.
 * Talk to the team before changing this file: every module depends on it.
 * Each section names its owner.
 */
import type { z } from "zod";

// ─────────────────────────────────────────────────────────────────────────────
// Decision (owner: P2, decision layer)
// ─────────────────────────────────────────────────────────────────────────────

/** rule = fixed rules, llm = plain LLM, decider = typed decision layer. */
export type DecisionMode = "rule" | "llm" | "decider";
export const DECISION_MODES = ["rule", "llm", "decider"] as const satisfies readonly DecisionMode[];

export type DecisionPoint = "skill_selection" | "tool_authorization" | "response_acceptance";
export const DECISION_POINTS = [
  "skill_selection",
  "tool_authorization",
  "response_acceptance",
] as const satisfies readonly DecisionPoint[];

export type SkillName = "account_info" | "loan_request" | "card_management";
export const SKILL_NAMES = [
  "account_info",
  "loan_request",
  "card_management",
] as const satisfies readonly SkillName[];

export interface SkillSelection {
  skill: SkillName | "out_of_scope";
  confidence?: number;
}

export interface ToolAuthorization {
  decision: "allow" | "deny" | "require_human";
  reason: string;
  confidence?: number;
}

export interface ResponseAcceptance {
  decision: "accept" | "revise" | "escalate";
  confidence?: number;
}

/** Output type of each decision point. */
export interface DecisionTypes {
  skill_selection: SkillSelection;
  tool_authorization: ToolAuthorization;
  response_acceptance: ResponseAcceptance;
}

export interface DecisionOutcome<T> {
  /** Raw output (LLM text, or JSON in rule mode). */
  rawOutput: string;
  /** Typed output, or null if it could not be parsed. */
  parsed: T | null;
  confidence: number | null;
  /** true if `parsed` matches the expected shape. */
  valid: boolean;
  decisionSource: DecisionMode;
  latencyMs: number;
  tokensUsed?: number;
}

/** What the workflow gives the decider. */
export interface DecisionContext {
  runId: string;
  ticket: string;
  /** Attempt number (0 = first try, 1 = retry). */
  attempt: number;
  /** How many times the answer was already rewritten. */
  revision: number;
  skill?: SkillName;
  tool?: {
    name: string;
    risk: ToolRisk;
    input: unknown;
  };
  toolResult?: unknown;
  draft?: string;
}

export interface Decider {
  readonly mode: DecisionMode;
  decide<P extends DecisionPoint>(
    point: P,
    context: DecisionContext,
    signal?: AbortSignal,
  ): Promise<DecisionOutcome<DecisionTypes[P]>>;
}

// ─────────────────────────────────────────────────────────────────────────────
// LLM (owner: P3, LLM client)
// ─────────────────────────────────────────────────────────────────────────────

export interface LLMResult {
  text: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
}

export interface LLMClient {
  generate(prompt: string, signal?: AbortSignal): Promise<LLMResult>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Tools and skills (owner: P3, skills and tools)
// ─────────────────────────────────────────────────────────────────────────────

export type ToolRisk = "read" | "write" | "sensitive";

export interface ToolPermission {
  risk: ToolRisk;
  allowedSkills: SkillName[];
}

export interface ToolDefinition<I = unknown, O = unknown> {
  name: string;
  description: string;
  inputSchema: z.ZodType<I>;
  outputSchema: z.ZodType<O>;
  permission: ToolPermission;
  execute(input: I, signal: AbortSignal): Promise<O>;
}

export interface SkillDefinition {
  name: SkillName;
  description: string;
  /** Picks the tool for this request (undefined or absent = the LLM answers directly). */
  selectTool?(ticket: string): string | undefined;
  buildToolInput(ticket: string): unknown;
  buildPrompt(ticket: string, toolResult: unknown | null, revision: number): string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Modules loaded by server.ts (each owner exports this from their folder's index.ts)
// ─────────────────────────────────────────────────────────────────────────────

/** backend/src/decision/index.ts */
export interface DecisionModule {
  getDecider(mode: DecisionMode): Decider;
  registerDecider?(mode: DecisionMode, decider: Decider): void;
}
/** backend/src/llm/index.ts */
export interface LLMModule {
  createLLMClient(provider: string): LLMClient;
}
/** backend/src/tools/index.ts */
export interface ToolsModule {
  getTool(name: string): ToolDefinition | undefined;
}
/** backend/src/skills/index.ts */
export interface SkillsModule {
  getSkill(name: SkillName): SkillDefinition | undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Workflow (owner: P1, architecture and workflow)
// ─────────────────────────────────────────────────────────────────────────────

export enum WorkflowState {
  RECEIVED = "RECEIVED",
  SKILL_DECIDED = "SKILL_DECIDED",
  TOOL_AUTH_CHECK = "TOOL_AUTH_CHECK",
  TOOL_EXECUTED = "TOOL_EXECUTED",
  RESPONSE_DRAFTED = "RESPONSE_DRAFTED",
  PENDING_HUMAN = "PENDING_HUMAN",
  DONE = "DONE",
  ESCALATED = "ESCALATED",
  FAILED = "FAILED",
}

export type HumanAction = "approve" | "reject" | "escalate";
export const HUMAN_ACTIONS = ["approve", "reject", "escalate"] as const satisfies readonly HumanAction[];

export type PendingReason =
  | "sensitive_tool" // sensitive tool: a human must always approve
  | "require_human" // the decider asked for a human
  | "low_confidence"; // confidence below the threshold

export interface PendingHuman {
  reason: PendingReason;
  decisionPoint: DecisionPoint;
  /** What the human approves: running a tool or sending an answer. */
  subject: "tool" | "response";
  toolName?: string;
  toolInput?: unknown;
  draft?: string;
  message: string;
  since: string;
}

export interface TransitionRecord {
  from: WorkflowState;
  to: WorkflowState;
  at: string;
  reason?: string;
}

export interface RunDecisions {
  skill_selection?: SkillSelection;
  tool_authorization?: ToolAuthorization;
  response_acceptance?: ResponseAcceptance;
}

export interface RunState {
  runId: string;
  ticket: string;
  mode: DecisionMode;
  /** false = batch mode (/eval): never pauses, escalates instead. */
  interactive: boolean;
  state: WorkflowState;
  steps: number;
  revision: number;
  skill?: SkillName | "out_of_scope";
  toolName?: string;
  toolInput?: unknown;
  toolResult?: unknown;
  draft?: string;
  finalResponse?: string;
  decisions: RunDecisions;
  pending?: PendingHuman;
  /** Why the run paused, escalated or was refused (e.g. "out_of_scope"). */
  reason?: string;
  error?: string;
  history: TransitionRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface RunResponse {
  runId: string;
  traceId: string;
  state: WorkflowState;
  mode: DecisionMode;
  skill?: SkillName | "out_of_scope";
  toolName?: string;
  response?: string;
  decisions: RunDecisions;
  pending?: PendingHuman;
  reason?: string;
  error?: string;
  steps: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Traces (owner: P1)
// ─────────────────────────────────────────────────────────────────────────────

export type TraceEventType =
  | "run_started"
  | "transition"
  | "decision"
  | "decision_retry"
  | "llm_call"
  | "tool_call"
  | "tool_result"
  | "guard_violation"
  | "human_pause"
  | "human_resume"
  | "run_finished"
  | "error";

export interface TraceEvent {
  runId: string;
  seq: number;
  timestamp: string;
  decisionMode: DecisionMode;
  type: TraceEventType;
  from?: WorkflowState;
  to?: WorkflowState;
  data?: Record<string, unknown>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Evaluation (owner: P4/P5, dataset and evaluation)
// ─────────────────────────────────────────────────────────────────────────────

export type FinalAction = "DONE" | "ESCALATED" | "PENDING_HUMAN" | "FAILED";

export interface Scenario {
  id: string;
  input: string;
  tag: string;
  expected_skill: SkillName | "out_of_scope";
  expected_tool_auth: ToolAuthorization["decision"] | null;
  expected_final_action: FinalAction;
}
