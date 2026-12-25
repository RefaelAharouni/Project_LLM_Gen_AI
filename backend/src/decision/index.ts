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
    const provider = (env["DECIDER_PROVIDER"] ?? "strands").toLowerCase();
    const requireConfidence = env["DECIDER_REQUIRE_CONFIDENCE"] !== "false";
    if (provider === "mock") { return new TypedDecider({ adapter: new MockDeciderAdapter(), mode: "decider", requireConfidence });}

    return new TypedDecider({
        adapter: new StrandsDeciderAdapter({
            baseUrl: env["STRANDS_DECIDER_URL"] ?? "http://localhost:8000",
            path: env["STRANDS_DECIDER_PATH"] ?? "/decide",
            model: env["STRANDS_DECIDER_MODEL"] ?? "strands-decider",
            apiKey: env["STRANDS_DECIDER_API_KEY"] || undefined,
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