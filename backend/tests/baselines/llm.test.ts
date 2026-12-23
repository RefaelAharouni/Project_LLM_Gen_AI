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
  ticket: "What is my balance?",
  attempt: 0,
  revision: 0,
  ...extra,
});

describe("LLMBasedDecider: reads the output", () => {
  it("valid JSON → typed decision, confidence, tokens", async () => {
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

  it("JSON with text around it → we take the JSON as it is", async () => {
    const { decider } = scripted('Here it is:\n```json\n{"skill":"loan_request","confidence":0.8}\n```');
    expect((await decider.decide("skill_selection", ctx())).parsed?.skill).toBe("loan_request");
  });

  it.each([
    ["plain text", "I think it is about the account."],
    ["broken JSON", '{"skill":"account_info","confidence":0.9'],
    ["extra comma (no hidden repair)", '{"skill":"account_info","confidence":0.9,}'],
    ["value not in the list", '{"skill":"pizza","confidence":0.9}'],
    ["confidence out of range", '{"skill":"account_info","confidence":92}'],
    ["no confidence: the threshold would not be checked", '{"skill":"account_info"}'],
    ["empty", ""],
  ])("invalid output: %s", async (_label, text) => {
    const { decider } = scripted(text);
    expect(await decider.decide("skill_selection", ctx())).toMatchObject({
      valid: false,
      parsed: null,
      confidence: null,
      rawOutput: text,
      tokensUsed: 120,
    });
  });

  it("if the LLM is down, the error goes to the workflow, which tries again", async () => {
    const llm: LLMClient = { generate: () => Promise.reject(new Error("Cannot reach Ollama")) };
    await expect(new LLMBasedDecider(llm).decide("skill_selection", ctx())).rejects.toThrow("Cannot reach Ollama");
  });
});

describe("LLMBasedDecider: prompts", () => {
  it("skill_selection: gives the 3 skills and out_of_scope", async () => {
    const { decider, prompts } = scripted("{}");
    await decider.decide("skill_selection", ctx());
    for (const s of ["account_info", "loan_request", "card_management", "out_of_scope", "What is my balance?"]) {
      expect(prompts[0]).toContain(s);
    }
  });

  it("tool_authorization: gives the tool, its risk and its input", async () => {
    const { decider, prompts } = scripted('{"decision":"require_human","reason":"sensitive","confidence":0.9}');
    const res = await decider.decide(
      "tool_authorization",
      ctx({ tool: { name: "block_card", risk: "sensitive", input: { cardLast4: "4821" } } }),
    );
    expect(res.parsed?.decision).toBe("require_human");
    for (const s of ["block_card", "sensitive", "4821", "Blocks a bank card that is lost"]) expect(prompts[0]).toContain(s);
  });

  it("response_acceptance: gives the data and the draft", async () => {
    const { decider, prompts } = scripted('{"decision":"accept","confidence":0.9}');
    const res = await decider.decide("response_acceptance", ctx({ toolResult: { balance: 77.5 }, draft: "You have €77.50 left." }));
    expect(res.parsed?.decision).toBe("accept");
    for (const s of ['"balance":77.5', "You have €77.50 left."]) expect(prompts[0]).toContain(s);
  });

  it("on the second try, says that the previous output was invalid", async () => {
    const { decider, prompts } = scripted("{}");
    await decider.decide("skill_selection", ctx({ attempt: 1 }));
    await decider.decide("skill_selection", ctx({ attempt: 0 }));
    expect(prompts[0]).toMatch(/previous answer was invalid/);
    expect(prompts[1]).not.toMatch(/previous answer was invalid/);
  });
});

describe("createBaselineDecider", () => {
  it("gives the baseline of the chosen mode", () => {
    const llm = { generate: () => Promise.reject(new Error("not used")) };
    expect(createBaselineDecider("rule", llm).mode).toBe("rule");
    expect(createBaselineDecider("llm", llm).mode).toBe("llm");
  });
});
