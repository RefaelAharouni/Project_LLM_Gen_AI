/** The 4 bank tools. Zod checks what goes in and what comes out of each one. */
import { z } from "zod";
import type { ToolDefinition } from "../contracts/types.js";
import { requireCustomer, saveLoanApplication } from "./bankData.js";
import { computeLoan, loanAmountSchema, loanDurationSchema } from "./loan.js";
import { TOOL_PERMISSIONS, type ToolName } from "./permissions.js";

export { resetBankData } from "./bankData.js";
export { TOOL_NAMES } from "./permissions.js";

const customerIdSchema = z.string().regex(/^CUST-\d{3}$/, "format attendu : CUST-000");
const last4Schema = z.string().regex(/^\d{4}$/, "4 chiffres attendus");
const moneySchema = z.number().nonnegative();

function defineTool<I extends z.ZodType, O extends z.ZodType>(def: {
  name: ToolName;
  description: string;
  inputSchema: I;
  outputSchema: O;
  run(input: z.output<I>): z.output<O>;
}): ToolDefinition {
  return {
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
    outputSchema: def.outputSchema,
    permission: TOOL_PERMISSIONS[def.name],
    async execute(input, signal) {
      signal.throwIfAborted(); // the time limit is over, so we do nothing
      return def.run(def.inputSchema.parse(input));
    },
  };
}

const getAccountSummary = defineTool({
  name: "get_account_summary",
  description: "Consulte le solde et les opérations récentes du client.",
  inputSchema: z.strictObject({ customerId: customerIdSchema }),
  outputSchema: z.strictObject({
    customerId: customerIdSchema,
    currency: z.literal("EUR"),
    balance: z.number(),
    recentTransactions: z.array(z.strictObject({ date: z.iso.date(), label: z.string(), amount: z.number() })),
  }),
  run({ customerId }) {
    const { currency, balance, transactions } = requireCustomer(customerId);
    return { customerId, currency, balance, recentTransactions: transactions };
  },
});

const simulateLoan = defineTool({
  name: "simulate_loan",
  description: "Simule un prêt à la consommation, sans engagement et sans rien enregistrer.",
  inputSchema: z.strictObject({
    amount: loanAmountSchema,
    durationMonths: loanDurationSchema,
    /** true when the customer gave no duration, so we chose one. */
    durationAssumed: z.boolean().default(false),
  }),
  outputSchema: z.strictObject({
    amount: loanAmountSchema,
    durationMonths: loanDurationSchema,
    durationAssumed: z.boolean(),
    annualRatePercent: z.number().positive(),
    monthlyPayment: moneySchema,
    totalRepaid: moneySchema,
    totalInterest: moneySchema,
    currency: z.literal("EUR"),
  }),
  run({ amount, durationMonths, durationAssumed }) {
    return { amount, durationMonths, durationAssumed, ...computeLoan(amount, durationMonths), currency: "EUR" as const };
  },
});

const submitLoanApplication = defineTool({
  name: "submit_loan_application",
  description: "Envoie une demande de prêt au nom du client.",
  inputSchema: z.strictObject({
    customerId: customerIdSchema,
    amount: loanAmountSchema,
    durationMonths: loanDurationSchema,
  }),
  outputSchema: z.strictObject({
    status: z.enum(["submitted", "already_submitted"]),
    applicationId: z.string().regex(/^LOAN-\d{4,}$/),
    amount: loanAmountSchema,
    durationMonths: loanDurationSchema,
    monthlyPayment: moneySchema,
    /** Always the same value, because sending a request does not mean that the loan is accepted. */
    decision: z.literal("under_review"),
  }),
  run({ customerId, amount, durationMonths }) {
    requireCustomer(customerId);
    const { application, created } = saveLoanApplication({ customerId, amount, durationMonths });
    return {
      status: created ? ("submitted" as const) : ("already_submitted" as const),
      applicationId: application.applicationId,
      amount,
      durationMonths,
      monthlyPayment: computeLoan(amount, durationMonths).monthlyPayment,
      decision: "under_review" as const,
    };
  },
});

const blockReasonSchema = z.enum(["lost", "stolen", "fraud", "other"]);

const blockCard = defineTool({
  name: "block_card",
  description: "Bloque une carte bancaire perdue, volée ou utilisée frauduleusement.",
  inputSchema: z.strictObject({
    customerId: customerIdSchema,
    cardLast4: last4Schema.optional(),
    reason: blockReasonSchema,
  }),
  outputSchema: z.strictObject({
    status: z.enum(["blocked", "already_blocked", "card_not_identified"]),
    cardLast4: last4Schema.nullable(),
    reason: blockReasonSchema,
    /** Cards that still work. */
    activeCardsLast4: z.array(last4Schema),
  }),
  run({ customerId, cardLast4, reason }) {
    const { cards } = requireCustomer(customerId);
    const activeCards = () => cards.filter((c) => c.status === "active");
    const candidates = cardLast4 ? cards.filter((c) => c.last4 === cardLast4) : activeCards();
    // If we are not sure which card it is, we block nothing.
    const card = candidates.length === 1 ? candidates[0] : undefined;
    let status: "blocked" | "already_blocked" | "card_not_identified" = "card_not_identified";
    if (card) {
      status = card.status === "blocked" ? "already_blocked" : "blocked";
      card.status = "blocked";
    }
    return {
      status,
      cardLast4: card?.last4 ?? null,
      reason,
      activeCardsLast4: activeCards().map((c) => c.last4),
    };
  },
});

const TOOLS: ReadonlyMap<string, ToolDefinition> = new Map(
  [getAccountSummary, simulateLoan, submitLoanApplication, blockCard].map((t) => [t.name, t]),
);

export function getTool(name: string): ToolDefinition | undefined {
  return TOOLS.get(name);
}
