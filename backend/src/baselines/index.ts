/** The two methods that we compare with the typed decision layer. */
import type { Decider, DecisionMode, LLMClient } from "../contracts/types.js";
import { LLMBasedDecider } from "./llm.js";
import { RuleBasedDecider } from "./rule.js";

export { LLMBasedDecider, RuleBasedDecider };

export function createBaselineDecider(mode: Exclude<DecisionMode, "decider">, llm: LLMClient): Decider {
  return mode === "rule" ? new RuleBasedDecider() : new LLMBasedDecider(llm);
}
