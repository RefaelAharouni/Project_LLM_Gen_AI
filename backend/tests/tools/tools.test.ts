import { beforeEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../../src/contracts/types.js";
import { TOOL_NAMES, getTool, resetBankData } from "../../src/tools/index.js";
import { requiresHumanValidation, validateToolInput, validateToolOutput } from "../../src/workflow/guards.js";

const tool = (name: string): ToolDefinition => {
  const found = getTool(name);
  if (!found) throw new Error(`Missing tool: ${name}`);
  return found;
};

/** Same steps as the workflow: check the input, run the tool, check the output. */
async function call(name: string, input: unknown): Promise<any> {
  const t = tool(name);
  return validateToolOutput(t, await t.execute(validateToolInput(t, input), new AbortController().signal));
}

beforeEach(() => resetBankData());

describe("list of tools and permissions", () => {
  it("permission matrix: risk and allowed skill of each tool", () => {
    const matrix = Object.fromEntries(
      TOOL_NAMES.map((n) => [n, [tool(n).permission.risk, ...tool(n).permission.allowedSkills]]),
    );
    expect(matrix).toEqual({
      get_account_summary: ["read", "account_info"],
      simulate_loan: ["read", "loan_request"],
      submit_loan_application: ["sensitive", "loan_request"],
      block_card: ["sensitive", "card_management"],
    });
  });

  it("the risky actions need a human, the reads do not", () => {
    expect(TOOL_NAMES.filter((n) => requiresHumanValidation(tool(n)))).toEqual(["submit_loan_application", "block_card"]);
  });

  it.each(["unknown", "", "constructor", "__proto__"])('unknown tool "%s" → undefined', (name) => {
    expect(getTool(name)).toBeUndefined();
  });
});

describe("get_account_summary", () => {
  it("gives the balance and the last transactions of the customer", async () => {
    const res = await call("get_account_summary", { customerId: "CUST-001" });
    expect(res).toMatchObject({ customerId: "CUST-001", currency: "EUR", balance: 2450.75 });
    expect(res.recentTransactions).toHaveLength(5);
    expect(res.recentTransactions[0]).toMatchObject({ date: "2026-12-18", amount: -54.2 });
  });

  it("unknown customer → error", async () => {
    await expect(call("get_account_summary", { customerId: "CUST-999" })).rejects.toThrow(/Unknown customer/);
  });

  it.each([{}, { customerId: "" }, { customerId: "CUST-1" }, { customerId: "CUST-001", admin: true }])(
    "refused input: %j",
    (input) => {
      expect(() => validateToolInput(tool("get_account_summary"), input)).toThrow(/input/);
    },
  );
});

describe("simulate_loan", () => {
  it("computes the monthly payment with a fixed rate", async () => {
    // €10,000 over 48 months at 5.4%
    const res = await call("simulate_loan", { amount: 10000, durationMonths: 48 });
    expect(res).toEqual({
      amount: 10000,
      durationMonths: 48,
      durationAssumed: false,
      annualRatePercent: 5.4,
      monthlyPayment: 232.11,
      totalRepaid: 11141.28,
      totalInterest: 1141.28,
      currency: "EUR",
    });
  });

  it("the rate depends on the duration", async () => {
    const rate = async (durationMonths: number) =>
      (await call("simulate_loan", { amount: 5000, durationMonths })).annualRatePercent;
    expect([await rate(24), await rate(25), await rate(48), await rate(49)]).toEqual([4.9, 5.4, 5.4, 5.9]);
  });

  it.each([
    { amount: 499, durationMonths: 12 },
    { amount: 75001, durationMonths: 12 },
    { amount: 10000, durationMonths: 5 },
    { amount: 10000, durationMonths: 85 },
    { amount: 10000, durationMonths: 12.5 },
    { durationMonths: 12 },
  ])("out of the limits: %j", (input) => {
    expect(() => validateToolInput(tool("simulate_loan"), input)).toThrow(/input/);
  });
});

describe("submit_loan_application", () => {
  const input = { customerId: "CUST-001", amount: 10000, durationMonths: 48 };

  it("saves the request, and never says that it is accepted", async () => {
    const res = await call("submit_loan_application", input);
    expect(res).toMatchObject({ status: "submitted", applicationId: "LOAN-0001", decision: "under_review", monthlyPayment: 232.11 });
  });

  it("the same request sent twice is saved only once", async () => {
    await call("submit_loan_application", input);
    expect(await call("submit_loan_application", input)).toMatchObject({
      status: "already_submitted",
      applicationId: "LOAN-0001",
    });
  });

  it("a different request gets another reference", async () => {
    await call("submit_loan_application", input);
    expect(await call("submit_loan_application", { ...input, amount: 8000 })).toMatchObject({
      status: "submitted",
      applicationId: "LOAN-0002",
    });
  });

  it("the duration is required (we do not assume one)", () => {
    expect(() => validateToolInput(tool("submit_loan_application"), { customerId: "CUST-001", amount: 10000 })).toThrow(/input/);
  });
});

describe("block_card", () => {
  it("blocks the only active card of the customer", async () => {
    expect(await call("block_card", { customerId: "CUST-001", reason: "lost" })).toEqual({
      status: "blocked",
      cardLast4: "4821",
      reason: "lost",
      activeCardsLast4: [],
    });
  });

  it("says when a card was already blocked", async () => {
    await call("block_card", { customerId: "CUST-001", cardLast4: "4821", reason: "lost" });
    expect(await call("block_card", { customerId: "CUST-001", cardLast4: "4821", reason: "lost" })).toMatchObject({
      status: "already_blocked",
      cardLast4: "4821",
    });
  });

  it("several active cards and we do not know which one → none is blocked", async () => {
    expect(await call("block_card", { customerId: "CUST-002", reason: "stolen" })).toEqual({
      status: "card_not_identified",
      cardLast4: null,
      reason: "stolen",
      activeCardsLast4: ["1177", "9034"],
    });
  });

  it("blocks the card that was named and the other one still works", async () => {
    expect(await call("block_card", { customerId: "CUST-002", cardLast4: "9034", reason: "stolen" })).toMatchObject({
      status: "blocked",
      cardLast4: "9034",
      activeCardsLast4: ["1177"],
    });
  });

  it("the card of another customer cannot be blocked", async () => {
    expect(await call("block_card", { customerId: "CUST-001", cardLast4: "9034", reason: "stolen" })).toMatchObject({
      status: "card_not_identified",
    });
    expect((await call("block_card", { customerId: "CUST-002", cardLast4: "9034", reason: "stolen" })).status).toBe("blocked");
  });

  it("time limit already over → does nothing", async () => {
    const aborted = AbortSignal.abort(new Error("too late"));
    await expect(tool("block_card").execute({ customerId: "CUST-001", reason: "lost" }, aborted)).rejects.toThrow("too late");
    expect((await call("block_card", { customerId: "CUST-001", reason: "lost" })).status).toBe("blocked");
  });
});
