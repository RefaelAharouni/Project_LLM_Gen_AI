import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { WorkflowState as S } from "../src/contracts/types.js";
import { buildApp } from "../src/api/app.js";
import { ScriptedDecider, ok, makeHarness } from "./fakes/index.js";

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

function setup(decider?: ScriptedDecider) {
  const h = makeHarness(decider ? { decider } : {});
  app = buildApp({ engine: h.engine, tracer: h.tracer, defaultMode: "rule" });
  return { ...h, app };
}

const cardDecider = () =>
  new ScriptedDecider({
    skill_selection: ok({ skill: "card_management" }),
    tool_authorization: ok({ decision: "allow", reason: "ok" }),
  });

describe("API", () => {
  it("GET /health → 200", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "ok", decisionMode: "rule" });
  });

  it("POST /run → 200 with the result of the run", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "POST", url: "/run", payload: { input: "What is my balance?" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: S.DONE, mode: "rule", skill: "account_info" });
  });

  it.each([
    ["no body", undefined],
    ["empty input", { input: "   " }],
    ["missing input", { text: "hello" }],
    ["unknown mode", { input: "hello", mode: "magic" }],
    ["extra field", { input: "hello", admin: true }],
    ["input too long", { input: "a".repeat(2001) }],
  ])("POST /run → 400 (%s)", async (_label, payload) => {
    const { app } = setup();
    const res = await app.inject({ method: "POST", url: "/run", ...(payload !== undefined && { payload }) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_request");
  });

  it("POST /run → 400 if the JSON is broken", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/run",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(res.statusCode).toBe(400);
  });

  it("POST /run/:runId/resume → 200 (approve a sensitive tool)", async () => {
    const { app, tools } = setup(cardDecider());
    const run = (await app.inject({ method: "POST", url: "/run", payload: { input: "Block my card" } })).json();
    expect(run.state).toBe(S.PENDING_HUMAN);

    const res = await app.inject({ method: "POST", url: `/run/${run.runId}/resume`, payload: { action: "approve" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().state).toBe(S.DONE);
    expect(tools.block_card?.calls).toHaveLength(1);
  });

  it("POST /run/:runId/resume → 400 if the action is invalid", async () => {
    const { app } = setup(cardDecider());
    const run = (await app.inject({ method: "POST", url: "/run", payload: { input: "Block my card" } })).json();
    const res = await app.inject({ method: "POST", url: `/run/${run.runId}/resume`, payload: { action: "validate" } });
    expect(res.statusCode).toBe(400);
  });

  it("POST /run/:runId/resume → 404 if the run is unknown", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "POST", url: "/run/unknown/resume", payload: { action: "approve" } });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("run_not_found");
  });

  it("POST /run/:runId/resume → 409 if the run is not paused", async () => {
    const { app } = setup();
    const run = (await app.inject({ method: "POST", url: "/run", payload: { input: "My balance?" } })).json();
    expect(run.state).toBe(S.DONE);
    const res = await app.inject({ method: "POST", url: `/run/${run.runId}/resume`, payload: { action: "approve" } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "run_not_pending", state: S.DONE });
  });

  it("POST /eval → never pauses (sensitive tool → ESCALATED)", async () => {
    const { app, tools } = setup(cardDecider());
    const res = await app.inject({
      method: "POST",
      url: "/eval",
      payload: { input: "Block my card", mode: "decider", scenarioId: "S-042" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: S.ESCALATED, mode: "decider", scenarioId: "S-042" });
    expect(tools.block_card?.calls).toHaveLength(0);
  });

  it("POST /eval → 400 if the body is invalid", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "POST", url: "/eval", payload: { input: "" } });
    expect(res.statusCode).toBe(400);
  });

  it("GET /traces/:traceId → 200 / 404 / 400", async () => {
    const { app } = setup();
    const run = (await app.inject({ method: "POST", url: "/run", payload: { input: "My balance?" } })).json();

    const found = await app.inject({ method: "GET", url: `/traces/${run.traceId}` });
    expect(found.statusCode).toBe(200);
    expect(found.json().events[0]).toMatchObject({ runId: run.runId, seq: 1, type: "run_started" });

    expect((await app.inject({ method: "GET", url: "/traces/missing" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/traces/..%2F..%2Fetc" })).statusCode).toBe(400);
  });
});
