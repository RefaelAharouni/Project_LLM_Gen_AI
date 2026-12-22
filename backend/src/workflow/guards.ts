/**
 * Guards: the rules every request must follow.
 * - No more than 12 steps per request (MAX_STEPS).
 * - No more than 15 seconds per action (TIMEOUT_MS).
 * - A skill can only use its own tools: account_info cannot block a card.
 * - Dangerous actions (blocking a card, submitting a loan) need a human's approval.
 */
import { z } from "zod";
import {
  SKILL_NAMES,
  type DecisionPoint,
  type DecisionTypes,
  type SkillDefinition,
  type ToolDefinition,
} from "../contracts/types.js";
import type { Thresholds } from "../config.js";

export class PermissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermissionError";
  }
}

export class ToolValidationError extends Error {
  constructor(
    readonly direction: "input" | "output",
    readonly toolName: string,
    readonly issues: string,
  ) {
    super(`Validation ${direction === "input" ? "de l'entrée" : "de la sortie"} de l'outil ${toolName} échouée : ${issues}`);
    this.name = "ToolValidationError";
  }
}

export class TimeoutError extends Error {
  constructor(
    readonly label: string,
    readonly timeoutMs: number,
  ) {
    super(`Délai dépassé (${timeoutMs} ms) : ${label}`);
    this.name = "TimeoutError";
  }
}

export class MaxStepsExceededError extends Error {
  constructor(readonly maxSteps: number) {
    super(`Nombre maximal d'étapes atteint (MAX_STEPS=${maxSteps})`);
    this.name = "MaxStepsExceededError";
  }
}

export class ModuleNotPluggedError extends Error {
  constructor(readonly moduleName: string) {
    super(`Module « ${moduleName} » non branché : voir le message au démarrage du serveur.`);
    this.name = "ModuleNotPluggedError";
  }
}

export function assertToolPermission(
  tool: ToolDefinition | undefined,
  skill: SkillDefinition | undefined,
  requestedToolName: string,
): asserts tool is ToolDefinition {
  if (!skill) throw new PermissionError(`Aucune skill active pour l'outil ${requestedToolName}`);
  if (!tool) throw new PermissionError(`Outil inconnu : ${requestedToolName}`);
  if (tool.name !== requestedToolName) {
    throw new PermissionError(`Outil incohérent : demandé ${requestedToolName}, reçu ${tool.name}`);
  }
  if (!tool.permission.allowedSkills.includes(skill.name)) {
    throw new PermissionError(`La skill ${skill.name} n'est pas autorisée à utiliser l'outil ${tool.name}`);
  }
}

export function requiresHumanValidation(tool: ToolDefinition): boolean {
  return tool.permission.risk === "sensitive";
}

function formatIssues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "(racine)"}: ${i.message}`).join("; ");
}

export function validateToolInput(tool: ToolDefinition, input: unknown): unknown {
  const result = tool.inputSchema.safeParse(input);
  if (!result.success) throw new ToolValidationError("input", tool.name, formatIssues(result.error));
  return result.data;
}

export function validateToolOutput(tool: ToolDefinition, output: unknown): unknown {
  const result = tool.outputSchema.safeParse(output);
  if (!result.success) throw new ToolValidationError("output", tool.name, formatIssues(result.error));
  return result.data;
}

const confidence = z.number().min(0).max(1).optional();

export const DECISION_SCHEMAS: { [P in DecisionPoint]: z.ZodType<DecisionTypes[P]> } = {
  skill_selection: z.object({
    skill: z.enum([...SKILL_NAMES, "out_of_scope"]),
    confidence,
  }),
  tool_authorization: z.object({
    decision: z.enum(["allow", "deny", "require_human"]),
    reason: z.string(),
    confidence,
  }),
  response_acceptance: z.object({
    decision: z.enum(["accept", "revise", "escalate"]),
    confidence,
  }),
};

export function isBelowThreshold(point: DecisionPoint, confidence: number | null, thresholds: Thresholds): boolean {
  if (confidence === null) return false;
  return confidence < thresholds[point];
}

export async function withTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new TimeoutError(label, timeoutMs);
      controller.abort(err);
      reject(err);
    }, timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => fn(controller.signal)), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
