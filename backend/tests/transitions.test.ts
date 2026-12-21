import { describe, expect, it } from "vitest";
import { WorkflowState as S } from "../src/contracts/types.js";
import {
  ALLOWED_TRANSITIONS,
  InvalidTransitionError,
  assertTransition,
  canTransition,
  isTerminal,
} from "../src/workflow/transitions.js";

describe("machine à états", () => {
  it("couvre chaque état du workflow", () => {
    for (const state of Object.values(S)) expect(ALLOWED_TRANSITIONS.has(state)).toBe(true);
  });

  it("accepte les transitions prévues", () => {
    expect(() => assertTransition(S.RECEIVED, S.SKILL_DECIDED)).not.toThrow();
    expect(() => assertTransition(S.RESPONSE_DRAFTED, S.RESPONSE_DRAFTED)).not.toThrow();
    expect(() => assertTransition(S.PENDING_HUMAN, S.TOOL_EXECUTED)).not.toThrow();
  });

  it("refuse une transition interdite", () => {
    expect(() => assertTransition(S.RECEIVED, S.TOOL_EXECUTED)).toThrow(InvalidTransitionError);
    expect(() => assertTransition(S.RECEIVED, S.PENDING_HUMAN)).toThrow(/RECEIVED → PENDING_HUMAN/);
    expect(canTransition(S.TOOL_EXECUTED, S.DONE)).toBe(false);
    expect(canTransition(S.SKILL_DECIDED, S.TOOL_EXECUTED)).toBe(false);
  });

  it("n'autorise aucune sortie depuis un état terminal", () => {
    for (const terminal of [S.DONE, S.ESCALATED, S.FAILED]) {
      expect(isTerminal(terminal)).toBe(true);
      for (const to of Object.values(S)) expect(canTransition(terminal, to)).toBe(false);
    }
  });

  it("permet FAILED depuis tout état non terminal", () => {
    for (const state of Object.values(S)) {
      if (!isTerminal(state)) expect(canTransition(state, S.FAILED)).toBe(true);
    }
  });
});
