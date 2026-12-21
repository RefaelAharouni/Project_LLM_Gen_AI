/** Fake modules (decider, LLM, tools, skills) for tests. Fake data. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type {
  Decider,
  DecisionContext,
  DecisionMode,
  DecisionOutcome,
  DecisionPoint,
  DecisionTypes,
  LLMClient,
  LLMResult,
  SkillDefinition,
  SkillName,
  ToolDefinition,
  ToolRisk,
} from "../../src/contracts/types.js";
import { DEFAULT_THRESHOLDS, type WorkflowLimits } from "../../src/config.js";
import { Tracer } from "../../src/tracing/tracer.js";
import { WorkflowEngine } from "../../src/workflow/engine.js";

// ───────────── Decider ─────────────

export function ok<T>(parsed: T, confidence: number | null = 0.95): DecisionOutcome<T> {
  return { rawOutput: JSON.stringify(parsed), parsed, confidence, valid: true, decisionSource: "decider", latencyMs: 1 };
}

export function invalid(rawOutput = "désolé, je ne sais pas"): DecisionOutcome<never> {
  return { rawOutput, parsed: null, confidence: null, valid: false, decisionSource: "decider", latencyMs: 1 };
}

type Script = { [P in DecisionPoint]?: DecisionOutcome<DecisionTypes[P]> | DecisionOutcome<DecisionTypes[P]>[] };

const DEFAULTS: { [P in DecisionPoint]: DecisionOutcome<DecisionTypes[P]> } = {
  skill_selection: ok({ skill: "account_info" }),
  tool_authorization: ok({ decision: "allow", reason: "lecture autorisée" }),
  response_acceptance: ok({ decision: "accept" }),
};

/** Returns scripted outputs in order (the last one repeats); no script = normal case. */
export class ScriptedDecider implements Decider {
  readonly calls: { point: DecisionPoint; context: DecisionContext }[] = [];
  private readonly counters = new Map<DecisionPoint, number>();

  constructor(
    private readonly script: Script = {},
    readonly mode: DecisionMode = "decider",
  ) {}

  callsFor(point: DecisionPoint): number {
    return this.calls.filter((c) => c.point === point).length;
  }

  async decide<P extends DecisionPoint>(point: P, context: DecisionContext): Promise<DecisionOutcome<DecisionTypes[P]>> {
    this.calls.push({ point, context });
    const entry = (this.script[point] ?? DEFAULTS[point]) as DecisionOutcome<DecisionTypes[P]> | DecisionOutcome<DecisionTypes[P]>[];
    if (!Array.isArray(entry)) return entry;
    const i = this.counters.get(point) ?? 0;
    this.counters.set(point, i + 1);
    const outcome = entry[Math.min(i, entry.length - 1)];
    if (!outcome) throw new Error(`Script vide pour ${point}`);
    return outcome;
  }
}

// ───────────── LLM ─────────────

export class FakeLLM implements LLMClient {
  readonly prompts: string[] = [];

  async generate(prompt: string): Promise<LLMResult> {
    this.prompts.push(prompt);
    return { text: `Brouillon n°${this.prompts.length}`, latencyMs: 1, inputTokens: prompt.length, outputTokens: 12 };
  }
}

// ───────────── Tools and skills ─────────────

export type FakeTool = ToolDefinition & { calls: unknown[] };

export function makeTool(opts: { name: string; risk: ToolRisk; allowedSkills: SkillName[] }): FakeTool {
  const calls: unknown[] = [];
  return {
    name: opts.name,
    description: `Outil factice ${opts.name}`,
    inputSchema: z.object({ customerId: z.string().min(1) }),
    outputSchema: z.object({ ok: z.boolean() }),
    permission: { risk: opts.risk, allowedSkills: opts.allowedSkills },
    calls,
    async execute(input) {
      calls.push(input);
      return { ok: true };
    },
  };
}

export function makeTools(): Record<string, FakeTool> {
  return {
    get_account_summary: makeTool({ name: "get_account_summary", risk: "read", allowedSkills: ["account_info"] }),
    simulate_loan: makeTool({ name: "simulate_loan", risk: "read", allowedSkills: ["loan_request"] }),
    submit_loan_application: makeTool({
      name: "submit_loan_application",
      risk: "sensitive",
      allowedSkills: ["loan_request"],
    }),
    block_card: makeTool({ name: "block_card", risk: "sensitive", allowedSkills: ["card_management"] }),
  };
}

function makeSkill(name: SkillName, selectTool: (ticket: string) => string | undefined): SkillDefinition {
  return {
    name,
    description: `Skill factice ${name}`,
    selectTool,
    buildToolInput: () => ({ customerId: "CUST-001" }),
    buildPrompt: (ticket, toolResult, revision) => `[${name}] r${revision} ${ticket} :: ${JSON.stringify(toolResult)}`,
  };
}

export function makeSkills(): Record<SkillName, SkillDefinition> {
  return {
    account_info: makeSkill("account_info", () => "get_account_summary"),
    loan_request: makeSkill("loan_request", (ticket) =>
      /envoy|soumet|dépos/i.test(ticket) ? "submit_loan_application" : "simulate_loan",
    ),
    card_management: makeSkill("card_management", () => "block_card"),
  };
}

// ───────────── Test engine ─────────────

/** Builds a full engine with fake modules and a temporary traces folder. */
export function makeHarness(
  opts: { decider?: ScriptedDecider; tools?: Record<string, FakeTool>; limits?: Partial<WorkflowLimits> } = {},
) {
  const decider = opts.decider ?? new ScriptedDecider();
  const llm = new FakeLLM();
  const tools = opts.tools ?? makeTools();
  const skills = makeSkills();
  const tracesDir = mkdtempSync(join(tmpdir(), "tdl-traces-"));
  const tracer = new Tracer(tracesDir);
  const limits: WorkflowLimits = {
    maxSteps: 12,
    maxRetries: 1,
    maxRevisions: 1,
    timeoutMs: 1000,
    thresholds: { ...DEFAULT_THRESHOLDS },
    ...opts.limits,
  };
  const engine = new WorkflowEngine({
    getDecider: () => decider,
    llm,
    getTool: (name) => tools[name],
    getSkill: (name) => skills[name],
    tracer,
    limits,
  });
  return { engine, decider, llm, tools, skills, tracer, tracesDir };
}
