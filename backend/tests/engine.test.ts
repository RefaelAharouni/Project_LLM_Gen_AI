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

describe("normal case", () => {
  it("account_info → read tool → answer accepted → DONE", async () => {
    const h = makeHarness();
    const res = await h.engine.run("What is my balance?", interactive);

    expect(res.state).toBe(S.DONE);
    expect(res.skill).toBe("account_info");
    expect(res.response).toBe("Draft 1");
    expect(h.tools.get_account_summary?.calls).toHaveLength(1);
    expect(h.engine.getRun(res.runId)?.history.map((t) => t.to)).toEqual([
      S.SKILL_DECIDED,
      S.TOOL_AUTH_CHECK,
      S.TOOL_EXECUTED,
      S.RESPONSE_DRAFTED,
      S.DONE,
    ]);
  });

  it("writes a complete JSONL trace", async () => {
    const h = makeHarness();
    const res = await h.engine.run("What is my balance?", interactive);
    expect(existsSync(join(h.tracesDir, `${res.runId}.jsonl`))).toBe(true);

    const events = h.tracer.read(res.traceId) ?? [];
    expect(events[0]?.type).toBe("run_started");
    expect(events.at(-1)?.type).toBe("run_finished");
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events.every((e) => e.decisionMode === "decider")).toBe(true);
    expect(events.filter((e) => e.type === "decision")).toHaveLength(3);
    expect(events.some((e) => e.type === "tool_call")).toBe(true);
  });

  it("revises once then accepts", async () => {
    const decider = new ScriptedDecider({ response_acceptance: [ok({ decision: "revise" }), ok({ decision: "accept" })] });
    const h = makeHarness({ decider });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.DONE);
    expect(res.response).toBe("Draft 2");
    expect(h.llm.prompts[1]).toContain("r1");
  });

  it("escalates after MAX_REVISIONS", async () => {
    const decider = new ScriptedDecider({ response_acceptance: ok({ decision: "revise" }) });
    const h = makeHarness({ decider, limits: { maxRevisions: 1 } });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("max_revisions");
  });

  it("out of scope → ESCALATED", async () => {
    const decider = new ScriptedDecider({ skill_selection: ok({ skill: "out_of_scope" }) });
    const h = makeHarness({ decider });
    const res = await h.engine.run("What is the weather tomorrow?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("out_of_scope");
    expect(res.response).toBe(MESSAGES.escalated);
  });
});

describe("invalid outputs of the decider", () => {
  it("invalid output → 1 retry then ESCALATED, no tool call", async () => {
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

  it("invalid then valid output → the retry is enough", async () => {
    const decider = new ScriptedDecider({ skill_selection: [invalid(), ok({ skill: "account_info" })] });
    const h = makeHarness({ decider });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.DONE);
  });

  it("does not trust valid=true if the schema is not respected", async () => {
    const bogus = { ...ok({ decision: "maybe", reason: "?" }) } as never;
    const decider = new ScriptedDecider({ tool_authorization: bogus });
    const h = makeHarness({ decider });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("invalid_decision:tool_authorization");
    expect(h.tools.get_account_summary?.calls).toHaveLength(0);
  });

  it("decider refuses (deny) → ESCALATED without a tool", async () => {
    const decider = new ScriptedDecider({ tool_authorization: ok({ decision: "deny", reason: "suspect" }) });
    const h = makeHarness({ decider });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(h.tools.get_account_summary?.calls).toHaveLength(0);
  });
});

describe("confidence below the threshold", () => {
  const lowAuth = () =>
    new ScriptedDecider({ tool_authorization: ok({ decision: "allow", reason: "ok" }, 0.5) });

  it("interactive → PENDING_HUMAN (tool_authorization)", async () => {
    const h = makeHarness({ decider: lowAuth() });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.PENDING_HUMAN);
    expect(res.pending?.reason).toBe("low_confidence");
    expect(res.pending?.subject).toBe("tool");
    expect(h.tools.get_account_summary?.calls).toHaveLength(0);
  });

  it("batch → ESCALATED (tool_authorization)", async () => {
    const h = makeHarness({ decider: lowAuth() });
    const res = await h.engine.run("My balance?", batch);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("low_confidence:tool_authorization");
  });

  it("interactive → PENDING_HUMAN (response_acceptance), approve sends the draft", async () => {
    const decider = new ScriptedDecider({ response_acceptance: ok({ decision: "accept" }, 0.3) });
    const h = makeHarness({ decider });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.PENDING_HUMAN);
    expect(res.pending?.subject).toBe("response");

    const resumed = await h.engine.resume(res.runId, "approve");
    expect(resumed.state).toBe(S.DONE);
    expect(resumed.response).toBe("Draft 1");
  });

  it("unsure skill choice → ESCALATED (no pause possible from RECEIVED)", async () => {
    const decider = new ScriptedDecider({ skill_selection: ok({ skill: "account_info" }, 0.2) });
    const h = makeHarness({ decider });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("low_confidence:skill_selection");
  });

  it("uses the configured thresholds", async () => {
    const decider = new ScriptedDecider({ tool_authorization: ok({ decision: "allow", reason: "ok" }, 0.5) });
    const h = makeHarness({
      decider,
      limits: { thresholds: { skill_selection: 0.1, tool_authorization: 0.4, response_acceptance: 0.1 } },
    });
    expect((await h.engine.run("My balance?", interactive)).state).toBe(S.DONE);
  });
});

describe("loan_request: tool chosen from the request", () => {
  const loanDecider = () =>
    new ScriptedDecider({
      skill_selection: ok({ skill: "loan_request" }),
      tool_authorization: ok({ decision: "allow", reason: "loan request" }),
    });

  it("simulation → simulate_loan runs → DONE", async () => {
    const h = makeHarness({ decider: loanDecider() });
    const res = await h.engine.run("I would like to simulate a loan of €10,000", interactive);

    expect(res.state).toBe(S.DONE);
    expect(res.toolName).toBe("simulate_loan");
    expect(h.tools.simulate_loan?.calls).toHaveLength(1);
    expect(h.tools.submit_loan_application?.calls).toHaveLength(0);
  });

  it("request sent → submit_loan_application → human pause, nothing runs", async () => {
    const h = makeHarness({ decider: loanDecider() });
    const res = await h.engine.run("Send my loan request", interactive);

    expect(res.state).toBe(S.PENDING_HUMAN);
    expect(res.pending).toMatchObject({ reason: "sensitive_tool", toolName: "submit_loan_application" });
    expect(h.tools.submit_loan_application?.calls).toHaveLength(0);
    expect(h.tools.simulate_loan?.calls).toHaveLength(0);
  });

  it("selectTool returns undefined → direct answer without a tool", async () => {
    const h = makeHarness({ decider: loanDecider() });
    h.skills.loan_request.selectTool = () => undefined;
    const res = await h.engine.run("What is a fixed rate?", interactive);

    expect(res.state).toBe(S.DONE);
    expect(res.toolName).toBeUndefined();
    expect(Object.values(h.tools).every((t) => t.calls.length === 0)).toBe(true);
  });
});

describe("sensitive tool and human pause", () => {
  const cardDecider = () =>
    new ScriptedDecider({
      skill_selection: ok({ skill: "card_management" }),
      tool_authorization: ok({ decision: "allow", reason: "the customer asks for it" }, 0.99),
    });

  it("sensitive tool → always pauses, even if the decider says allow", async () => {
    const h = makeHarness({ decider: cardDecider() });
    const res = await h.engine.run("Block my card, I lost it", interactive);
    expect(res.state).toBe(S.PENDING_HUMAN);
    expect(res.pending).toMatchObject({ reason: "sensitive_tool", toolName: "block_card", subject: "tool" });
    expect(res.response).toBe(MESSAGES.pending);
    expect(h.tools.block_card?.calls).toHaveLength(0);
    expect(h.engine.store.listPending().map((r) => r.runId)).toEqual([res.runId]);
  });

  it("sensitive tool in batch → ESCALATED, never pauses", async () => {
    const h = makeHarness({ decider: cardDecider() });
    const res = await h.engine.run("Block my card", batch);
    expect(res.state).toBe(S.ESCALATED);
    expect(h.tools.block_card?.calls).toHaveLength(0);
  });

  it("/resume approve → the tool runs then DONE", async () => {
    const h = makeHarness({ decider: cardDecider() });
    const paused = await h.engine.run("Block my card", interactive);
    const res = await h.engine.resume(paused.runId, "approve", "customer checked by phone");

    expect(res.state).toBe(S.DONE);
    expect(h.tools.block_card?.calls).toEqual([{ customerId: "CUST-001" }]);
    expect(res.pending).toBeUndefined();
    const types = (h.tracer.read(res.traceId) ?? []).map((e) => e.type);
    expect(types).toContain("human_pause");
    expect(types).toContain("human_resume");
  });

  it("/resume reject → DONE without running the tool", async () => {
    const h = makeHarness({ decider: cardDecider() });
    const paused = await h.engine.run("Block my card", interactive);
    const res = await h.engine.resume(paused.runId, "reject");
    expect(res.state).toBe(S.DONE);
    expect(res.response).toBe(MESSAGES.rejected);
    expect(h.tools.block_card?.calls).toHaveLength(0);
  });

  it("/resume escalate → ESCALATED", async () => {
    const h = makeHarness({ decider: cardDecider() });
    const paused = await h.engine.run("Block my card", interactive);
    expect((await h.engine.resume(paused.runId, "escalate")).state).toBe(S.ESCALATED);
  });

  it("require_human on a read tool → PENDING_HUMAN", async () => {
    const decider = new ScriptedDecider({ tool_authorization: ok({ decision: "require_human", reason: "doubt" }) });
    const h = makeHarness({ decider });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.pending?.reason).toBe("require_human");
  });

  it("refuses to resume a run that is unknown or not paused", async () => {
    const h = makeHarness({ decider: cardDecider() });
    await expect(h.engine.resume("unknown", "approve")).rejects.toBeInstanceOf(RunNotFoundError);

    const paused = await h.engine.run("Block my card", interactive);
    await h.engine.resume(paused.runId, "approve");
    await expect(h.engine.resume(paused.runId, "approve")).rejects.toBeInstanceOf(RunConflictError);
    expect(h.tools.block_card?.calls).toHaveLength(1);
  });

  it("two /resume at the same time run the tool only once", async () => {
    const h = makeHarness({ decider: cardDecider() });
    const paused = await h.engine.run("Block my card", interactive);
    const results = await Promise.allSettled([
      h.engine.resume(paused.runId, "approve"),
      h.engine.resume(paused.runId, "approve"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(h.tools.block_card?.calls).toHaveLength(1);
  });
});

describe("guards", () => {
  it("MAX_STEPS reached → FAILED", async () => {
    const decider = new ScriptedDecider({ response_acceptance: ok({ decision: "revise" }) });
    const h = makeHarness({ decider, limits: { maxSteps: 6, maxRevisions: 100 } });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.FAILED);
    expect(res.reason).toBe("max_steps");
    expect(res.response).toBe(MESSAGES.failed);
    expect(res.steps).toBe(7); // 6 steps + the move to FAILED
  });

  it("permission broken → ESCALATED without running the tool", async () => {
    const tools = makeTools();
    tools.block_card = makeTool({ name: "block_card", risk: "sensitive", allowedSkills: ["account_info"] });
    const decider = new ScriptedDecider({ skill_selection: ok({ skill: "card_management" }) });
    const h = makeHarness({ decider, tools });
    const res = await h.engine.run("Block my card", interactive);

    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("permission_denied");
    expect(tools.block_card.calls).toHaveLength(0);
    expect(decider.callsFor("tool_authorization")).toBe(0);
    const types = (h.tracer.read(res.traceId) ?? []).map((e) => e.type);
    expect(types).toContain("guard_violation");
  });

  it("unknown tool → ESCALATED", async () => {
    const tools = makeTools();
    delete (tools as Record<string, unknown>).get_account_summary;
    const h = makeHarness({ tools });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("permission_denied");
  });

  it("invalid tool input (Zod) → ESCALATED", async () => {
    const h = makeHarness();
    h.skills.account_info.buildToolInput = () => ({ customerId: "" });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("invalid_tool_input");
    expect(h.tools.get_account_summary?.calls).toHaveLength(0);
  });

  it("invalid tool output (Zod) → FAILED", async () => {
    const tools = makeTools();
    tools.get_account_summary = {
      ...makeTool({ name: "get_account_summary", risk: "read", allowedSkills: ["account_info"] }),
      outputSchema: z.object({ balance: z.number() }),
    };
    const h = makeHarness({ tools });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.FAILED);
    expect(res.error).toMatch(/Invalid output of the tool get_account_summary/);
  });

  it("tool too slow → TIMEOUT_MS → FAILED", async () => {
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
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.FAILED);
    expect(res.reason).toBe("TimeoutError");
    expect(aborted).toBe(true);
  });

  it("decider too slow → counts as an invalid output → ESCALATED", async () => {
    const decider = new ScriptedDecider();
    decider.decide = () => new Promise(() => {}) as never;
    const h = makeHarness({ decider, limits: { timeoutMs: 20 } });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.ESCALATED);
    expect(res.reason).toBe("invalid_decision:skill_selection");
  });

  it("module not plugged in → FAILED with a clear message", async () => {
    const decider = new ScriptedDecider();
    decider.decide = () => {
      throw new ModuleNotPluggedError("Decision layer");
    };
    const h = makeHarness({ decider });
    const res = await h.engine.run("My balance?", interactive);
    expect(res.state).toBe(S.FAILED);
    expect(res.error).toMatch(/not plugged in/);
  });
});
