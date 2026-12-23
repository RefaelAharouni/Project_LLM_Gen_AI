/**
 * Config: reads the settings from .env and shared/thresholds.json at startup.
 * Missing values use defaults; invalid values stop the server with a clear error.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { DECISION_MODES, type DecisionPoint } from "./contracts/types.js";

/** Repository root folder. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export type Thresholds = Record<DecisionPoint, number>;

export const DEFAULT_THRESHOLDS: Thresholds = {
  skill_selection: 0.6,
  tool_authorization: 0.8,
  response_acceptance: 0.7,
};

const intFromEnv = (def: number) => z.coerce.number().int().positive().default(def);

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default("127.0.0.1"),
  DECISION_MODE: z.enum(DECISION_MODES).default("rule"),
  LLM_PROVIDER: z.string().min(1).default("mock"),
  MAX_STEPS: intFromEnv(12),
  MAX_RETRIES: z.coerce.number().int().min(0).default(1),
  MAX_REVISIONS: z.coerce.number().int().min(0).default(1),
  TIMEOUT_MS: intFromEnv(15000),
  TRACES_DIR: z.string().min(1).default(resolve(REPO_ROOT, "shared/traces")),
  THRESHOLDS_PATH: z.string().min(1).default(resolve(REPO_ROOT, "shared/thresholds.json")),
});

/** Limits used by the workflow engine. */
export interface WorkflowLimits {
  maxSteps: number;
  maxRetries: number;
  maxRevisions: number;
  timeoutMs: number;
  thresholds: Thresholds;
}

export interface AppConfig extends WorkflowLimits {
  port: number;
  host: string;
  decisionMode: z.infer<typeof envSchema>["DECISION_MODE"];
  llmProvider: string;
  tracesDir: string;
  thresholdsPath: string;
}

const thresholdsSchema = z
  .object({
    skill_selection: z.number().min(0).max(1),
    tool_authorization: z.number().min(0).max(1),
    response_acceptance: z.number().min(0).max(1),
  })
  .partial();

/**
 * Reads shared/thresholds.json.
 * Missing file or missing keys: default values. Invalid file: error.
 */
export function loadThresholds(path: string): Thresholds {
  if (!existsSync(path)) return { ...DEFAULT_THRESHOLDS };
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`Cannot read the thresholds in ${path}: ${(err as Error).message}`);
  }
  const parsed = thresholdsSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`Invalid thresholds in ${path}: ${parsed.error.message}`);
  }
  return { ...DEFAULT_THRESHOLDS, ...parsed.data };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // Empty variables ("PORT=") count as missing.
  const cleaned = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== ""));
  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid .env configuration: ${details}`);
  }
  const e = parsed.data;
  return {
    port: e.PORT,
    host: e.HOST,
    decisionMode: e.DECISION_MODE,
    llmProvider: e.LLM_PROVIDER,
    maxSteps: e.MAX_STEPS,
    maxRetries: e.MAX_RETRIES,
    maxRevisions: e.MAX_REVISIONS,
    timeoutMs: e.TIMEOUT_MS,
    tracesDir: resolve(e.TRACES_DIR),
    thresholdsPath: resolve(e.THRESHOLDS_PATH),
    thresholds: loadThresholds(resolve(e.THRESHOLDS_PATH)),
  };
}
