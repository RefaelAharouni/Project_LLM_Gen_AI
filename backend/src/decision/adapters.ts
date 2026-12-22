import type { DecisionContext, DecisionPoint } from "../contracts/types.js";
import { buildInstructionDecision, getChoicesForPoint, serializeDecisionContext } from "./prompts.js";

export interface AdapterCallResult { rawOutput: string; tokensUsed?: number; }
export interface DecisionModelAdapter {
    readonly modelId: string;
    call(point: DecisionPoint, context: DecisionContext, signal?: AbortSignal): Promise<AdapterCallResult>;
}

export interface StrandsDeciderConfig { baseUrl: string; path?: string; model: string; apiKey?: string; }

function buildRequestedBodyOfStrands(point: DecisionPoint, context: DecisionContext, model: string): Record<string, unknown> {
    return { 
        model, 
        decision_point: point, 
        instruction: buildInstructionDecision(point, context), 
        choices: getChoicesForPoint(point), 
        context: serializeDecisionContext(point, context)
    };
}


function unwrapResponseStrands(bodyText: string): AdapterCallResult {
    let envelope: unknown;
    try { envelope = JSON.parse(bodyText); }
    catch { return { rawOutput: bodyText}; }

    if (typeof envelope !== "object" || envelope === null) { return { rawOutput: bodyText }; }

    const record = envelope as Record<string, unknown>;
    const rawUsage = record["usage"];
    const usage = typeof rawUsage === "object" && rawUsage !== null
        ? (rawUsage as Record<string, unknown>)
        : undefined;
    
    const tokens = typeof usage?.["total_tokens"] === "number" ? usage["total_tokens"] : undefined;
    const candidate = record["output"] ?? record["decision"] ?? envelope;
    const rawOutput = typeof candidate === "string" ? candidate: JSON.stringify(candidate);
    return { rawOutput, ...(tokens !== undefined && { tokensUsed: tokens })};
}


export class StrandsDeciderAdapter implements DecisionModelAdapter {
    readonly modelId: string;
    private readonly endpointUrl: string;

    constructor(private readonly config: StrandsDeciderConfig) {
        this.modelId = config.model;
        const base = config.baseUrl.replace(/\/$/, "");
        const route = config.path ?? "/decide";
        this.endpointUrl = `${base}${route.startsWith("/") ? route: `/${route}`}`;
    }

    async call(point: DecisionPoint, context: DecisionContext, signal?: AbortSignal): Promise<AdapterCallResult> {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (this.config.apiKey) { headers["Authorization"] = `Bearer ${this.config.apiKey}`; }

        const response = await fetch(this.endpointUrl, {
            method: "POST",
            headers,
            body: JSON.stringify(buildRequestedBodyOfStrands(point, context, this.modelId)),
            ...(signal !== undefined && { signal }),
        });

        const textBody = await response.text();
        if (!response.ok) { throw new Error(`Strands Decider HTTP ${response.status}: ${textBody.slice(0, 200)}`); }
        return unwrapResponseStrands(textBody);
    }
}


export class MockDeciderAdapter implements DecisionModelAdapter {
    readonly modelId = "mock-decider";
    async call(point: DecisionPoint, context: DecisionContext): Promise<AdapterCallResult> {
        const ticket = context.ticket.toLowerCase();
        if (point === "skill_selection") {
            if (/(payment|problem).*(card|account)|\bi do not know\b/i.test(ticket)) {
                return { rawOutput: JSON.stringify({ skill: "card_management", confidence: 0.45 })};
            }

            if (/card|lost|stolen|block|opposition/i.test(ticket)) {
                return { rawOutput: JSON.stringify({ skill: "card_management", confidence: 0.94 }) };
            }

            if (/loan|credit|borrow|simulate|rate/i.test(ticket)) {
                return { rawOutput: JSON.stringify({ skill: "loan_request", confidence: 0.91 }) };
            }

            if (/balance|account|transaction|transfer|statement/i.test(ticket)) {
                return { rawOutput: JSON.stringify({ skill: "account_info", confidence: 0.95 }) };
            }

            return { rawOutput: JSON.stringify({ skill: "out_of_scope", confidence: 0.90 }) };
        }

        if (point === "tool_authorization") {
            return { rawOutput: JSON.stringify({ decision: "allow", reason: `Tool ${context.tool?.name ?? "unknown"} coherent with ${context.skill ?? "demand"}`, confidence: 0.92 }) };
        }

        const draft = context.draft?.trim() ?? "";
        if (draft.length === 0) {
            return { rawOutput: JSON.stringify({ decision: "revise", confidence: 0.85 }) };
        }

        return { rawOutput: JSON.stringify({ decision: "accept", confidence: 0.88 }) };
    }
}