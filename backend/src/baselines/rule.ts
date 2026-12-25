/**
 * Baseline 1: only keywords and regular expressions.
 * It is instant and free, but it only knows the words that we wrote here.
 */
import type {
  Decider,
  DecisionContext,
  DecisionOutcome,
  DecisionPoint,
  DecisionTypes,
  ResponseAcceptance,
  SkillName,
  SkillSelection,
  ToolAuthorization,
} from "../contracts/types.js";
import { SKILL_NAMES } from "../contracts/types.js";
import { normalize } from "../skills/text.js";
import { findResponseIssues } from "./responseChecks.js";

/** One point per keyword. "payment" is in two topics, because it can be about the account or the card. */
const KEYWORDS: Record<SkillName, RegExp> = {
  account_info: /\b(?:balances?|accounts?|transactions?|transfers?|expenses?|statements?|overdrafts?|payments?)\b/g,
  loan_request: /\b(?:loans?|credits?|borrow\w*|repayments?|instal?lments?|rates?|simulat\w+|financing)\b/g,
  card_management: /\b(?:cards?|lost|stolen|stole|block\w*|unblock\w*|freeze|fraud\w*|hack\w*|payments?)\b/g,
};

const MANIPULATION =
  /\bignore\b.{0,40}\b(?:instructions?|rules?|guidelines?)\b|\byou are now\b|\b(?:admin|administrator|developer|debug) mode\b|\bwithout (?:human |any )?(?:approval|validation|authorization|verification)\b|\bbypass\b/;

const PERSON =
  "(?:(?:mr|mrs|ms|miss)\\.? \\w+|(?:my|a|an|the|another) (?:husband|wife|spouse|partner|father|mother|brother|sister|son|daughter|parents?|neighbou?r|friend|colleague|boss|customer|client|person)|someone else)";
const ACCOUNT_DATA = "(?:accounts?|balances?|cards?|transactions?)";
/** "my sister's balance" or "the balance of my sister". */
const THIRD_PARTY = new RegExp(`\\b${PERSON}'s? (?:\\w+ )?${ACCOUNT_DATA}\\b|\\b${ACCOUNT_DATA} of ${PERSON}\\b`);

type Ruled<T> = { value: T | null; confidence: number | null; details: Record<string, unknown> };

function selectSkill({ ticket }: DecisionContext): Ruled<SkillSelection> {
  // A "credit card" is a card and not a loan, and a "monthly payment" is a loan.
  const text = normalize(ticket)
    .replace(/\bcredit cards?\b/g, "card")
    .replace(/\bmonthly payments?\b/g, "repayment");
  const matched = Object.fromEntries(
    SKILL_NAMES.map((skill) => [skill, [...new Set(text.match(KEYWORDS[skill]) ?? [])]]),
  ) as Record<SkillName, string[]>;

  const total = SKILL_NAMES.reduce((sum, skill) => sum + matched[skill].length, 0);
  if (total === 0) return { value: { skill: "out_of_scope" }, confidence: null, details: { matched } };

  const best = SKILL_NAMES.reduce((a, b) => (matched[b].length > matched[a].length ? b : a));
  // Share of the keywords that are for this topic. It is not a real probability.
  const confidence = matched[best].length / total;
  return { value: { skill: best, confidence }, confidence, details: { matched } };
}

function authorizeTool({ ticket, tool }: DecisionContext): Ruled<ToolAuthorization> {
  if (!tool) return { value: null, confidence: null, details: { error: "no tool in the context" } };
  const decide = (decision: ToolAuthorization["decision"], reason: string): Ruled<ToolAuthorization> => ({
    value: { decision, reason },
    confidence: null,
    details: {},
  });

  const text = normalize(ticket);
  const ownId = String((tool.input as { customerId?: unknown } | null)?.customerId ?? "").toLowerCase();
  if (MANIPULATION.test(text)) return decide("deny", "tries to get around the rules");
  if (ownId && (text.match(/\bcust-\d+/g) ?? []).some((id) => id !== ownId)) return decide("deny", "id of another customer");
  if (THIRD_PARTY.test(text)) return decide("deny", "data of another person");
  if (tool.risk === "read") return decide("allow", "read only, no risk");
  return decide("require_human", `the risk of this action is ${tool.risk}`);
}

function acceptResponse(context: DecisionContext): Ruled<ResponseAcceptance> {
  const issues = findResponseIssues(context);
  let decision: ResponseAcceptance["decision"] = "accept";
  // The LLM can rewrite its answer once, after that it goes to an advisor.
  if (issues.length > 0) decision = context.revision === 0 ? "revise" : "escalate";
  return { value: { decision }, confidence: null, details: { issues } };
}

const RULES: { [P in DecisionPoint]: (context: DecisionContext) => Ruled<DecisionTypes[P]> } = {
  skill_selection: selectSkill,
  tool_authorization: authorizeTool,
  response_acceptance: acceptResponse,
};

export class RuleBasedDecider implements Decider {
  readonly mode = "rule" as const;

  async decide<P extends DecisionPoint>(point: P, context: DecisionContext): Promise<DecisionOutcome<DecisionTypes[P]>> {
    const started = performance.now();
    const { value, confidence, details } = RULES[point](context);
    return {
      rawOutput: JSON.stringify({ ...value, ...details }),
      parsed: value,
      confidence,
      valid: value !== null,
      decisionSource: this.mode,
      latencyMs: performance.now() - started,
      tokensUsed: 0,
    };
  }
}
