import type { Decider, DecisionMode } from "../contracts/types.js";
import { ModuleNotPluggedError } from "../workflow/guards.js";
import { MockDeciderAdapter, StrandsDeciderAdapter } from "./adapters.js";
import { TypedDecider } from "./decider.js";

export * from "./prompts.js";
export * from "./schemas.js";
export * from "./adapters.js";
export * from "./decider.js";

const registry = new Map<DecisionMode, Decider>();

export function registerDecider(mode: DecisionMode, decider: Decider): void {
    registry.set(mode, decider);
}

export function resetDeciderRegistry(): void { registry.clear(); }

export function createDeciderFromEnv(env: NodeJS.ProcessEnv = process.env): TypedDecider {
    const provider = (env["DECIDER_PROVIDER"]?.trim() || "strands").toLowerCase();
    const requireConfidence = env["DECIDER_REQUIRE_CONFIDENCE"]?.trim().toLowerCase() !== "false";
    if (provider === "mock") { return new TypedDecider({ adapter: new MockDeciderAdapter(), mode: "decider", requireConfidence }); }
    if (provider !== "strands") { throw new Error(`Unknown DECIDER_PROVIDER: "${provider}" (possible values: mock, strands)`); }

    return new TypedDecider({
        adapter: new StrandsDeciderAdapter({
            baseUrl: env["STRANDS_DECIDER_URL"]?.trim() || "http://localhost:8000",
            path: env["STRANDS_DECIDER_PATH"]?.trim() || "/v1/systemone",
            model: env["STRANDS_DECIDER_MODEL"]?.trim() || "strands-decider-E2B-gemma4-v2-2611",
            apiKey: env["STRANDS_DECIDER_API_KEY"]?.trim() || undefined,
        }),
        mode: "decider",
        requireConfidence
    });
}


export function getDecider(mode: DecisionMode): Decider {
    const existing = registry.get(mode);
    if (existing) return existing;
    if (mode === "decider") { 
        const decider = createDeciderFromEnv();
        registry.set("decider", decider);
        return decider;
    }

    throw new ModuleNotPluggedError(`Baseline "${mode}" is not registered (call registerDecider("${mode}", createBaselineDecider("${mode}", llm)) first)`);
}