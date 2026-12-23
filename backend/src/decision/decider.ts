import { performance } from "node:perf_hooks";
import type { 
    Decider, 
    DecisionContext, 
    DecisionMode, 
    DecisionOutcome, 
    DecisionPoint, 
    DecisionTypes 
} from "../contracts/types.js";

import type { DecisionModelAdapter } from "./adapters.js";
import { parseAndValidateDecision } from "./schemas.js";

export interface TypedDecisionConfig { adapter: DecisionModelAdapter; mode?: DecisionMode; requireConfidence?: boolean; }
export class TypedDecider implements Decider {
    readonly mode: DecisionMode;
    private readonly adapter: DecisionModelAdapter;
    private readonly requireConfidence: boolean;

    constructor(config: TypedDecisionConfig) {
        this.adapter = config.adapter;
        this.mode = config.mode ?? "decider";
        this.requireConfidence = config.requireConfidence ?? true;
    }

    async decide<P extends DecisionPoint>(p: P, context: DecisionContext, signal?: AbortSignal): Promise<DecisionOutcome<DecisionTypes[P]>> {
        const started = performance.now();
        try {
            const result = await this.adapter.call(p, context, signal);
            const validation = parseAndValidateDecision(p, result.rawOutput, { requireConfidence: this.requireConfidence });
            return {
                rawOutput: result.rawOutput,
                parsed: validation.parsed,
                confidence: validation.confidence,
                valid: validation.valid,
                decisionSource: this.mode,
                latencyMs: Math.round(performance.now() - started),
                ...(result.tokensUsed !== undefined && { tokensUsed: result.tokensUsed })
            };
        } catch (e) { 
            const message = e instanceof Error ? e.message : String(e);
            return {
                rawOutput: JSON.stringify({ error: message }),
                parsed: null,
                confidence: null,
                valid: false,
                decisionSource: this.mode,
                latencyMs: Math.round(performance.now() - started),
            };
        }
    }
}