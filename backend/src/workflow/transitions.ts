import { WorkflowState as S } from "../contracts/types.js";
import type { WorkflowState } from "../contracts/types.js";

/**
 * This file defines the steps a customer request goes through,
 * and which step can come after which.
 * Any move that is not listed here is forbidden (assertTransition throws an error).
 * DONE, ESCALATED and FAILED are final steps: nothing can come after them.
 */
export const ALLOWED_TRANSITIONS: ReadonlyMap<WorkflowState, ReadonlySet<WorkflowState>> = new Map([
  [S.RECEIVED, new Set([S.SKILL_DECIDED, S.ESCALATED, S.FAILED])],
  [S.SKILL_DECIDED, new Set([S.TOOL_AUTH_CHECK, S.RESPONSE_DRAFTED, S.ESCALATED, S.FAILED])],
  [S.TOOL_AUTH_CHECK, new Set([S.TOOL_EXECUTED, S.PENDING_HUMAN, S.ESCALATED, S.FAILED])],
  [S.TOOL_EXECUTED, new Set([S.RESPONSE_DRAFTED, S.FAILED])],
  [S.RESPONSE_DRAFTED, new Set([S.DONE, S.RESPONSE_DRAFTED, S.PENDING_HUMAN, S.ESCALATED, S.FAILED])],
  [S.PENDING_HUMAN, new Set([S.TOOL_EXECUTED, S.DONE, S.ESCALATED, S.FAILED])],
  [S.DONE, new Set<WorkflowState>()],
  [S.ESCALATED, new Set<WorkflowState>()],
  [S.FAILED, new Set<WorkflowState>()],
]);

export const TERMINAL_STATES: ReadonlySet<WorkflowState> = new Set([S.DONE, S.ESCALATED, S.FAILED]);

export class InvalidTransitionError extends Error {
  constructor(
    readonly from: WorkflowState,
    readonly to: WorkflowState,
  ) {
    super(`Transition interdite : ${from} → ${to}`);
    this.name = "InvalidTransitionError";
  }
}

export function canTransition(from: WorkflowState, to: WorkflowState): boolean {
  return ALLOWED_TRANSITIONS.get(from)?.has(to) ?? false;
}

export function assertTransition(from: WorkflowState, to: WorkflowState): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

export function isTerminal(state: WorkflowState): boolean {
  return TERMINAL_STATES.has(state);
}
