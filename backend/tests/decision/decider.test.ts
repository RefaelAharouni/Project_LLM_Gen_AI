import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowState as S, type DecisionContext } from "../../src/contracts/types.js";
import { DEFAULT_THRESHOLDS } from "../../src/config.js";
import {
  MockDeciderAdapter,
  StrandsDeciderAdapter,
  TypedDecider,
  createDeciderFromEnv,
  getDecider,
  resetDeciderRegistry,
  type DecisionModelAdapter,
} from "../../src/decision/index.js";
import { Tracer } from "../../src/tracing/tracer.js";
import { WorkflowEngine } from "../../src/workflow/engine.js";
import { ModuleNotPluggedError } from "../../src/workflow/guards.js";
import { FakeLLM, makeSkills, makeTools } from "../fakes/index.js";

const baseCtx: DecisionContext = {
  runId: "run-1",
  ticket: "What is my account balance?",
  attempt: 0,
  revision: 0,
};

function staticAdapter(rawOutput: string, tokensUsed?: number): DecisionModelAdapter {
  return {
    modelId: "stub-decider",
    async call() {
      return { rawOutput, ...(tokensUsed !== undefined && { tokensUsed }) };
    },
  };
}

function makeRealEngine(decider: TypedDecider) {
  const tools = makeTools();
  const skills = makeSkills();
  const tracesDir = mkdtempSync(join(tmpdir(), "tdl-p2-"));
  const tracer = new Tracer(tracesDir);
  const engine = new WorkflowEngine({
    getDecider: () => decider,
    llm: new FakeLLM(),
    getTool: (name) => tools[name],
    getSkill: (name) => skills[name],
    tracer,
    limits: {
      maxSteps: 12,
      maxRetries: 1,
      maxRevisions: 1,
      timeoutMs: 2000,
      thresholds: { ...DEFAULT_THRESHOLDS },
    },
  });
  return { engine, tools, tracer };
}

afterEach(() => {
  resetDeciderRegistry();
  vi.unstubAllGlobals();
});

describe("TypedDecider (validation and the 3 decision points)", () => {
  it("validates a nominal skill_selection", async () => {
    const decider = new TypedDecider({
      adapter: staticAdapter(JSON.stringify({ skill: "account_info", confidence: 0.92 }), 18),
    });

    const out = await decider.decide("skill_selection", baseCtx);
    expect(out.valid).toBe(true);
    expect(out.parsed).toEqual({ skill: "account_info", confidence: 0.92 });
    expect(out.confidence).toBe(0.92);
    expect(out.decisionSource).toBe("decider");
    expect(out.tokensUsed).toBe(18);
  });

  it("validates nominal tool_authorization and response_acceptance", async () => {
    const auth = new TypedDecider({
      adapter: staticAdapter(
        JSON.stringify({ decision: "require_human", reason: "high amount", confidence: 0.84 }),
      ),
    });
    const authOut = await auth.decide("tool_authorization", {
      ...baseCtx,
      skill: "loan_request",
      tool: { name: "submit_loan_application", risk: "sensitive", input: { customerId: "CUST-001" } },
    });
    expect(authOut.valid).toBe(true);
    expect(authOut.parsed?.decision).toBe("require_human");

    const acc = new TypedDecider({
      adapter: staticAdapter(JSON.stringify({ decision: "accept", confidence: 0.91 })),
    });
    const accOut = await acc.decide("response_acceptance", {
      ...baseCtx,
      skill: "account_info",
      draft: "Your balance is EUR 1,200.",
    });
    expect(accOut.valid).toBe(true);
    expect(accOut.parsed?.decision).toBe("accept");
  });

  it.each([
    ["non-JSON text", "pizza"],
    ["skill outside enum", JSON.stringify({ skill: "pizza", confidence: 0.99 })],
    ["confidence > 1", JSON.stringify({ skill: "account_info", confidence: 1.5 })],
    ["missing confidence", JSON.stringify({ skill: "account_info" })],
  ])("honestly rejects an invalid output (%s)", async (_label, raw) => {
    const decider = new TypedDecider({ adapter: staticAdapter(raw) });
    const out = await decider.decide("skill_selection", baseCtx);
    expect(out.valid).toBe(false);
    expect(out.parsed).toBeNull();
    expect(out.confidence).toBeNull();
    expect(out.rawOutput).toBe(raw);
  });

  it("lets adapter error propagate to the workflow (tracked separately from invalid JSON)", async () => {
    const failingAdapter: DecisionModelAdapter = {
      modelId: "broken",
      async call() { throw new Error("Connection refused"); },
    };
    const decider = new TypedDecider({ adapter: failingAdapter });
    await expect(decider.decide("skill_selection", baseCtx)).rejects.toThrow("Connection refused");
  });
});

describe("StrandsDeciderAdapter", () => {
  it("sends the System One payload and unwraps a ChoiceAnswer envelope", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "strands-decider-E2B-gemma4-v2-2611",
          answers: {
            skill_selection: {
              type: "choice",
              choice: "card_management",
              probabilities: {
                card_management: 0.89,
                account_info: 0.05,
                loan_request: 0.03,
                out_of_scope: 0.03,
              },
              confidence: 0.89,
            },
          },
          usage: { input_tokens: 179, output_tokens: 1 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const adapter = new StrandsDeciderAdapter({
      baseUrl: "http://localhost:8000",
      path: "/v1/systemone",
      model: "strands-decider-E2B-gemma4-v2-2611",
    });

    const controller = new AbortController();
    const res = await adapter.call(
      "skill_selection",
      { ...baseCtx, ticket: "I lost my card" },
      controller.signal,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://localhost:8000/v1/systemone");
    expect(init?.method).toBe("POST");
    expect(init?.signal).toBe(controller.signal);

    const sentBody = JSON.parse(String(init?.body)) as {
      model?: string;
      state: Record<string, unknown>;
      questions: Record<
        string,
        { type: string; instructions: string; criteria: Record<string, string | null> }
      >;
    };
    expect(sentBody.model).toBeUndefined();
    expect(sentBody.state).toEqual({ ticket: "I lost my card" });
    expect(sentBody.questions["skill_selection"]?.type).toBe("choice");
    expect(Object.keys(sentBody.questions["skill_selection"]?.criteria ?? {})).toEqual([
      "account_info",
      "loan_request",
      "card_management",
      "out_of_scope",
    ]);
    expect(sentBody.questions["skill_selection"]?.instructions).toBeTruthy();

    expect(res.tokensUsed).toBe(180);
    expect(JSON.parse(res.rawOutput)).toEqual({
      skill: "card_management",
      confidence: 0.89,
    });
  });

  it("normalizes trailing slash / empty path, defaults modelId, and sends Bearer apiKey", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "strands-decider-E2B-gemma4-v2-2611",
          answers: {
            skill_selection: {
              type: "choice",
              choice: "account_info",
              probabilities: { account_info: 0.9 },
              confidence: 0.9,
            },
          },
          usage: { input_tokens: 100, output_tokens: 1 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const adapter = new StrandsDeciderAdapter({
      baseUrl: "http://localhost:8000/",
      path: "",
      model: "",
      apiKey: "secret-key",
    });
    await adapter.call("skill_selection", baseCtx);

    expect(adapter.modelId).toBe("strands-decider-E2B-gemma4-v2-2611");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://localhost:8000/v1/systemone");
    expect((init?.headers as Record<string, string>)["Authorization"]).toBe("Bearer secret-key");
  });

  it("normalizes tool_authorization and response_acceptance ChoiceAnswer payloads", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model: "strands-decider-E2B-gemma4-v2-2611",
            answers: {
              tool_authorization: {
                type: "choice",
                choice: "allow",
                probabilities: { allow: 0.97, require_human: 0.02, deny: 0.01 },
                confidence: 0.95,
              },
            },
            usage: { input_tokens: 240, output_tokens: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model: "strands-decider-E2B-gemma4-v2-2611",
            answers: {
              response_acceptance: {
                type: "choice",
                choice: "accept",
                probabilities: { accept: 0.91, revise: 0.06, escalate: 0.03 },
                confidence: 0.91,
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            model: "strands-decider-E2B-gemma4-v2-2611",
            answers: {
              tool_authorization: {
                type: "choice",
                choice: "deny",
                probabilities: {},
                confidence: 0.94,
              },
            },
            usage: { input_tokens: 20, output_tokens: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const decider = new TypedDecider({
      adapter: new StrandsDeciderAdapter({
        baseUrl: "http://localhost:8000",
        model: "strands-decider-E2B-gemma4-v2-2611",
      }),
    });
    const auth = await decider.decide("tool_authorization", {
      ...baseCtx,
      skill: "account_info",
      tool: { name: "get_account_summary", risk: "read", input: { customerId: "CUST-001" } },
    });
    expect(auth.valid).toBe(true);
    expect(auth.parsed).toEqual({
      decision: "allow",
      reason: 'System One decision "allow" (confidence=0.950, p=0.970)',
      confidence: 0.95,
    });
    expect(auth.tokensUsed).toBe(241);

    const acc = await decider.decide("response_acceptance", {
      ...baseCtx,
      skill: "account_info",
      draft: "Your balance is EUR 2,450.75.",
    });
    expect(acc.valid).toBe(true);
    expect(acc.parsed).toEqual({ decision: "accept", confidence: 0.91 });
    expect(acc.tokensUsed).toBeUndefined();

    const denied = await decider.decide("tool_authorization", {
      ...baseCtx,
      skill: "account_info",
      tool: { name: "get_account_summary", risk: "read", input: { customerId: "CUST-001" } },
    });
    expect(denied.valid).toBe(true);
    expect(denied.parsed).toEqual({
      decision: "deny",
      reason: 'System One decision "deny" (confidence=0.940)',
      confidence: 0.94,
    });
    expect(denied.tokensUsed).toBe(21);
  });

  it("rejects a System One response whose answer type is not choice", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            model: "strands-decider-E2B-gemma4-v2-2611",
            answers: { skill_selection: { type: "noul", noul: 0.9 } },
            usage: { input_tokens: 12, output_tokens: 0 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    const decider = new TypedDecider({
      adapter: new StrandsDeciderAdapter({
        baseUrl: "http://localhost:8000",
        model: "strands-decider-E2B-gemma4-v2-2611",
      }),
    });
    const out = await decider.decide("skill_selection", baseCtx);
    expect(out.valid).toBe(false);
    expect(out.parsed).toBeNull();
  });

  it("throws a clear error on HTTP 500", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(new Response("boom", { status: 500 })),
    );

    const adapter = new StrandsDeciderAdapter({
      baseUrl: "http://localhost:8000",
      model: "strands-decider-E2B-gemma4-v2-2611",
    });

    await expect(adapter.call("skill_selection", baseCtx)).rejects.toThrow(/HTTP 500/);
  });
});

describe("createDeciderFromEnv", () => {
  it("rejects an unknown DECIDER_PROVIDER", () => {
    expect(() => createDeciderFromEnv({ DECIDER_PROVIDER: "strand" })).toThrow(/Unknown DECIDER_PROVIDER/);
  });

  it("falls back to default URL and /v1/systemone path when env values are empty", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          model: "strands-decider-E2B-gemma4-v2-2611",
          answers: {
            skill_selection: {
              type: "choice",
              choice: "account_info",
              probabilities: { account_info: 0.9 },
              confidence: 0.9,
            },
          },
          usage: { input_tokens: 100, output_tokens: 1 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const decider = createDeciderFromEnv({
      DECIDER_PROVIDER: "strands",
      STRANDS_DECIDER_URL: "",
      STRANDS_DECIDER_PATH: "",
      STRANDS_DECIDER_MODEL: "",
    });
    const out = await decider.decide("skill_selection", baseCtx);

    expect(out.valid).toBe(true);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://localhost:8000/v1/systemone");
    expect((JSON.parse(String(init?.body)) as Record<string, unknown>)["model"]).toBeUndefined();
  });
});

describe("getDecider & WorkflowEngine integration (P1)", () => {
  it("provides a Decider for 'decider' and throws ModuleNotPluggedError for missing baselines", () => {
    expect(getDecider("decider").mode).toBe("decider");
    expect(() => getDecider("rule")).toThrow(ModuleNotPluggedError);
    expect(() => getDecider("llm")).toThrow(ModuleNotPluggedError);
  });

  it("account_info nominal -> DONE with MockDeciderAdapter", async () => {
    const { engine, tools } = makeRealEngine(new TypedDecider({ adapter: new MockDeciderAdapter() }));
    const res = await engine.run("What is my balance?", { mode: "decider", interactive: true });
    expect(res.state).toBe(S.DONE);
    expect(res.skill).toBe("account_info");
    expect(tools.get_account_summary?.calls).toHaveLength(1);
  });

  it("card_management sensitive -> PENDING_HUMAN even when the decider votes allow", async () => {
    const { engine, tools } = makeRealEngine(new TypedDecider({ adapter: new MockDeciderAdapter() }));
    const res = await engine.run("Block my stolen card", { mode: "decider", interactive: true });
    expect(res.state).toBe(S.PENDING_HUMAN);
    expect(res.pending?.reason).toBe("sensitive_tool");
    expect(tools.block_card?.calls).toHaveLength(0);
  });

  it("repeated invalid output -> single retry then ESCALATED without tool execution", async () => {
    const { engine, tools } = makeRealEngine(new TypedDecider({ adapter: staticAdapter("pizza") }));
    const res = await engine.run("What is my balance?", { mode: "decider", interactive: true });
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("invalid_decision:skill_selection");
    expect(Object.values(tools).every((t) => t.calls.length === 0)).toBe(true);
  });
});
