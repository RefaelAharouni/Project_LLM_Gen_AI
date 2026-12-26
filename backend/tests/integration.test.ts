/** Integration tests: we call the API with the real modules, and we simulate failures. */
import { mkdtempSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/api/app.js";
import { createBaselineDecider } from "../src/baselines/index.js";
import { DEFAULT_THRESHOLDS } from "../src/config.js";
import type { Decider, LLMClient, TraceEvent } from "../src/contracts/types.js";
import { StrandsDeciderAdapter, TypedDecider } from "../src/decision/index.js";
import { getSkill } from "../src/skills/index.js";
import { requireCustomer } from "../src/tools/bankData.js";
import { getTool, resetBankData } from "../src/tools/index.js";
import { Tracer } from "../src/tracing/tracer.js";
import { MESSAGES, WorkflowEngine } from "../src/workflow/engine.js";

const newTracesDir = () => mkdtempSync(join(tmpdir(), "tdl-integration-"));

const workingLLM: LLMClient = {
  async generate() {
    return { text: "Your request is done.", latencyMs: 1, inputTokens: 1, outputTokens: 1 };
  },
};

/** The real app. The LLM is always fake, and we use the rules unless a test gives another decider. */
function makeApp(llm: LLMClient, options: { decider?: Decider; tracesDir?: string } = {}) {
  const tracer = new Tracer(options.tracesDir ?? newTracesDir());
  const engine = new WorkflowEngine({
    getDecider: () => options.decider ?? createBaselineDecider("rule", llm),
    llm,
    getTool,
    getSkill,
    tracer,
    limits: { maxSteps: 12, maxRetries: 1, maxRevisions: 1, timeoutMs: 1000, thresholds: { ...DEFAULT_THRESHOLDS } },
  });
  return buildApp({ engine, tracer, defaultMode: "rule" });
}

/** Address of a server that has just stopped: nobody answers there. */
async function stoppedServerUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}`;
}

beforeEach(() => resetBankData());

describe("failures", () => {
  it("the LLM crashes while writing the answer → FAILED, with a safe message", async () => {
    // 1. Prepare: an LLM that always crashes, like Ollama when it is stopped
    const brokenLLM: LLMClient = {
      async generate() {
        throw new Error("connect ECONNREFUSED 127.0.0.1:11434");
      },
    };
    const app = makeApp(brokenLLM);

    // 2. Run: the customer asks for the balance
    const res = await app.inject({ method: "POST", url: "/run", payload: { input: "What is my balance?" } });
    const run = res.json();

    // 3. Check: the run stops, and the customer gets a simple message
    expect(res.statusCode).toBe(200);
    expect(run.state).toBe("FAILED");
    expect(run.response).toBe(MESSAGES.failed);

    // The trace shows that the tool worked and that the LLM failed after it
    const trace = await app.inject({ method: "GET", url: `/traces/${run.traceId}` });
    const types = trace.json().events.map((event: TraceEvent) => event.type);
    expect(types).toContain("tool_result");
    expect(types).not.toContain("llm_call");
    expect(types.slice(-3)).toEqual(["error", "transition", "run_finished"]);
  });

  it("the server restarts during a human approval → the card is not blocked", async () => {
    // 1. Prepare: a request that waits for a human
    const tracesDir = newTracesDir();
    const before = makeApp(workingLLM, { tracesDir });
    const run = (await before.inject({ method: "POST", url: "/run", payload: { input: "I lost my card" } })).json();
    expect(run.state).toBe("PENDING_HUMAN");

    // 2. Run: a new app starts with an empty memory, then the human clicks on Approve
    const after = makeApp(workingLLM, { tracesDir });
    const res = await after.inject({ method: "POST", url: `/run/${run.runId}/resume`, payload: { action: "approve" } });

    // 3. Check: a clear error, and nothing happened to the card
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("run_not_found");
    expect(requireCustomer("CUST-001").cards.map((card) => card.status)).toEqual(["active"]);

    // The trace is on the disk, so we can still see that the request was waiting
    const trace = await after.inject({ method: "GET", url: `/traces/${run.traceId}` });
    const types = trace.json().events.map((event: TraceEvent) => event.type);
    expect(types.at(-1)).toBe("human_pause");
    expect(types).not.toContain("tool_call");
  });

  it("the Strands Decider server is down → one retry, then a human advisor, no tool", async () => {
    // 1. Prepare: the real decider, connected to a server that is stopped
    const adapter = new StrandsDeciderAdapter({ baseUrl: await stoppedServerUrl(), model: "strands-decider" });
    const app = makeApp(workingLLM, { decider: new TypedDecider({ adapter }) });

    // 2. Run
    const res = await app.inject({ method: "POST", url: "/run", payload: { input: "I lost my card", mode: "decider" } });
    const run = res.json();

    // 3. Check: the request goes to an advisor
    expect(res.statusCode).toBe(200);
    expect(run.state).toBe("ESCALATED");
    expect(run.reason).toBe("invalid_decision:skill_selection");
    expect(run.response).toBe(MESSAGES.escalated);

    // The trace shows two tries, both invalid, and no tool
    const trace = await app.inject({ method: "GET", url: `/traces/${run.traceId}` });
    const events: TraceEvent[] = trace.json().events;
    const decisions = events.filter((event) => event.type === "decision");
    expect(decisions.map((event) => event.data?.valid)).toEqual([false, false]);
    expect(events.map((event) => event.type)).not.toContain("tool_call");
  });
});
