import { describe, expect, it } from "vitest";
import type { DecisionContext, LLMClient } from "../../src/contracts/types.js";
import { LLMBasedDecider, createBaselineDecider } from "../../src/baselines/index.js";

/** Fake LLM that always gives the same text and keeps the prompts. */
function scripted(text: string) {
  const prompts: string[] = [];
  const llm: LLMClient = {
    async generate(prompt) {
      prompts.push(prompt);
      return { text, latencyMs: 12, inputTokens: 100, outputTokens: 20 };
    },
  };
  return { decider: new LLMBasedDecider(llm), prompts };
}

const ctx = (extra: Partial<DecisionContext> = {}): DecisionContext => ({
  runId: "r1",
  ticket: "Quel est mon solde ?",
  attempt: 0,
  revision: 0,
  ...extra,
});

describe("LLMBasedDecider : lecture de la sortie", () => {
  it("JSON conforme → décision typée, confiance, tokens", async () => {
    const { decider } = scripted('{"skill":"account_info","confidence":0.92}');
    expect(await decider.decide("skill_selection", ctx())).toEqual({
      rawOutput: '{"skill":"account_info","confidence":0.92}',
      parsed: { skill: "account_info", confidence: 0.92 },
      confidence: 0.92,
      valid: true,
      decisionSource: "llm",
      latencyMs: 12,
      tokensUsed: 120,
    });
  });

  it("JSON entouré de texte → extrait tel quel", async () => {
    const { decider } = scripted('Voici :\n```json\n{"skill":"loan_request","confidence":0.8}\n```');
    expect((await decider.decide("skill_selection", ctx())).parsed?.skill).toBe("loan_request");
  });

  it.each([
    ["texte libre", "Je pense que c'est le compte."],
    ["JSON cassé", '{"skill":"account_info","confidence":0.9'],
    ["virgule en trop (pas de réparation cachée)", '{"skill":"account_info","confidence":0.9,}'],
    ["valeur hors liste", '{"skill":"pizza","confidence":0.9}'],
    ["confiance hors bornes", '{"skill":"account_info","confidence":92}'],
    ["confiance absente : elle contournerait le seuil", '{"skill":"account_info"}'],
    ["vide", ""],
  ])("sortie invalide : %s", async (_label, text) => {
    const { decider } = scripted(text);
    expect(await decider.decide("skill_selection", ctx())).toMatchObject({
      valid: false,
      parsed: null,
      confidence: null,
      rawOutput: text,
      tokensUsed: 120,
    });
  });

  it("une panne du LLM remonte au workflow, qui gère le nouvel essai", async () => {
    const llm: LLMClient = { generate: () => Promise.reject(new Error("Ollama injoignable")) };
    await expect(new LLMBasedDecider(llm).decide("skill_selection", ctx())).rejects.toThrow("Ollama injoignable");
  });
});

describe("LLMBasedDecider : prompts", () => {
  it("skill_selection : propose les 3 skills et out_of_scope", async () => {
    const { decider, prompts } = scripted("{}");
    await decider.decide("skill_selection", ctx());
    for (const s of ["account_info", "loan_request", "card_management", "out_of_scope", "Quel est mon solde ?"]) {
      expect(prompts[0]).toContain(s);
    }
  });

  it("tool_authorization : donne l'outil, son risque et son entrée", async () => {
    const { decider, prompts } = scripted('{"decision":"require_human","reason":"sensible","confidence":0.9}');
    const res = await decider.decide(
      "tool_authorization",
      ctx({ tool: { name: "block_card", risk: "sensitive", input: { cardLast4: "4821" } } }),
    );
    expect(res.parsed?.decision).toBe("require_human");
    for (const s of ["block_card", "sensitive", "4821", "Bloque une carte bancaire perdue"]) expect(prompts[0]).toContain(s);
  });

  it("response_acceptance : donne les données et le brouillon", async () => {
    const { decider, prompts } = scripted('{"decision":"accept","confidence":0.9}');
    const res = await decider.decide("response_acceptance", ctx({ toolResult: { balance: 77.5 }, draft: "Il reste 77,50 €." }));
    expect(res.parsed?.decision).toBe("accept");
    for (const s of ["77.5", "Il reste 77,50 €."]) expect(prompts[0]).toContain(s);
  });

  it("au second essai, rappelle que la sortie précédente était invalide", async () => {
    const { decider, prompts } = scripted("{}");
    await decider.decide("skill_selection", ctx({ attempt: 1 }));
    await decider.decide("skill_selection", ctx({ attempt: 0 }));
    expect(prompts[0]).toMatch(/réponse précédente était invalide/);
    expect(prompts[1]).not.toMatch(/réponse précédente était invalide/);
  });
});

describe("createBaselineDecider", () => {
  it("donne la baseline du mode demandé", () => {
    const llm = { generate: () => Promise.reject(new Error("inutile")) };
    expect(createBaselineDecider("rule", llm).mode).toBe("rule");
    expect(createBaselineDecider("llm", llm).mode).toBe("llm");
  });
});
