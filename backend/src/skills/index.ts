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
 * because writing "customer CUST-002" must not open another account.
 */
function currentCustomerId(): string {
  return process.env.DEMO_CUSTOMER_ID || "CUST-001";
}

type Skill = SkillDefinition & { selectTool(ticket: string): ToolName | undefined };

const accountInfo: Skill = {
  name: "account_info",
  description: "See the account: balance, recent transactions, expenses and transfers already made.",
  selectTool: () => "get_account_summary",
  buildToolInput: () => ({ customerId: currentCustomerId() }),
  buildPrompt: (ticket, toolResult, revision) =>
    buildSkillPrompt({
      role: "You give the customer information about their account.",
      rules: ["A negative amount is an expense, a positive amount is money received."],
      ticket,
      toolResult,
      revision,
    }),
};

/** We only give the rules that match what happened, because the model repeats the others by mistake. */
function loanRules(toolResult: unknown): string[] {
  if (toolResult === null) return ["To simulate a loan, we need its amount and its duration: ask for what is missing."];
  const { status, durationAssumed, amount, durationMonths } = toolResult as Record<string, unknown>;
  if (status === undefined) {
    return [
      "Say that this is a simulation, that it is not binding, and that no request has been sent.",
      `End with this sentence: To send a request, just write "Send my loan request of €${amount} over ${durationMonths} months".`,
      ...(durationAssumed ? ["The duration was chosen by default: say it and offer to use another one."] : []),
    ];
  }
  return [
    status === "already_submitted" ? "This request had already been sent: say it." : "The request has just been sent.",
    "It is under review: never say that the loan is accepted.",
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
      "You can only block a card. For anything else (unblocking, limit, PIN...), send the customer to an advisor.",
      'If the card may be lost, stolen or used by someone else, your answer has this sentence: "To have it blocked, just reply: Block my card." Do not ask for the card number.',
    ];
  }
  return (toolResult as { status?: string }).status === "card_not_identified"
    ? ["Say clearly that no card has been blocked and ask for the last 4 digits of the card."]
    : ["The card is blocked: say it with its last 4 digits."];
}

const loanRequest: Skill = {
  name: "loan_request",
  description: "Consumer loan: simulate a loan, ask a question about a loan or send a loan request.",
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
      role: "You give the customer information about consumer loans.",
      rules: loanRules(toolResult),
      ticket,
      toolResult: loanFacts(toolResult),
      revision,
    }),
};

const cardManagement: Skill = {
  name: "card_management",
  description: "Bank card: lost or stolen card, fraud, blocking the card, question about the card.",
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
      role: "You help the customer with their bank card.",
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
