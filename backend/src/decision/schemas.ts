import type { DecisionPoint, DecisionTypes } from "../contracts/types.js";
import { DECISION_SCHEMAS } from "../workflow/guards.js";

export interface ValidationOutcome<T> { valid: boolean; parsed: T | null; confidence: number | null; errors: string[]; }

export interface ValidateDecisionOptions { requireConfidence?: boolean; }

function extractJSON(text: string): unknown {
    if (text.indexOf('{') === -1 || text.lastIndexOf('}') < text.indexOf('{')) return null;
    try { return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)); }
    catch { return null; }
}

export function parseAndValidateDecision<P extends DecisionPoint>(point: P, rawOutput: string, options: ValidateDecisionOptions = {}): ValidationOutcome<DecisionTypes[P]> {
    const requireConfidence = options.requireConfidence?? true;
    const json = extractJSON(rawOutput);

    if (json === null) return { valid: false, parsed: null, confidence: null, errors: ["Raw output does not contain a valid JSON object"] };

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
        return { valid: false, parsed: null, confidence: null, errors: ["confidence must be a number in [0, 1]"]};
    }

    return { valid: true, parsed: finalValue, confidence, errors: [] };
}