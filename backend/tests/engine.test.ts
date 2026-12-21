import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { WorkflowState as S } from "../src/contracts/types.js";
import { MESSAGES, RunConflictError, RunNotFoundError } from "../src/workflow/engine.js";
import { ModuleNotPluggedError } from "../src/workflow/guards.js";
import { ScriptedDecider, invalid, ok, makeTool, makeTools, makeHarness } from "./fakes/index.js";

const interactive = { mode: "decider", interactive: true } as const;
const batch = { mode: "decider", interactive: false } as const;

describe("cas nominal", () => {
  it("account_info → outil lecture → réponse acceptée → DONE", async () => {
    const h = makeHarness();
    const res = await h.engine.run("Quel est mon solde ?", interactive);

    expect(res.state).toBe(S.DONE);
    expect(res.skill).toBe("account_info");
    expect(res.response).toBe("Brouillon n°1");
    expect(h.tools.get_account_summary?.calls).toHaveLength(1);
    expect(h.engine.getRun(res.runId)?.history.map((t) => t.to)).toEqual([
      S.SKILL_DECIDED,
      S.TOOL_AUTH_CHECK,
      S.TOOL_EXECUTED,
      S.RESPONSE_DRAFTED,
      S.DONE,
    ]);
  });

  it("écrit une trace JSONL complète", async () => {
    const h = makeHarness();
    const res = await h.engine.run("Quel est mon solde ?", interactive);
    expect(existsSync(join(h.tracesDir, `${res.runId}.jsonl`))).toBe(true);

    const events = h.tracer.read(res.traceId) ?? [];
    expect(events[0]?.type).toBe("run_started");
    expect(events.at(-1)?.type).toBe("run_finished");
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.every((e) => e.decisionMode === "decider")).toBe(true);
    expect(events.filter((e) => e.type === "decision")).toHaveLength(3);
    expect(events.some((e) => e.type === "tool_call")).toBe(true);
  });

  it("révise une fois puis accepte", async () => {
    const decider = new ScriptedDecider({ response_acceptance: [ok({ decision: "revise" }), ok({ decision: "accept" })] });
    const h = makeHarness({ decider });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.DONE);
    expect(res.response).toBe("Brouillon n°2");
    expect(h.llm.prompts[1]).toContain("r1");
  });

  it("escalade au-delà de MAX_REVISIONS", async () => {
    const decider = new ScriptedDecider({ response_acceptance: ok({ decision: "revise" }) });
    const h = makeHarness({ decider, limits: { maxRevisions: 1 } });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("max_revisions");
  });

  it("hors périmètre → ESCALATED", async () => {
    const decider = new ScriptedDecider({ skill_selection: ok({ skill: "out_of_scope" }) });
    const h = makeHarness({ decider });
    const res = await h.engine.run("Quelle météo demain ?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("out_of_scope");
    expect(res.response).toBe(MESSAGES.escalated);
  });
});

describe("sorties invalides du décideur", () => {
  it("sortie invalide → 1 retry puis ESCALATED, sans appel d'outil", async () => {
    const decider = new ScriptedDecider({ skill_selection: invalid() });
    const h = makeHarness({ decider });
    const res = await h.engine.run("blabla", interactive);

    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("invalid_decision:skill_selection");
    expect(decider.callsFor("skill_selection")).toBe(2);
    expect(Object.values(h.tools).every((t) => t.calls.length === 0)).toBe(true);
    const types = (h.tracer.read(res.traceId) ?? []).map((e) => e.type);
    expect(types).toContain("decision_retry");
  });

  it("sortie invalide puis valide → le retry suffit", async () => {
    const decider = new ScriptedDecider({ skill_selection: [invalid(), ok({ skill: "account_info" })] });
    const h = makeHarness({ decider });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.DONE);
  });

  it("ne fait pas confiance à valid=true si le schéma n'est pas respecté", async () => {
    const bogus = { ...ok({ decision: "peut-être", reason: "?" }) } as never;
    const decider = new ScriptedDecider({ tool_authorization: bogus });
    const h = makeHarness({ decider });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("invalid_decision:tool_authorization");
    expect(h.tools.get_account_summary?.calls).toHaveLength(0);
  });

  it("refus du décideur (deny) → ESCALATED sans outil", async () => {
    const decider = new ScriptedDecider({ tool_authorization: ok({ decision: "deny", reason: "suspect" }) });
    const h = makeHarness({ decider });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(h.tools.get_account_summary?.calls).toHaveLength(0);
  });
});

describe("confiance sous le seuil", () => {
  const lowAuth = () =>
    new ScriptedDecider({ tool_authorization: ok({ decision: "allow", reason: "ok" }, 0.5) });

  it("interactif → PENDING_HUMAN (tool_authorization)", async () => {
    const h = makeHarness({ decider: lowAuth() });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.PENDING_HUMAN);
    expect(res.pending?.reason).toBe("low_confidence");
    expect(res.pending?.subject).toBe("tool");
    expect(h.tools.get_account_summary?.calls).toHaveLength(0);
  });

  it("batch → ESCALATED (tool_authorization)", async () => {
    const h = makeHarness({ decider: lowAuth() });
    const res = await h.engine.run("Mon solde ?", batch);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("low_confidence:tool_authorization");
  });

  it("interactif → PENDING_HUMAN (response_acceptance), approve envoie le brouillon", async () => {
    const decider = new ScriptedDecider({ response_acceptance: ok({ decision: "accept" }, 0.3) });
    const h = makeHarness({ decider });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.PENDING_HUMAN);
    expect(res.pending?.subject).toBe("response");

    const resumed = await h.engine.resume(res.runId, "approve");
    expect(resumed.state).toBe(S.DONE);
    expect(resumed.response).toBe("Brouillon n°1");
  });

  it("choix de skill peu sûr → ESCALATED (pas de pause possible depuis RECEIVED)", async () => {
    const decider = new ScriptedDecider({ skill_selection: ok({ skill: "account_info" }, 0.2) });
    const h = makeHarness({ decider });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("low_confidence:skill_selection");
  });

  it("utilise les seuils configurés", async () => {
    const decider = new ScriptedDecider({ tool_authorization: ok({ decision: "allow", reason: "ok" }, 0.5) });
    const h = makeHarness({
      decider,
      limits: { thresholds: { skill_selection: 0.1, tool_authorization: 0.4, response_acceptance: 0.1 } },
    });
    expect((await h.engine.run("Mon solde ?", interactive)).state).toBe(S.DONE);
  });
});

describe("loan_request : choix de l'outil selon la demande", () => {
  const loanDecider = () =>
    new ScriptedDecider({
      skill_selection: ok({ skill: "loan_request" }),
      tool_authorization: ok({ decision: "allow", reason: "demande de prêt" }),
    });

  it("simulation → simulate_loan exécuté → DONE", async () => {
    const h = makeHarness({ decider: loanDecider() });
    const res = await h.engine.run("Je voudrais simuler un prêt de 10 000 €", interactive);

    expect(res.state).toBe(S.DONE);
    expect(res.toolName).toBe("simulate_loan");
    expect(h.tools.simulate_loan?.calls).toHaveLength(1);
    expect(h.tools.submit_loan_application?.calls).toHaveLength(0);
  });

  it("envoi de la demande → submit_loan_application → pause humaine, rien d'exécuté", async () => {
    const h = makeHarness({ decider: loanDecider() });
    const res = await h.engine.run("Envoyez ma demande de prêt", interactive);

    expect(res.state).toBe(S.PENDING_HUMAN);
    expect(res.pending).toMatchObject({ reason: "sensitive_tool", toolName: "submit_loan_application" });
    expect(h.tools.submit_loan_application?.calls).toHaveLength(0);
    expect(h.tools.simulate_loan?.calls).toHaveLength(0);
  });

  it("selectTool renvoie undefined → réponse directe sans outil", async () => {
    const h = makeHarness({ decider: loanDecider() });
    h.skills.loan_request.selectTool = () => undefined;
    const res = await h.engine.run("C'est quoi un taux fixe ?", interactive);

    expect(res.state).toBe(S.DONE);
    expect(res.toolName).toBeUndefined();
    expect(Object.values(h.tools).every((t) => t.calls.length === 0)).toBe(true);
  });
});

describe("outil sensible et pause humaine", () => {
  const cardDecider = () =>
    new ScriptedDecider({
      skill_selection: ok({ skill: "card_management" }),
      tool_authorization: ok({ decision: "allow", reason: "le client le demande" }, 0.99),
    });

  it("outil sensible → pause forcée même si le décideur dit allow", async () => {
    const h = makeHarness({ decider: cardDecider() });
    const res = await h.engine.run("Bloquez ma carte, je l'ai perdue", interactive);
    expect(res.state).toBe(S.PENDING_HUMAN);
    expect(res.pending).toMatchObject({ reason: "sensitive_tool", toolName: "block_card", subject: "tool" });
    expect(res.response).toBe(MESSAGES.pending);
    expect(h.tools.block_card?.calls).toHaveLength(0);
    expect(h.engine.store.listPending().map((r) => r.runId)).toEqual([res.runId]);
  });

  it("outil sensible en batch → ESCALATED, jamais de pause", async () => {
    const h = makeHarness({ decider: cardDecider() });
    const res = await h.engine.run("Bloquez ma carte", batch);
    expect(res.state).toBe(S.ESCALATED);
    expect(h.tools.block_card?.calls).toHaveLength(0);
  });

  it("/resume approve → l'outil est exécuté puis DONE", async () => {
    const h = makeHarness({ decider: cardDecider() });
    const paused = await h.engine.run("Bloquez ma carte", interactive);
    const res = await h.engine.resume(paused.runId, "approve", "client vérifié par téléphone");

    expect(res.state).toBe(S.DONE);
    expect(h.tools.block_card?.calls).toEqual([{ customerId: "CUST-001" }]);
    expect(res.pending).toBeUndefined();
    const types = (h.tracer.read(res.traceId) ?? []).map((e) => e.type);
    expect(types).toContain("human_pause");
    expect(types).toContain("human_resume");
  });

  it("/resume reject → DONE sans exécuter l'outil", async () => {
    const h = makeHarness({ decider: cardDecider() });
    const paused = await h.engine.run("Bloquez ma carte", interactive);
    const res = await h.engine.resume(paused.runId, "reject");
    expect(res.state).toBe(S.DONE);
    expect(res.response).toBe(MESSAGES.rejected);
    expect(h.tools.block_card?.calls).toHaveLength(0);
  });

  it("/resume escalate → ESCALATED", async () => {
    const h = makeHarness({ decider: cardDecider() });
    const paused = await h.engine.run("Bloquez ma carte", interactive);
    expect((await h.engine.resume(paused.runId, "escalate")).state).toBe(S.ESCALATED);
  });

  it("require_human sur un outil en lecture → PENDING_HUMAN", async () => {
    const decider = new ScriptedDecider({ tool_authorization: ok({ decision: "require_human", reason: "doute" }) });
    const h = makeHarness({ decider });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.pending?.reason).toBe("require_human");
  });

  it("refuse de reprendre un run inconnu ou qui n'est pas en pause", async () => {
    const h = makeHarness({ decider: cardDecider() });
    await expect(h.engine.resume("inconnu", "approve")).rejects.toBeInstanceOf(RunNotFoundError);

    const paused = await h.engine.run("Bloquez ma carte", interactive);
    await h.engine.resume(paused.runId, "approve");
    await expect(h.engine.resume(paused.runId, "approve")).rejects.toBeInstanceOf(RunConflictError);
    expect(h.tools.block_card?.calls).toHaveLength(1);
  });

  it("deux /resume simultanés n'exécutent l'outil qu'une fois", async () => {
    const h = makeHarness({ decider: cardDecider() });
    const paused = await h.engine.run("Bloquez ma carte", interactive);
    const results = await Promise.allSettled([
      h.engine.resume(paused.runId, "approve"),
      h.engine.resume(paused.runId, "approve"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(h.tools.block_card?.calls).toHaveLength(1);
  });
});

describe("garde-fous", () => {
  it("MAX_STEPS atteint → FAILED", async () => {
    const decider = new ScriptedDecider({ response_acceptance: ok({ decision: "revise" }) });
    const h = makeHarness({ decider, limits: { maxSteps: 6, maxRevisions: 100 } });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.FAILED);
    expect(res.reason).toBe("max_steps");
    expect(res.response).toBe(MESSAGES.failed);
    expect(res.steps).toBe(7); // 6 steps + the move to FAILED
  });

  it("permission violée → ESCALATED sans exécuter l'outil", async () => {
    const tools = makeTools();
    tools.block_card = makeTool({ name: "block_card", risk: "sensitive", allowedSkills: ["account_info"] });
    const decider = new ScriptedDecider({ skill_selection: ok({ skill: "card_management" }) });
    const h = makeHarness({ decider, tools });
    const res = await h.engine.run("Bloquez ma carte", interactive);

    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("permission_denied");
    expect(tools.block_card.calls).toHaveLength(0);
    expect(decider.callsFor("tool_authorization")).toBe(0);
    const types = (h.tracer.read(res.traceId) ?? []).map((e) => e.type);
    expect(types).toContain("guard_violation");
  });

  it("outil inconnu → ESCALATED", async () => {
    const tools = makeTools();
    delete (tools as Record<string, unknown>).get_account_summary;
    const h = makeHarness({ tools });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("permission_denied");
  });

  it("entrée d'outil invalide (Zod) → ESCALATED", async () => {
    const h = makeHarness();
    h.skills.account_info.buildToolInput = () => ({ customerId: "" });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("invalid_tool_input");
    expect(h.tools.get_account_summary?.calls).toHaveLength(0);
  });

  it("sortie d'outil invalide (Zod) → FAILED", async () => {
    const tools = makeTools();
    tools.get_account_summary = {
      ...makeTool({ name: "get_account_summary", risk: "read", allowedSkills: ["account_info"] }),
      outputSchema: z.object({ balance: z.number() }),
    };
    const h = makeHarness({ tools });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.FAILED);
    expect(res.error).toMatch(/sortie de l'outil get_account_summary/);
  });

  it("outil trop lent → TIMEOUT_MS → FAILED", async () => {
    const tools = makeTools();
    let aborted = false;
    tools.get_account_summary = {
      ...makeTool({ name: "get_account_summary", risk: "read", allowedSkills: ["account_info"] }),
      execute: (_input, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => (aborted = true));
          setTimeout(() => resolve({ ok: true }), 500);
        }),
    };
    const h = makeHarness({ tools, limits: { timeoutMs: 30 } });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.FAILED);
    expect(res.reason).toBe("TimeoutError");
    expect(aborted).toBe(true);
  });

  it("décideur trop lent → traité comme sortie invalide → ESCALATED", async () => {
    const decider = new ScriptedDecider();
    decider.decide = () => new Promise(() => {}) as never;
    const h = makeHarness({ decider, limits: { timeoutMs: 20 } });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("invalid_decision:skill_selection");
  });

  it("module non branché → FAILED avec un message clair", async () => {
    const decider = new ScriptedDecider();
    decider.decide = () => {
      throw new ModuleNotPluggedError("Couche de décision");
    };
    const h = makeHarness({ decider });
    const res = await h.engine.run("Mon solde ?", interactive);
    expect(res.state).toBe(S.FAILED);
    expect(res.error).toMatch(/non branché/);
  });
});
