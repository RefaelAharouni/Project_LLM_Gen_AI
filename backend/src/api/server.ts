/**
 * Starts the server: reads the config, loads the teammates' modules
 * from backend/src/<folder>/index.ts, and starts the API on localhost.
 * If a module is missing, the server still starts and prints a warning;
 * runs that need that module end in FAILED.
 */
import { resolve } from "node:path";
import dotenv from "dotenv";
import type {
  Decider,
  DecisionMode,
  DecisionModule,
  LLMClient,
  LLMModule,
  SkillsModule,
  ToolsModule,
} from "../contracts/types.js";
import { createBaselineDecider } from "../baselines/index.js";
import { REPO_ROOT, loadConfig } from "../config.js";
import { Tracer } from "../tracing/tracer.js";
import { WorkflowEngine } from "../workflow/engine.js";
import { ModuleNotPluggedError } from "../workflow/guards.js";
import { buildApp } from "./app.js";

dotenv.config({ path: resolve(REPO_ROOT, ".env") });

interface ModuleSpec {
  key: string;
  label: string;
  folder: string;
  exportName: string;
  signature: string;
}

const MODULES = {
  decision: {
    key: "decision",
    label: "Decision layer",
    folder: "decision",
    exportName: "getDecider",
    signature: "getDecider(mode: DecisionMode): Decider",
  },
  llm: {
    key: "llm",
    label: "LLM client",
    folder: "llm",
    exportName: "createLLMClient",
    signature: "createLLMClient(provider: string): LLMClient",
  },
  tools: {
    key: "tools",
    label: "Tools",
    folder: "tools",
    exportName: "getTool",
    signature: "getTool(name: string): ToolDefinition | undefined",
  },
  skills: {
    key: "skills",
    label: "Skills",
    folder: "skills",
    exportName: "getSkill",
    signature: "getSkill(name: SkillName): SkillDefinition | undefined",
  },
} satisfies Record<string, ModuleSpec>;

function isModuleNotFound(err: unknown, folder: string): boolean {
  const e = err as { code?: string; message?: string };
  return (
    (e.code === "ERR_MODULE_NOT_FOUND" || e.code === "MODULE_NOT_FOUND") &&
    typeof e.message === "string" &&
    e.message.includes(folder)
  );
}

/** Loads backend/src/<folder>/index.ts, or prints a warning and returns null if missing. */
async function loadModule<T>(spec: ModuleSpec): Promise<T | null> {
  const path = `../${spec.folder}/index.js`;
  let mod: Record<string, unknown>;
  try {
    mod = (await import(path)) as Record<string, unknown>;
  } catch (err) {
    if (!isModuleNotFound(err, spec.folder)) throw err; // real error inside the module: do not hide it
    console.warn(
      `⚠️  [module not plugged in] ${spec.label}: the file backend/src/${spec.folder}/index.ts is missing.\n` +
        `    It must export: ${spec.signature}\n` +
        `    Until then, the runs that need it end in FAILED.`,
    );
    return null;
  }
  if (typeof mod[spec.exportName] !== "function") {
    console.warn(
      `⚠️  [module not plugged in] ${spec.label}: backend/src/${spec.folder}/index.ts does not export "${spec.exportName}".\n` +
        `    Expected signature: ${spec.signature}`,
    );
    return null;
  }
  console.log(`✅ [module plugged in] ${spec.label}`);
  return mod as T;
}

async function main(): Promise<void> {
  const config = loadConfig();

  const decision = await loadModule<DecisionModule>(MODULES.decision);
  const llmModule = await loadModule<LLMModule>(MODULES.llm);
  const tools = await loadModule<ToolsModule>(MODULES.tools);
  const skills = await loadModule<SkillsModule>(MODULES.skills);

  const notPlugged = (name: string) => () => {
    throw new ModuleNotPluggedError(name);
  };

  const llm: LLMClient = llmModule
    ? llmModule.createLLMClient(config.llmProvider)
    : { generate: notPlugged(MODULES.llm.label) };

  if (decision?.registerDecider) {
    decision.registerDecider("rule", createBaselineDecider("rule", llm));
    decision.registerDecider("llm", createBaselineDecider("llm", llm));
  }

  const tracer = new Tracer(config.tracesDir);
  const engine = new WorkflowEngine({
    // rule and llm are our baselines, only the decider mode needs the decision module.
    getDecider: (mode: DecisionMode): Decider => {
      if (mode !== "decider") return decision?.registerDecider ? decision.getDecider(mode) : createBaselineDecider(mode, llm);
      return decision ? decision.getDecider(mode) : notPlugged(MODULES.decision.label)();
    },
    llm,
    getTool: tools ? (name) => tools.getTool(name): notPlugged(MODULES.tools.label),
    getSkill: skills ? (name) => skills.getSkill(name) : notPlugged(MODULES.skills.label),
    tracer,
    limits: config,
  });

  const app = buildApp({
    engine,
    tracer,
    defaultMode: config.decisionMode,
    logger: true,
    modules: {
      decision: decision !== null,
      llm: llmModule !== null,
      tools: tools !== null,
      skills: skills !== null,
    },
  });

  const deciderProvider = (process.env.DECIDER_PROVIDER?.trim() || "strands").toLowerCase();
  if (decision && config.decisionMode === "decider") { decision.getDecider("decider"); }
  if (decision && deciderProvider === "mock") { 
    console.warn("⚠️  [decision] DECIDER_PROVIDER=mock is active: do NOT use mock mode for evaluation benchmarks.");
  }

  await app.listen({ port: config.port, host: config.host });

  console.log(
    `🏦 Bank advisor ready on http://localhost:${config.port} ` +
      `(mode=${config.decisionMode}, deciderProvider=${deciderProvider}, llmProvider=${config.llmProvider}, ` +
      `MAX_STEPS=${config.maxSteps}, TIMEOUT_MS=${config.timeoutMs})`,
  );
  console.log(`   Thresholds: ${JSON.stringify(config.thresholds)}`);
  console.log(`   Traces: ${config.tracesDir}`);

}

main().catch((err: unknown) => {
  console.error("❌ Cannot start:", err instanceof Error ? err.message : err);
  process.exit(1);
});
