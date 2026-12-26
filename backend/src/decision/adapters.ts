import type { DecisionContext, DecisionPoint } from "../contracts/types.js";
import { getChoicesForPoint } from "./prompts.js";

export interface AdapterCallResult { rawOutput: string; tokensUsed?: number; }
export interface DecisionModelAdapter {
    readonly modelId: string;
    call(point: DecisionPoint, context: DecisionContext, signal?: AbortSignal): Promise<AdapterCallResult>;
}

export interface StrandsDeciderConfig { baseUrl: string; path?: string; model: string; apiKey?: string; }

const SYSTEM_ONE_INSTRUCTIONS: Record<DecisionPoint, string> = {
    skill_selection:
        "Classify the customer's banking request into the single most appropriate skill. Choose out_of_scope if it is unrelated to banking accounts, cards, or loans.",
    tool_authorization:
        "Decide whether executing the proposed banking tool should run automatically, require human advisor approval, or be denied based on the customer request, selected skill, and tool risk level.",
    response_acceptance:
        "Decide whether the draft answer to the customer is accurate, strictly grounded in toolResult (exact amounts and facts), and directly answers the ticket.",
};

const OPTION_DESCRIPTIONS: Record<DecisionPoint, Record<string, string>> = {
    skill_selection: {
        account_info: "Account balance, transactions, statements, or transfers.",
        loan_request: "Loans, credit, borrowing, interest rates, or simulations.",
        card_management: "Lost, stolen, blocked, frozen, or compromised bank cards.",
        out_of_scope: "Anything unrelated to retail banking accounts, loans, or cards.",
    },
    tool_authorization: {
        allow: "Coherent with the request and low risk (such as read-only lookups); safe to execute automatically.",
        require_human: "Sensitive or high-impact action (risk is sensitive, e.g. blocking a card); must wait for human advisor approval.",
        deny: "Unsafe, unauthorized, or unrelated to the customer's request; refuse to execute.",
    },
    response_acceptance: {
        accept: "Directly answers the ticket and every number and fact matches toolResult accurately.",
        revise: "Contains a wrong or hallucinated figure, missing detail, or phrasing error that rewriting can fix.",
        escalate: "Cannot be answered safely or accurately automatically; hand over to a human advisor.",
    },
};

function buildStateForStrands(point: DecisionPoint, context: DecisionContext): Record<string, unknown> {
    if (point === "skill_selection") {
        return { ticket: context.ticket };
    }
    if (point === "tool_authorization") {
        return {
            ticket: context.ticket,
            skill: context.skill ?? null,
            tool: context.tool ?? null,
        };
    }
    return {
        ticket: context.ticket,
        skill: context.skill ?? null,
        toolResult: context.toolResult ?? null,
        draft: context.draft ?? null,
    };
}

function buildRequestedBodyOfStrands(point: DecisionPoint, context: DecisionContext): Record<string, unknown> {
    const descriptions = OPTION_DESCRIPTIONS[point];
    const criteria: Record<string, string | null> = {};
    for (const choice of getChoicesForPoint(point)) {
        criteria[choice] = descriptions[choice] ?? null;
    }

    return {
        state: buildStateForStrands(point, context),
        questions: {
            [point]: {
                type: "choice",
                instructions: SYSTEM_ONE_INSTRUCTIONS[point],
                criteria,
            },
        },
    };
}

function unwrapResponseStrands(point: DecisionPoint, bodyText: string): AdapterCallResult {
    let envelope: unknown;
    try { envelope = JSON.parse(bodyText); }
    catch { return { rawOutput: bodyText }; }

    if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) {
        return { rawOutput: bodyText };
    }

    const record = envelope as Record<string, unknown>;
    const rawUsage = record["usage"];
    const usage = typeof rawUsage === "object" && rawUsage !== null
        ? (rawUsage as Record<string, unknown>)
        : undefined;

    const hasV1Usage =
        typeof usage?.["input_tokens"] === "number" ||
        typeof usage?.["output_tokens"] === "number";
    const tokens = hasV1Usage
        ? (typeof usage?.["input_tokens"] === "number" && Number.isFinite(usage["input_tokens"]) ? usage["input_tokens"] : 0) +
          (typeof usage?.["output_tokens"] === "number" && Number.isFinite(usage["output_tokens"]) ? usage["output_tokens"] : 0)
        : undefined;

    const rawAnswers = record["answers"];
    if (typeof rawAnswers !== "object" || rawAnswers === null || Array.isArray(rawAnswers)) {
        return { rawOutput: bodyText, ...(tokens !== undefined && { tokensUsed: tokens }) };
    }

    const rawAnswer = (rawAnswers as Record<string, unknown>)[point];
    if (typeof rawAnswer !== "object" || rawAnswer === null || Array.isArray(rawAnswer)) {
        return { rawOutput: bodyText, ...(tokens !== undefined && { tokensUsed: tokens }) };
    }

    const answer = rawAnswer as Record<string, unknown>;
    if (
        answer["type"] !== "choice" ||
        typeof answer["choice"] !== "string" ||
        typeof answer["confidence"] !== "number" ||
        !Number.isFinite(answer["confidence"])
    ) {
        return { rawOutput: JSON.stringify(answer), ...(tokens !== undefined && { tokensUsed: tokens }) };
    }

    const choice = answer["choice"];
    const confidence = answer["confidence"];
    const probabilities =
        typeof answer["probabilities"] === "object" &&
        answer["probabilities"] !== null &&
        !Array.isArray(answer["probabilities"])
            ? (answer["probabilities"] as Record<string, unknown>)
            : {};

    let normalized: Record<string, unknown>;
    if (point === "skill_selection") {
        normalized = { skill: choice, confidence };
    } else if (point === "tool_authorization") {
        const p = probabilities[choice];
        const probText = typeof p === "number" && Number.isFinite(p) ? `, p=${p.toFixed(3)}` : "";
        normalized = {
            decision: choice,
            reason: `System One decision "${choice}" (confidence=${confidence.toFixed(3)}${probText})`,
            confidence,
        };
    } else {
        normalized = { decision: choice, confidence };
    }

    return {
        rawOutput: JSON.stringify(normalized),
        ...(tokens !== undefined && { tokensUsed: tokens }),
    };
}

export class StrandsDeciderAdapter implements DecisionModelAdapter {
    readonly modelId: string;
    private readonly endpointUrl: string;

    constructor(private readonly config: StrandsDeciderConfig) {
        this.modelId = config.model.trim() || "strands-decider-E2B-gemma4-v2-2611";
        const base = config.baseUrl.trim().replace(/\/+$/, "");
        const route = config.path?.trim() || "/v1/systemone";
        this.endpointUrl = `${base}${route.startsWith("/") ? route : `/${route}`}`;
    }

    async call(point: DecisionPoint, context: DecisionContext, signal?: AbortSignal): Promise<AdapterCallResult> {
        const headers: Record<string, string> = { "Content-Type": "application/json" };
        if (this.config.apiKey) { headers["Authorization"] = `Bearer ${this.config.apiKey}`; }

        const response = await fetch(this.endpointUrl, {
            method: "POST",
            headers,
            body: JSON.stringify(buildRequestedBodyOfStrands(point, context)),
            ...(signal !== undefined && { signal }),
        });

        const textBody = await response.text();
        if (!response.ok) { throw new Error(`Strands Decider HTTP ${response.status}: ${textBody.slice(0, 200)}`); }
        return unwrapResponseStrands(point, textBody);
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

            if (/card|lost|stolen|block|freeze/i.test(ticket)) {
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
