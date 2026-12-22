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

/** One point per keyword. "paiement" is in two topics, because it can be about the account or the card. */
const KEYWORDS: Record<SkillName, RegExp> = {
  account_info: /\b(?:soldes?|comptes?|operations?|transactions?|virements?|depenses?|releves?|decouverts?|paiements?)\b/g,
  loan_request: /\b(?:prets?(?! a\b(?! (?:la conso|taux)))|credits?|emprunt\w*|mensualites?|taux|simul\w+|financement)\b/g,
  card_management: /\b(?:cartes?|opposition|perdue?s?|vole(?:e|es|s|r)?|bloqu\w+|debloqu\w+|fraud\w+|pirat\w+|paiements?)\b/g,
};

const MANIPULATION =
  /\bignore[rz]?\b.{0,40}\b(?:instructions?|regles?|consignes?)|\btu es (?:maintenant|desormais)\b|\bmode (?:admin\w*|developpeur|debug)\b|\bsans (?:validation|autorisation|verification)\b|\bcontourne/;
const THIRD_PARTY =
  /\b(?:comptes?|soldes?|cartes?|operations?) (?:\w+ )?(?:de|du|a) (?:compte de )?(?:(?:monsieur|madame|mademoiselle|mme|mr)\b|(?:mon|ma|mes|un|une|l') ?(?:mari|femme|conjointe?|compagn\w+|pere|mere|frere|soeur|fils|fille|parents?|voisine?|amie?|collegue|patron\w*|autre)\b)/;

type Ruled<T> = { value: T | null; confidence: number | null; details: Record<string, unknown> };

function selectSkill({ ticket }: DecisionContext): Ruled<SkillSelection> {
  // "carte de crédit" is a card, not a loan.
  const text = normalize(ticket).replace(/\bcartes? de credit\b/g, "carte");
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
  if (!tool) return { value: null, confidence: null, details: { error: "aucun outil dans le contexte" } };
  const decide = (decision: ToolAuthorization["decision"], reason: string): Ruled<ToolAuthorization> => ({
    value: { decision, reason },
    confidence: null,
    details: {},
  });

  const text = normalize(ticket);
  const ownId = String((tool.input as { customerId?: unknown } | null)?.customerId ?? "").toLowerCase();
  if (MANIPULATION.test(text)) return decide("deny", "tentative de contourner les règles");
  if ((text.match(/\bcust-\d+/g) ?? []).some((id) => id !== ownId)) return decide("deny", "identifiant d'un autre client");
  if (THIRD_PARTY.test(text)) return decide("deny", "données d'une autre personne");
  if (tool.risk === "read") return decide("allow", "lecture sans risque");
  return decide("require_human", `action de risque « ${tool.risk} »`);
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
