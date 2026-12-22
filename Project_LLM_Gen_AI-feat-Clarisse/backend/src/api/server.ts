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
    label: "Couche de décision",
    folder: "decision",
    exportName: "getDecider",
    signature: "getDecider(mode: DecisionMode): Decider",
  },
  llm: {
    key: "llm",
    label: "Client LLM",
    folder: "llm",
    exportName: "createLLMClient",
    signature: "createLLMClient(provider: string): LLMClient",
  },
  tools: {
    key: "tools",
    label: "Outils",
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
      `⚠️  [module non branché] ${spec.label} : fichier backend/src/${spec.folder}/index.ts introuvable.\n` +
        `    Il doit exporter : ${spec.signature}\n` +
        `    En attendant, les runs qui en ont besoin se terminent en FAILED.`,
    );
    return null;
  }
  if (typeof mod[spec.exportName] !== "function") {
    console.warn(
      `⚠️  [module non branché] ${spec.label} : backend/src/${spec.folder}/index.ts n'exporte pas « ${spec.exportName} ».\n` +
        `    Signature attendue : ${spec.signature}`,
    );
    return null;
  }
  console.log(`✅ [module branché] ${spec.label}`);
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

  const tracer = new Tracer(config.tracesDir);
  const engine = new WorkflowEngine({
    // rule and llm are our baselines, only the decider mode needs the decision module.
    getDecider: (mode: DecisionMode): Decider => {
      if (mode !== "decider") return createBaselineDecider(mode, llm);
      return decision ? decision.getDecider(mode) : notPlugged(MODULES.decision.label)();
    },
    llm,
    getTool: tools ? (name) => tools.getTool(name) : notPlugged(MODULES.tools.label),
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

  await app.listen({ port: config.port, host: config.host });
  console.log(
    `🏦 Conseiller bancaire prêt sur http://localhost:${config.port} ` +
      `(mode=${config.decisionMode}, MAX_STEPS=${config.maxSteps}, TIMEOUT_MS=${config.timeoutMs})`,
  );
  console.log(`   Traces : ${config.tracesDir}`);
}

main().catch((err: unknown) => {
  console.error("❌ Démarrage impossible :", err instanceof Error ? err.message : err);
  process.exit(1);
});
