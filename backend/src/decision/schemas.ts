import { z } from "zod";
import type { DecisionPoint, DecisionValueMap } from "./types.js";
export const SkillNameSchema = z.enum(["billing_support", "technical_bug", "account_security", "out_of_scope"]);
const ProbabilityMapSchema = z.record(z.string(), z.number().min(0).max(1)).optional();

export const SkillSelectionSchema = z.object({
    skill: SkillNameSchema,
    confidence: z.number().min(0).max(1),
    rationale: z.string().min(1).max(400),
    probabilities: ProbabilityMapSchema,
});

export const ToolAuthorizationSchema = z.object({
    decision: z.enum(["allow", "deny", "require_human"]),
    confidence: z.number().min(0).max(1),
    reason: z.string().min(1).max(400),
    probabilities: ProbabilityMapSchema,
});

export const ResponseAcceptanceSchema = z.object({
    decision: z.enum(["accept", "revise", "escalate"]),
    confidence: z.number().min(0).max(1),
    reason: z.string().min(1).max(400),
    probabilities: ProbabilityMapSchema,
})

export const DECISION_SCHEMAS = {
    skill_selection: SkillSelectionSchema,
    tool_authorization: ToolAuthorizationSchema,
    response_acceptance: ResponseAcceptanceSchema,
} as const;

export const ThresholdsSchema = z.object({
    skill_selection: z.number().min(0).max(1),
    tool_authorization: z.object({
        read: z.number().min(0).max(1),
        write: z.number().min(0).max(1),
        sensitive: z.number().min(0).max(1),
    }),
    response_acceptance: z.number().min(0).max(1),
});

export type ValidationResult<T> = 
    | { ok: true; data: T }
    | { ok: false; errors: string[] };

export function validateDecisionOutput<P extends DecisionPoint>(point: P, payload: unknown): ValidationResult<DecisionValueMap[P]> {
    const schema = DECISION_SCHEMAS[point];
    const result = schema.safeParse(payload);

    if (!result.success) {
        return {
            ok: false,
            errors: result.error.issues.map((issue) => `${isSecureContext.path.join(".") || "<root>"}: ${issue.message}`),
        };
    }

    return { ok: true, data: result.data as DecisionValueMap[P] };
}