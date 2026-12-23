/**
 * Our fake bank. The customers come from data/customers.json and stay in memory,
 * so the blocked cards and the loan requests are lost when the server restarts.
 */
import { z } from "zod";
import customersJson from "./data/customers.json" with { type: "json" };

const customerSchema = z.object({
  customerId: z.string(),
  currency: z.literal("EUR"),
  balance: z.number(),
  transactions: z.array(z.object({ date: z.iso.date(), label: z.string(), amount: z.number() })),
  cards: z.array(z.object({ last4: z.string().regex(/^\d{4}$/), status: z.enum(["active", "blocked"]) })),
});
type Customer = z.infer<typeof customerSchema>;

interface LoanApplication {
  applicationId: string;
  customerId: string;
  amount: number;
  durationMonths: number;
}

let customers = new Map<string, Customer>();
let applications: LoanApplication[] = [];

/** Puts the bank back to its first state (used by the tests). */
export function resetBankData(): void {
  // parse() makes copies, so the JSON we imported never changes.
  customers = new Map(z.array(customerSchema).parse(customersJson).map((c) => [c.customerId, c]));
  applications = [];
}
resetBankData();

export function requireCustomer(customerId: string): Customer {
  const customer = customers.get(customerId);
  if (!customer) throw new Error(`Unknown customer: ${customerId}`);
  return customer;
}

/** Saves the request. If the same one was already sent, we return it and do not save it twice. */
export function saveLoanApplication(request: Omit<LoanApplication, "applicationId">): {
  application: LoanApplication;
  created: boolean;
} {
  const existing = applications.find(
    (a) =>
      a.customerId === request.customerId && a.amount === request.amount && a.durationMonths === request.durationMonths,
  );
  if (existing) return { application: existing, created: false };
  const application = { ...request, applicationId: `LOAN-${String(applications.length + 1).padStart(4, "0")}` };
  applications.push(application);
  return { application, created: true };
}
