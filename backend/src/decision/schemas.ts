import type { DecisionPoint, DecisionTypes } from "../contracts/types.js";
import { DECISION_SCHEMAS } from "../workflow/guards.js";

export interface ValidationOutcome<T> { valid: boolean; parsed: T | null; confidence: number | null; errors: string[]; }

export interface ValidateDecisionOptions { requireConfidence?: boolean; }

export function parseAndValidateDecision<P extends DecisionPoint>(point: P, rawOutput: string, options: ValidateDecisionOptions = {}): ValidationOutcome<DecisionTypes[P]> {
    const requireConfidence = options.requireConfidence?? true;
    let json: unknown;

    try { json = JSON.parse(rawOutput); }
    catch { return { valid: false, parsed: null, confidence: null, errors: ["Raw output that is impossible to parse in JSON"]};}

    const checkValidity = DECISION_SCHEMAS[point].safeParse(json);
    if (!checkValidity.success) {
        return {
            valid: false,
            parsed: null,
            confidence: null,
            errors: checkValidity.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
        };
    }

    const finalValue = checkValidity.data as DecisionTypes[P];
    const confidence = typeof finalValue.confidence === "number" && Number.isFinite(finalValue.confidence) ? finalValue.confidence: null;

    if (requireConfidence && confidence === null) {
        return { valid: false, parsed: null, confidence: null, errors: ["confidence's value expected to be numerical and in [0, 1]"]};
    }

    return { valid: true, parsed: finalValue, confidence, errors: [] };
}