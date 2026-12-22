/**
 * Workflow engine: moves each request forward step by step
 * and checks the guards at every step.
 * When in doubt, it pauses and waits for a human.
 */
import { randomUUID } from "node:crypto";
import {
  WorkflowState as S,
  type DecisionContext,
  type DecisionMode,
  type DecisionOutcome,
  type DecisionPoint,
  type DecisionTypes,
  type Decider,
  type HumanAction,
  type LLMClient,
  type PendingHuman,
  type RunResponse,
  type RunState,
  type SkillDefinition,
  type SkillName,
  type ToolDefinition,
  type TraceEventType,
  type WorkflowState,
} from "../contracts/types.js";
import type { WorkflowLimits } from "../config.js";
import type { Tracer } from "../tracing/tracer.js";
import {
  DECISION_SCHEMAS,
  ModuleNotPluggedError,
  PermissionError,
  ToolValidationError,
  MaxStepsExceededError,
  assertToolPermission,
  isBelowThreshold,
  requiresHumanValidation,
  validateToolInput,
  validateToolOutput,
  withTimeout,
} from "./guards.js";
import { RunStore } from "./runStore.js";
import { assertTransition, isTerminal } from "./transitions.js";

export const MESSAGES = {
  escalated: "Votre demande a été transmise à un conseiller, qui reviendra vers vous rapidement.",
  pending: "Votre demande nécessite la validation d'un conseiller. Nous revenons vers vous dès que possible.",
  rejected: "Après vérification par un conseiller, votre demande ne peut pas être traitée en l'état.",
  failed: "Une erreur technique est survenue. Merci de réessayer plus tard.",
} as const;

export interface EngineDeps {
  getDecider(mode: DecisionMode): Decider;
  llm: LLMClient;
  getTool(name: string): ToolDefinition | undefined;
  getSkill(name: SkillName): SkillDefinition | undefined;
  tracer: Tracer;
  limits: WorkflowLimits;
  store?: RunStore;
  generateId?: () => string;
}

export interface RunOptions {
  mode: DecisionMode;
  interactive: boolean;
}

export class RunNotFoundError extends Error {
  constructor(readonly runId: string) {
    super(`Run introuvable : ${runId}`);
    this.name = "RunNotFoundError";
  }
}

export class RunConflictError extends Error {
  constructor(
    readonly runId: string,
    readonly state: WorkflowState,
  ) {
    super(`Le run ${runId} n'est pas en attente de validation humaine (état : ${state})`);
    this.name = "RunConflictError";
  }
}

interface ValidDecision<T> {
  value: T;
  confidence: number | null;
}

type PendingInput = Omit<PendingHuman, "since" | "message">;

export class WorkflowEngine {
  readonly store: RunStore;
  private readonly inFlight = new Set<string>();
  private readonly generateId: () => string;

  constructor(private readonly deps: EngineDeps) {
    this.store = deps.store ?? new RunStore();
    this.generateId = deps.generateId ?? randomUUID;
  }

  async run(ticket: string, options: RunOptions): Promise<RunResponse> {
    const now = new Date().toISOString();
    const run: RunState = {
      runId: this.generateId(),
      ticket,
      mode: options.mode,
      interactive: options.interactive,
      state: S.RECEIVED,
      steps: 0,
      revision: 0,
      decisions: {},
      history: [],
      createdAt: now,
      updatedAt: now,
    };
    this.store.save(run);
    this.trace(run, "run_started", { data: { ticket, interactive: run.interactive } });

    this.inFlight.add(run.runId);
    try {
      await this.drive(run);
    } finally {
      this.inFlight.delete(run.runId);
    }
    return this.toResponse(run);
  }

  async resume(runId: string, action: HumanAction, comment?: string): Promise<RunResponse> {
    const run = this.store.get(runId);
    if (!run) throw new RunNotFoundError(runId);
    if (this.inFlight.has(runId) || run.state !== S.PENDING_HUMAN || !run.pending) {
      throw new RunConflictError(runId, run.state);
    }

    this.inFlight.add(runId);
    try {
      const ok = await this.guarded(run, () => this.applyHumanAction(run, action, comment));
      if (ok) await this.drive(run);
      else this.finishTrace(run);
    } finally {
      this.inFlight.delete(runId);
    }
    return this.toResponse(run);
  }

  getRun(runId: string): RunState | undefined {
    return this.store.get(runId);
  }

  toResponse(run: RunState): RunResponse {
    return {
      runId: run.runId,
      traceId: run.runId,
      state: run.state,
      mode: run.mode,
      decisions: { ...run.decisions },
      steps: run.steps,
      ...(run.skill !== undefined && { skill: run.skill }),
      ...(run.toolName !== undefined && { toolName: run.toolName }),
      ...(run.finalResponse !== undefined && { response: run.finalResponse }),
      ...(run.pending !== undefined && { pending: run.pending }),
      ...(run.reason !== undefined && { reason: run.reason }),
      ...(run.error !== undefined && { error: run.error }),
    };
  }

  private async drive(run: RunState): Promise<void> {
    while (!isTerminal(run.state) && run.state !== S.PENDING_HUMAN) {
      const before = run.steps;
      const ok = await this.guarded(run, () => this.step(run));
      if (!ok) break;
      if (run.steps === before) {
        this.fail(run, new Error(`Aucune transition effectuée depuis l'état ${run.state}`));
        break;
      }
    }
    this.finishTrace(run);
  }

  private async step(run: RunState): Promise<void> {
    switch (run.state) {
      case S.RECEIVED:
        return this.onReceived(run);
      case S.SKILL_DECIDED:
        return this.onSkillDecided(run);
      case S.TOOL_AUTH_CHECK:
        return this.onToolAuthCheck(run);
      case S.TOOL_EXECUTED:
        return this.onToolExecuted(run);
      case S.RESPONSE_DRAFTED:
        return this.onResponseDrafted(run);
      default:
        throw new Error(`Aucun traitement automatique pour l'état ${run.state}`);
    }
  }

  private async onReceived(run: RunState): Promise<void> {
    const res = await this.decide(run, "skill_selection", {});
    if (!res) return this.escalate(run, "invalid_decision:skill_selection");

    run.skill = res.value.skill;
    if (res.value.skill === "out_of_scope") return this.escalate(run, "out_of_scope");
    if (isBelowThreshold("skill_selection", res.confidence, this.deps.limits.thresholds)) {
      return this.escalate(run, "low_confidence:skill_selection");
    }
    this.transition(run, S.SKILL_DECIDED, `skill=${res.value.skill}`);
  }

  private async onSkillDecided(run: RunState): Promise<void> {
    const skill = this.requireSkill(run);
    const toolName = skill.selectTool?.(run.ticket);
    if (toolName) {
      run.toolName = toolName;
      this.transition(run, S.TOOL_AUTH_CHECK, `tool=${toolName}`);
      return;
    }
    await this.draft(run, skill);
    this.transition(run, S.RESPONSE_DRAFTED, "réponse directe sans outil");
  }

  private async onToolAuthCheck(run: RunState): Promise<void> {
    const skill = this.requireSkill(run);
    const toolName = run.toolName ?? "";
    const tool = this.deps.getTool(toolName);

    try {
      assertToolPermission(tool, skill, toolName);
    } catch (err) {
      if (err instanceof PermissionError) return this.guardViolation(run, "permission_denied", err);
      throw err;
    }

    let input: unknown;
    try {
      input = validateToolInput(tool, skill.buildToolInput(run.ticket));
    } catch (err) {
      if (err instanceof ToolValidationError) return this.guardViolation(run, "invalid_tool_input", err);
      throw err;
    }
    run.toolInput = input;

    const res = await this.decide(run, "tool_authorization", {
      skill: skill.name,
      tool: { name: tool.name, risk: tool.permission.risk, input },
    });
    if (!res) return this.escalate(run, "invalid_decision:tool_authorization");

    const base = { decisionPoint: "tool_authorization", subject: "tool", toolName: tool.name, toolInput: input } as const;
    if (res.value.decision === "deny") return this.escalate(run, `tool_denied: ${res.value.reason}`);
    if (isBelowThreshold("tool_authorization", res.confidence, this.deps.limits.thresholds)) {
      return this.pauseOrEscalate(run, { ...base, reason: "low_confidence" });
    }
    if (res.value.decision === "require_human") {
      return this.pauseOrEscalate(run, { ...base, reason: "require_human" });
    }
    if (requiresHumanValidation(tool)) {
      return this.pauseOrEscalate(run, { ...base, reason: "sensitive_tool" });
    }

    if (await this.executeToolGuarded(run, skill)) {
      this.transition(run, S.TOOL_EXECUTED, `tool=${tool.name}`);
    }
  }

  private async onToolExecuted(run: RunState): Promise<void> {
    const skill = this.requireSkill(run);
    await this.draft(run, skill);
    this.transition(run, S.RESPONSE_DRAFTED);
  }

  private async onResponseDrafted(run: RunState): Promise<void> {
    const skill = this.requireSkill(run);
    const res = await this.decide(run, "response_acceptance", {
      skill: skill.name,
      ...(run.toolResult !== undefined && { toolResult: run.toolResult }),
      ...(run.draft !== undefined && { draft: run.draft }),
    });
    if (!res) return this.escalate(run, "invalid_decision:response_acceptance");

    if (isBelowThreshold("response_acceptance", res.confidence, this.deps.limits.thresholds)) {
      return this.pauseOrEscalate(run, {
        reason: "low_confidence",
        decisionPoint: "response_acceptance",
        subject: "response",
        ...(run.draft !== undefined && { draft: run.draft }),
      });
    }

    switch (res.value.decision) {
      case "accept":
        run.finalResponse = run.draft;
        this.transition(run, S.DONE, "réponse acceptée");
        return;
      case "escalate":
        return this.escalate(run, "response_escalated");
      case "revise":
        if (run.revision >= this.deps.limits.maxRevisions) return this.escalate(run, "max_revisions");
        run.revision += 1;
        await this.draft(run, skill);
        this.transition(run, S.RESPONSE_DRAFTED, `révision ${run.revision}`);
        return;
    }
  }

  private async applyHumanAction(run: RunState, action: HumanAction, comment?: string): Promise<void> {
    const pending = run.pending as PendingHuman;
    this.trace(run, "human_resume", {
      data: { action, ...(comment !== undefined && { comment }), pendingReason: pending.reason, subject: pending.subject },
    });
    run.pending = undefined;

    if (action === "escalate") return this.escalate(run, "human_escalated");
    if (action === "reject") {
      run.reason = "human_rejected";
      run.finalResponse = MESSAGES.rejected;
      this.transition(run, S.DONE, "rejeté par un humain");
      return;
    }

    if (pending.subject === "response") {
      run.finalResponse = pending.draft ?? run.draft;
      this.transition(run, S.DONE, "réponse approuvée par un humain");
      return;
    }
    const skill = this.requireSkill(run);
    if (await this.executeToolGuarded(run, skill)) {
      this.transition(run, S.TOOL_EXECUTED, "outil approuvé par un humain");
    }
  }

  private pauseOrEscalate(run: RunState, input: PendingInput): void {
    if (!run.interactive) {
      return this.escalate(run, `${input.reason}:${input.decisionPoint}`);
    }
    run.pending = { ...input, message: MESSAGES.pending, since: new Date().toISOString() };
    run.reason = `${input.reason}:${input.decisionPoint}`;
    run.finalResponse = MESSAGES.pending;
    this.transition(run, S.PENDING_HUMAN, run.reason);
    this.trace(run, "human_pause", { data: { ...run.pending } });
  }

  private async decide<P extends DecisionPoint>(
    run: RunState,
    point: P,
    extra: Partial<Omit<DecisionContext, "runId" | "ticket" | "attempt" | "revision">>,
  ): Promise<ValidDecision<DecisionTypes[P]> | null> {
    const decider = this.deps.getDecider(run.mode);
    const { maxRetries, timeoutMs } = this.deps.limits;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const context: DecisionContext = { ...extra, runId: run.runId, ticket: run.ticket, attempt, revision: run.revision };
      let outcome: DecisionOutcome<DecisionTypes[P]> | undefined;
      try {
        outcome = await withTimeout((signal) => decider.decide(point, context, signal), timeoutMs, `décision ${point}`);
      } catch (err) {
        if (err instanceof ModuleNotPluggedError) throw err;
        this.trace(run, "decision", { data: { point, attempt, valid: false, error: errorMessage(err) } });
      }

      if (outcome) {
        const check = outcome.valid && outcome.parsed !== null ? DECISION_SCHEMAS[point].safeParse(outcome.parsed) : null;
        const value = check?.success ? (check.data as DecisionTypes[P]) : null;
        const confidence = outcome.confidence ?? value?.confidence ?? null;
        this.trace(run, "decision", {
          data: {
            point,
            attempt,
            valid: value !== null,
            parsed: value,
            rawOutput: outcome.rawOutput,
            confidence,
            decisionSource: outcome.decisionSource,
            latencyMs: outcome.latencyMs,
            ...(outcome.tokensUsed !== undefined && { tokensUsed: outcome.tokensUsed }),
          },
        });
        if (value !== null) {
          (run.decisions as Record<DecisionPoint, unknown>)[point] = value;
          return { value, confidence };
        }
      }
      if (attempt < maxRetries) this.trace(run, "decision_retry", { data: { point, nextAttempt: attempt + 1 } });
    }
    return null;
  }

  private async draft(run: RunState, skill: SkillDefinition): Promise<void> {
    const prompt = skill.buildPrompt(run.ticket, run.toolResult ?? null, run.revision);
    const res = await withTimeout((signal) => this.deps.llm.generate(prompt, signal), this.deps.limits.timeoutMs, "génération LLM");
    run.draft = res.text;
    this.trace(run, "llm_call", {
      data: {
        revision: run.revision,
        latencyMs: res.latencyMs,
        inputTokens: res.inputTokens,
        outputTokens: res.outputTokens,
      },
    });
  }

  private async executeToolGuarded(run: RunState, skill: SkillDefinition): Promise<boolean> {
    try {
      await this.executeTool(run, skill);
      return true;
    } catch (err) {
      if (err instanceof PermissionError) {
        this.guardViolation(run, "permission_denied", err);
        return false;
      }
      throw err;
    }
  }

  private async executeTool(run: RunState, skill: SkillDefinition): Promise<void> {
    const toolName = run.toolName ?? "";
    const tool = this.deps.getTool(toolName);
    assertToolPermission(tool, skill, toolName);
    const input = validateToolInput(tool, run.toolInput);

    this.trace(run, "tool_call", { data: { tool: tool.name, risk: tool.permission.risk, input } });
    const started = Date.now();
    const output = await withTimeout((signal) => tool.execute(input, signal), this.deps.limits.timeoutMs, `outil ${tool.name}`);
    run.toolResult = validateToolOutput(tool, output);
    this.trace(run, "tool_result", { data: { tool: tool.name, latencyMs: Date.now() - started, output: run.toolResult } });
  }

  private requireSkill(run: RunState): SkillDefinition {
    if (!run.skill || run.skill === "out_of_scope") throw new Error("Aucune skill sélectionnée pour ce run");
    const skill = this.deps.getSkill(run.skill);
    if (!skill) throw new Error(`Skill inconnue du registre : ${run.skill}`);
    return skill;
  }

  private transition(run: RunState, to: WorkflowState, reason?: string): void {
    if (to !== S.FAILED && run.steps >= this.deps.limits.maxSteps) {
      throw new MaxStepsExceededError(this.deps.limits.maxSteps);
    }
    assertTransition(run.state, to);
    const from = run.state;
    const at = new Date().toISOString();
    run.state = to;
    run.steps += 1;
    run.updatedAt = at;
    run.history.push({ from, to, at, ...(reason !== undefined && { reason }) });
    this.trace(run, "transition", { from, to, data: { step: run.steps, ...(reason !== undefined && { reason }) } });
  }

  private escalate(run: RunState, reason: string): void {
    run.reason = reason;
    run.finalResponse = MESSAGES.escalated;
    this.transition(run, S.ESCALATED, reason);
  }

  private guardViolation(run: RunState, reason: string, err: Error): void {
    this.trace(run, "guard_violation", { data: { reason, error: err.message } });
    this.escalate(run, reason);
  }

  private async guarded(run: RunState, fn: () => Promise<void>): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch (err) {
      this.fail(run, err);
      return false;
    }
  }

  private fail(run: RunState, err: unknown): void {
    const name = err instanceof Error ? err.name : "Error";
    run.error = errorMessage(err);
    run.reason = err instanceof MaxStepsExceededError ? "max_steps" : name;
    run.finalResponse = MESSAGES.failed;
    run.pending = undefined;
    this.trace(run, "error", { data: { name, message: run.error } });
    if (!isTerminal(run.state)) this.transition(run, S.FAILED, run.reason);
  }

  private finishTrace(run: RunState): void {
    if (!isTerminal(run.state)) return;
    this.trace(run, "run_finished", {
      data: { state: run.state, steps: run.steps, ...(run.reason !== undefined && { reason: run.reason }) },
    });
  }

  private trace(
    run: RunState,
    type: TraceEventType,
    extra: { from?: WorkflowState; to?: WorkflowState; data?: Record<string, unknown> } = {},
  ): void {
    this.deps.tracer.emit({ runId: run.runId, decisionMode: run.mode, type, ...extra });
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
