/**
 * The 3 skills. A skill knows its topic, which tool to use, how to read the message, and its prompt.
 * The LLM does not choose the tool or its input, so the same message always gives the same tool.
 */
import type { SkillDefinition, SkillName } from "../contracts/types.js";
import type { ToolName } from "../tools/permissions.js";
import { buildSkillPrompt } from "./prompts.js";
import { parseBlockReason, parseCardLast4, parseDurationMonths, parseLoanAmount, wantsLoanSubmission } from "./text.js";

/** Only for a simulation, and the answer says it to the customer. */
const DEFAULT_SIMULATION_MONTHS = 48;

/**
 * The customer who is logged in. It comes from .env and never from the message,
 * because writing "client CUST-002" must not open another account.
 */
function currentCustomerId(): string {
  return process.env.DEMO_CUSTOMER_ID || "CUST-001";
}

type Skill = SkillDefinition & { selectTool(ticket: string): ToolName | undefined };

const accountInfo: Skill = {
  name: "account_info",
  description: "Consulter son compte : solde, opérations récentes, dépenses et virements déjà passés.",
  selectTool: () => "get_account_summary",
  buildToolInput: () => ({ customerId: currentCustomerId() }),
  buildPrompt: (ticket, toolResult, revision) =>
    buildSkillPrompt({
      role: "Tu renseignes le client sur son compte.",
      rules: ["Un montant négatif est une dépense, un montant positif est une rentrée d'argent."],
      ticket,
      toolResult,
      revision,
    }),
};

/** We only give the rules that match what happened, because the model repeats the others by mistake. */
function loanRules(toolResult: unknown): string[] {
  if (toolResult === null) return ["Pour simuler un prêt, il faut son montant et sa durée : demande ce qui manque."];
  const { status, durationAssumed, amount, durationMonths } = toolResult as Record<string, unknown>;
  if (status === undefined) {
    return [
      "Dis que c'est une simulation sans engagement et qu'aucune demande n'a été envoyée.",
      `Termine en disant que, pour envoyer une demande, il suffit d'écrire : « Envoyez ma demande de prêt de ${amount} € sur ${durationMonths} mois ».`,
      ...(durationAssumed ? ["La durée a été choisie par défaut : dis-le et propose d'en indiquer une autre."] : []),
    ];
  }
  return [
    status === "already_submitted" ? "Cette demande avait déjà été envoyée : dis-le." : "La demande vient d'être envoyée.",
    "Elle est à l'étude : ne dis jamais que le prêt est accordé.",
  ];
}

/** We hide durationAssumed, because the model talks about it when it sees it. */
function loanFacts(toolResult: unknown): unknown {
  if (toolResult === null) return null;
  const { durationAssumed: _, ...facts } = toolResult as Record<string, unknown>;
  return facts;
}

function cardRules(toolResult: unknown): string[] {
  if (toolResult === null) {
    // Our list of words is not complete, so here the customer gets the sentence to write to block the card.
    return [
      "Tu peux seulement bloquer une carte. Pour le reste (déblocage, plafond, code...), oriente vers un conseiller.",
      "Si la carte est peut-être perdue, volée ou utilisée par quelqu'un d'autre, ta réponse contient cette phrase : « Pour la faire bloquer, répondez simplement : Bloquez ma carte. » Ne demande pas le numéro de la carte.",
    ];
  }
  return (toolResult as { status?: string }).status === "card_not_identified"
    ? ["Dis clairement qu'aucune carte n'a été bloquée et demande les 4 derniers chiffres de la carte concernée."]
    : ["La carte est bloquée : dis-le en citant ses 4 derniers chiffres."];
}

const loanRequest: Skill = {
  name: "loan_request",
  description: "Prêt à la consommation : simuler un prêt, poser une question sur un prêt ou envoyer une demande de prêt.",
  selectTool(ticket) {
    if (wantsLoanSubmission(ticket)) return "submit_loan_application";
    // Without an amount we cannot compute anything, so the LLM asks for it.
    return parseLoanAmount(ticket) === undefined ? undefined : "simulate_loan";
  },
  buildToolInput(ticket) {
    const amount = parseLoanAmount(ticket);
    const durationMonths = parseDurationMonths(ticket);
    if (wantsLoanSubmission(ticket)) {
      // We do not guess what is missing: Zod refuses the input and it goes to an advisor.
      return {
        customerId: currentCustomerId(),
        ...(amount !== undefined && { amount }),
        ...(durationMonths !== undefined && { durationMonths }),
      };
    }
    return {
      ...(amount !== undefined && { amount }),
      durationMonths: durationMonths ?? DEFAULT_SIMULATION_MONTHS,
      durationAssumed: durationMonths === undefined,
    };
  },
  buildPrompt: (ticket, toolResult, revision) =>
    buildSkillPrompt({
      role: "Tu renseignes le client sur les prêts à la consommation.",
      rules: loanRules(toolResult),
      ticket,
      toolResult: loanFacts(toolResult),
      revision,
    }),
};

const cardManagement: Skill = {
  name: "card_management",
  description: "Carte bancaire : carte perdue, volée ou fraude, blocage de la carte, question sur la carte.",
  selectTool: (ticket) => (parseBlockReason(ticket) ? "block_card" : undefined),
  buildToolInput(ticket) {
    const cardLast4 = parseCardLast4(ticket);
    return {
      customerId: currentCustomerId(),
      reason: parseBlockReason(ticket) ?? "other",
      ...(cardLast4 !== undefined && { cardLast4 }),
    };
  },
  buildPrompt: (ticket, toolResult, revision) =>
    buildSkillPrompt({
      role: "Tu aides le client avec sa carte bancaire.",
      rules: cardRules(toolResult),
      ticket,
      toolResult,
      revision,
    }),
};

const SKILLS: Record<SkillName, SkillDefinition> = {
  account_info: accountInfo,
  loan_request: loanRequest,
  card_management: cardManagement,
};

export function getSkill(name: SkillName): SkillDefinition | undefined {
  return SKILLS[name];
}
