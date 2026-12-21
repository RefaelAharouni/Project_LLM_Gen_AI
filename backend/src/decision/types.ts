import { int } from "zod";

export type DecisionMode = "rule" | "llm" | "decider";
export type DecisionPoint = | "skill_selection" | "tool_authorization" | "response_acceptance";
export type SkillName = | "billing_support" | "technical_bug" | "account_security" | "out_of_scope";
export type ToolRiskLevel = "read" | "write" | "sensitive";
export type ExecutionMode = "interactive" | "eval";
export type ResolutionStatus = | "RESOLVED" | "PENDING_HUMAN" | "ESCALATED" | "DENIED";
export type EscalationReason = 
    | "INVALID_OUTPUT" 
    | "MODEL_ERROR" 
    | "TIMEOUT" 
    | "LOW_CONFIDENCE" 
    | "PERMISSION_DENIED" 
    | "SENSITIVE_TOOL_GUARD" 
    | "MODEL_ESCALATOR";

export interface DecisionContextMap {
    skill_selection: {
        userMessage: string;
        conversationSummary?: string | undefined;
        availableSkills: SkillName[];
    }

    tool_authorization: {
        userMessage: string;
        selectedSkill: SkillName;
        toolName: string;
        toolArgs: Record<string, unknown>;
        toolRisk: ToolRiskLevel;
        permissionAllowed: boolean;
    }

    response_acceptance: {
        userMessage: string;
        selectedSkill: SkillName;
        draftResponse: string;
        retrievedEvidence: string[];
        toolOutputsSummary: string;
        revisionCount: number;
    };
}

export interface SkillSelectedDecision {
    skill: SkillName;
    confidence: number;
    rationale: string;
    probabilities?: Record<string, number> | undefined;
}

export interface ToolAuthorizedDecision {
    decision: "allow" | "deny" | "require_human";
    confidence: number;
    reason: string;
    probabilities?: Record<string, number> | undefined;
}

export interface ResponseAcceptanceDecision {
    decision: "accept" | "revise" | "escalate";
    confidence: number;
    reason: string;
    probabilities?: Record<string, number> | undefined;
}

export interface DecisionValueMap {
    skill_selection: SkillSelectedDecision;
    tool_authorization: ToolAuthorizedDecision;
    response_acceptance: ResponseAcceptanceDecision;
}

export interface DecisionOutcome<P extends DecisionPoint> {
    point: P;
    decisionSource: DecisionMode;
    modelId: string;
    rawOutput: unknown;
    parsed: DecisionValueMap[P] | null;
    valid: boolean;
    validationErrors: string[];
    confidence: number | null;
    thresholdApplied: number | null;
    status: ResolutionStatus;
    effectiveAction: string;
    escalationReason: EscalationReason | null;
    attempts: number;
    latencyMs: number;
    tokensUsed?: number | undefined;
    timestamp: string;
}

export type AnyDecisionOutcome = {[K in DecisionPoint]: DecisionOutcome<K>;}[DecisionPoint];
export interface DecideOptions {executionMode?: ExecutionMode | undefined;}
export interface Decider {
    readonly mode: DecideMode;
    decide<P extends DecisionPoint>(point: P, context: DecisionContextMap[P], options?: DecideOptions): Promise<DecisionOutcome<P>>;
}
