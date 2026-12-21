import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ThresholdsSchema } from "./schemas.js";
import type { DecisionContextMap, DecisionPoint } from "./types.js";

export type ThresholdConfig = z.infer<typeof ThresholdsSchema>;
export const DEFAULT_THRESHOLDS: ThresholdConfig = {
    skill_selection: 0.65,
    tool_authorization: { read: 0.55, write: 0.75, sensitive: 0.9 },
    response_acceptance: 0.75,
};

const DEFAULT_THRESHOLDS_PATH = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../shared/thresholds.json"
);

export function loadThresholds(filePath: string = DEFAULT_THRESHOLDS_PATH): ThresholdConfig {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    return ThresholdsSchema.parse(parsed);
}

export function getThresholdForDecision<P extends DecisionPoint>(config: ThresholdConfig, point: P, context: DecisionContextMap[P]): number {
    if (point === "skill_selection") { return config.skill_selection; }
    if (point === "tool_authorization") { 
        const toolCtx = context as DecisionContextMap["tool_authorization"];
        return config.tool_authorization[toolCtx.toolRisk];
    }
    return config.response_acceptance;
}