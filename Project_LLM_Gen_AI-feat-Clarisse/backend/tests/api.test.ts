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

  it("POST /run → 200 avec le résultat du run", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "POST", url: "/run", payload: { input: "Quel est mon solde ?" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: S.DONE, mode: "rule", skill: "account_info" });
  });

  it.each([
    ["corps absent", undefined],
    ["input vide", { input: "   " }],
    ["input manquant", { text: "salut" }],
    ["mode inconnu", { input: "salut", mode: "magie" }],
    ["champ en trop", { input: "salut", admin: true }],
    ["input trop long", { input: "a".repeat(2001) }],
  ])("POST /run → 400 (%s)", async (_label, payload) => {
    const { app } = setup();
    const res = await app.inject({ method: "POST", url: "/run", ...(payload !== undefined && { payload }) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("invalid_request");
  });

  it("POST /run → 400 si le JSON est malformé", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/run",
      headers: { "content-type": "application/json" },
      payload: "{pas du json",
    });
    expect(res.statusCode).toBe(400);
  });

  it("POST /run/:runId/resume → 200 (approve d'un outil sensible)", async () => {
    const { app, tools } = setup(cardDecider());
    const run = (await app.inject({ method: "POST", url: "/run", payload: { input: "Bloquez ma carte" } })).json();
    expect(run.state).toBe(S.PENDING_HUMAN);

    const res = await app.inject({ method: "POST", url: `/run/${run.runId}/resume`, payload: { action: "approve" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().state).toBe(S.DONE);
    expect(tools.block_card?.calls).toHaveLength(1);
  });

  it("POST /run/:runId/resume → 400 si l'action est invalide", async () => {
    const { app } = setup(cardDecider());
    const run = (await app.inject({ method: "POST", url: "/run", payload: { input: "Bloquez ma carte" } })).json();
    const res = await app.inject({ method: "POST", url: `/run/${run.runId}/resume`, payload: { action: "valider" } });
    expect(res.statusCode).toBe(400);
  });

  it("POST /run/:runId/resume → 404 si le run est inconnu", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "POST", url: "/run/inconnu/resume", payload: { action: "approve" } });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe("run_not_found");
  });

  it("POST /run/:runId/resume → 409 si le run n'est pas en pause", async () => {
    const { app } = setup();
    const run = (await app.inject({ method: "POST", url: "/run", payload: { input: "Mon solde ?" } })).json();
    expect(run.state).toBe(S.DONE);
    const res = await app.inject({ method: "POST", url: `/run/${run.runId}/resume`, payload: { action: "approve" } });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: "run_not_pending", state: S.DONE });
  });

  it("POST /eval → jamais de pause (outil sensible → ESCALATED)", async () => {
    const { app, tools } = setup(cardDecider());
    const res = await app.inject({
      method: "POST",
      url: "/eval",
      payload: { input: "Bloquez ma carte", mode: "decider", scenarioId: "S-042" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ state: S.ESCALATED, mode: "decider", scenarioId: "S-042" });
    expect(tools.block_card?.calls).toHaveLength(0);
  });

  it("POST /eval → 400 si le corps est invalide", async () => {
    const { app } = setup();
    const res = await app.inject({ method: "POST", url: "/eval", payload: { input: "" } });
    expect(res.statusCode).toBe(400);
  });

  it("GET /traces/:traceId → 200 / 404 / 400", async () => {
    const { app } = setup();
    const run = (await app.inject({ method: "POST", url: "/run", payload: { input: "Mon solde ?" } })).json();

    const found = await app.inject({ method: "GET", url: `/traces/${run.traceId}` });
    expect(found.statusCode).toBe(200);
    expect(found.json().events[0]).toMatchObject({ runId: run.runId, seq: 1, type: "run_started" });

    expect((await app.inject({ method: "GET", url: "/traces/inexistante" })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/traces/..%2F..%2Fetc" })).statusCode).toBe(400);
  });
});
