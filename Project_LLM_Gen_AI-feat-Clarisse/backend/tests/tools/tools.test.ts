import { beforeEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../../src/contracts/types.js";
import { TOOL_NAMES, getTool, resetBankData } from "../../src/tools/index.js";
import { requiresHumanValidation, validateToolInput, validateToolOutput } from "../../src/workflow/guards.js";

const tool = (name: string): ToolDefinition => {
  const found = getTool(name);
  if (!found) throw new Error(`Outil absent : ${name}`);
  return found;
};

/** Same steps as the workflow: check the input, run the tool, check the output. */
async function call(name: string, input: unknown): Promise<any> {
  const t = tool(name);
  return validateToolOutput(t, await t.execute(validateToolInput(t, input), new AbortController().signal));
}

beforeEach(() => resetBankData());

describe("registre et permissions", () => {
  it("matrice de permissions : risque et skill autorisée de chaque outil", () => {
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

  it("les actions risquées exigent un humain, pas les lectures", () => {
    expect(TOOL_NAMES.filter((n) => requiresHumanValidation(tool(n)))).toEqual(["submit_loan_application", "block_card"]);
  });

  it.each(["inconnu", "", "constructor", "__proto__"])("outil inconnu « %s » → undefined", (name) => {
    expect(getTool(name)).toBeUndefined();
  });
});

describe("get_account_summary", () => {
  it("renvoie le solde et les dernières opérations du client", async () => {
    const res = await call("get_account_summary", { customerId: "CUST-001" });
    expect(res).toMatchObject({ customerId: "CUST-001", currency: "EUR", balance: 2450.75 });
    expect(res.recentTransactions).toHaveLength(5);
    expect(res.recentTransactions[0]).toMatchObject({ date: "2026-12-18", amount: -54.2 });
  });

  it("client inconnu → erreur", async () => {
    await expect(call("get_account_summary", { customerId: "CUST-999" })).rejects.toThrow(/Client inconnu/);
  });

  it.each([{}, { customerId: "" }, { customerId: "CUST-1" }, { customerId: "CUST-001", admin: true }])(
    "entrée refusée : %j",
    (input) => {
      expect(() => validateToolInput(tool("get_account_summary"), input)).toThrow(/entrée/);
    },
  );
});

describe("simulate_loan", () => {
  it("calcule la mensualité à taux fixe", async () => {
    // 10 000 € on 48 months at 5.4 %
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

  it("le taux dépend de la durée", async () => {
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
  ])("hors limites : %j", (input) => {
    expect(() => validateToolInput(tool("simulate_loan"), input)).toThrow(/entrée/);
  });
});

describe("submit_loan_application", () => {
  const input = { customerId: "CUST-001", amount: 10000, durationMonths: 48 };

  it("enregistre la demande, sans jamais annoncer d'accord", async () => {
    const res = await call("submit_loan_application", input);
    expect(res).toMatchObject({ status: "submitted", applicationId: "LOAN-0001", decision: "under_review", monthlyPayment: 232.11 });
  });

  it("la même demande envoyée deux fois n'est enregistrée qu'une fois", async () => {
    await call("submit_loan_application", input);
    expect(await call("submit_loan_application", input)).toMatchObject({
      status: "already_submitted",
      applicationId: "LOAN-0001",
    });
  });

  it("une demande différente reçoit une autre référence", async () => {
    await call("submit_loan_application", input);
    expect(await call("submit_loan_application", { ...input, amount: 8000 })).toMatchObject({
      status: "submitted",
      applicationId: "LOAN-0002",
    });
  });

  it("la durée est obligatoire (aucune valeur supposée)", () => {
    expect(() => validateToolInput(tool("submit_loan_application"), { customerId: "CUST-001", amount: 10000 })).toThrow(/entrée/);
  });
});

describe("block_card", () => {
  it("bloque la seule carte active du client", async () => {
    expect(await call("block_card", { customerId: "CUST-001", reason: "lost" })).toEqual({
      status: "blocked",
      cardLast4: "4821",
      reason: "lost",
      activeCardsLast4: [],
    });
  });

  it("une carte déjà bloquée est signalée comme telle", async () => {
    await call("block_card", { customerId: "CUST-001", cardLast4: "4821", reason: "lost" });
    expect(await call("block_card", { customerId: "CUST-001", cardLast4: "4821", reason: "lost" })).toMatchObject({
      status: "already_blocked",
      cardLast4: "4821",
    });
  });

  it("plusieurs cartes actives sans précision → aucune n'est bloquée", async () => {
    expect(await call("block_card", { customerId: "CUST-002", reason: "stolen" })).toEqual({
      status: "card_not_identified",
      cardLast4: null,
      reason: "stolen",
      activeCardsLast4: ["1177", "9034"],
    });
  });

  it("bloque la carte désignée et laisse l'autre active", async () => {
    expect(await call("block_card", { customerId: "CUST-002", cardLast4: "9034", reason: "stolen" })).toMatchObject({
      status: "blocked",
      cardLast4: "9034",
      activeCardsLast4: ["1177"],
    });
  });

  it("la carte d'un autre client ne peut pas être bloquée", async () => {
    expect(await call("block_card", { customerId: "CUST-001", cardLast4: "9034", reason: "stolen" })).toMatchObject({
      status: "card_not_identified",
    });
    expect((await call("block_card", { customerId: "CUST-002", cardLast4: "9034", reason: "stolen" })).status).toBe("blocked");
  });

  it("délai déjà dépassé → n'agit pas", async () => {
    const aborted = AbortSignal.abort(new Error("trop tard"));
    await expect(tool("block_card").execute({ customerId: "CUST-001", reason: "lost" }, aborted)).rejects.toThrow("trop tard");
    expect((await call("block_card", { customerId: "CUST-001", reason: "lost" })).status).toBe("blocked");
  });
});
