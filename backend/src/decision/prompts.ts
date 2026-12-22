import { SKILL_NAMES, type DecisionContext, type DecisionPoint } from "../contracts/types.js";

export function getChoicesForPoint(p: DecisionPoint): readonly string[] {
    switch (p) { 
        case "skill_selection":
            return [...SKILL_NAMES, "out_of_scope"];
        case "tool_authorization":
            return ["allow", "deny", "require_human"];
        case "response_acceptance":
            return ["accept", "revise", "escalate"];
    }
}


export function buildInstructionDecision(p: DecisionPoint, context: DecisionContext): string {
    switch (p) {
        case "skill_selection":
            return ["Classify the client's request into one of those categories:",
                "- account_info: check the account balance or recent transactions.",
                "- loan_request: simulate a loan or send a loan request.",
                "- card_management: block a stolen or lost card.",
                "- out_of_scope: all demands outside this scope.",
                'Only answer in a JSON format: {"skill": "<choice>", "confidence": <0..1>}"'
            ].join("\n");

        case "tool_authorization":
            return ["Determine if the tool's execution asked is authorized:",
                `- Active skill: ${context.skill ?? "unknown"}.`,
                `- Tool: ${context.tool?.name ?? "unknown"} (risk: ${context.tool?.risk ?? "unknown"}).`,
                "- Choose allow if the action is sure and coherent, deny if the action is forbidden or incoherent or require_human if you have a doubt or if it causes a problem needing an advisor.",
                'Only answer in a JSON format: {"decision": "<choice>", "reason": "<small justification>", "confidence": <0..1>}.'
            ].join("\n");

        case "response_acceptance":
            return ["Check if the answer draft can be sent to the client:",
                `- Active skill: ${context.skill ?? "unknown"}.`,
                `- Current revision: ${context.revision}.`,
                "- Choose accept if the draft is clear, simple, faithful and supported by the tool, revise if the draft is incomplete or if it needs reformulation or escalate if it is too uncertain or sensitive.",
                'Only answer in a JSON format: {"decision": "<choice>", "confidence": <0..1>}.'
            ].join("\n");
    }
}


export function serializeDecisionContext(p: DecisionPoint, context: DecisionContext): Record<string, unknown> {
    const base: Record<string, unknown> = {
        runId: context.runId,
        ticket: context.ticket,
        attempt: context.attempt,
        revision: context.revision,
    };

    if (p === "tool_authorization") {
        return { ...base, skill: context.skill, tool: context.tool };
    }

    if (p === "response_acceptance") {
        return { ...base, skill: context.skill, toolResult: context.toolResult, draft: context.draft };
    }

    return base;
}