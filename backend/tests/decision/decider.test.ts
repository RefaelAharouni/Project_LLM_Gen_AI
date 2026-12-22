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

  it("turns an adapter error into an invalid outcome without crashing", async () => {
    const failingAdapter: DecisionModelAdapter = {
      modelId: "broken",
      async call() {
        throw new Error("Connection refused");
      },
    };
    const decider = new TypedDecider({ adapter: failingAdapter });
    const out = await decider.decide("skill_selection", baseCtx);
    expect(out.valid).toBe(false);
    expect(out.parsed).toBeNull();
    expect(out.rawOutput).toContain("Connection refused");
  });
});

describe("StrandsDeciderAdapter", () => {
  it("sends the expected payload and unwraps the JSON envelope", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          output: { skill: "card_management", confidence: 0.89 },
          usage: { total_tokens: 24 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const adapter = new StrandsDeciderAdapter({
      baseUrl: "http://localhost:8000",
      path: "/decide",
      model: "strands-decider",
    });

    const controller = new AbortController();
    const res = await adapter.call(
      "skill_selection",
      { ...baseCtx, ticket: "I lost my card" },
      controller.signal,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://localhost:8000/decide");
    expect(init?.method).toBe("POST");
    expect(init?.signal).toBe(controller.signal);

    const sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(sentBody["decision_point"]).toBe("skill_selection");
    expect(sentBody["choices"]).toEqual(["account_info", "loan_request", "card_management", "out_of_scope"]);
    expect(sentBody["instruction"]).toContain("account_info");
    expect((sentBody["context"] as Record<string, unknown>)["attempt"]).toBe(0);

    expect(res.tokensUsed).toBe(24);
    expect(JSON.parse(res.rawOutput)).toEqual({
      skill: "card_management",
      confidence: 0.89,
    });
  });

  it("throws a clear error on HTTP 500", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(new Response("boom", { status: 500 })),
    );

    const adapter = new StrandsDeciderAdapter({
      baseUrl: "http://localhost:8000",
      model: "strands-decider",
    });

    await expect(adapter.call("skill_selection", baseCtx)).rejects.toThrow(/HTTP 500/);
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
