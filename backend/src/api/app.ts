import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import { z } from "zod";
import { DECISION_MODES, HUMAN_ACTIONS, type DecisionMode } from "../contracts/types.js";
import type { Tracer } from "../tracing/tracer.js";
import { isValidTraceId } from "../tracing/tracer.js";
import { RunConflictError, RunNotFoundError, type WorkflowEngine } from "../workflow/engine.js";

const MAX_INPUT_LENGTH = 2000;

const runBodySchema = z
  .object({
    input: z.string().trim().min(1, "input ne doit pas être vide").max(MAX_INPUT_LENGTH),
    mode: z.enum(DECISION_MODES).optional(),
  })
  .strict();

const evalBodySchema = runBodySchema
  .extend({ scenarioId: z.string().min(1).max(200).optional() })
  .strict();

const resumeBodySchema = z
  .object({
    action: z.enum(HUMAN_ACTIONS),
    comment: z.string().max(1000).optional(),
  })
  .strict();

const runIdParamsSchema = z.object({ runId: z.string().min(1).max(128) });
const traceIdParamsSchema = z.object({ traceId: z.string().min(1).max(128) });

export interface AppOptions {
  engine: WorkflowEngine;
  tracer: Tracer;
  defaultMode: DecisionMode;
  /** Which modules are plugged in, shown by /health. */
  modules?: Record<string, boolean>;
  logger?: boolean;
}

function badRequest(reply: FastifyReply, error: z.ZodError) {
  return reply.code(400).send({
    error: "invalid_request",
    details: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  });
}

export function buildApp(options: AppOptions): FastifyInstance {
  const { engine, tracer, defaultMode } = options;
  const app = Fastify({ logger: options.logger ?? false, bodyLimit: 64 * 1024 });

  // Bad or missing JSON body: same 400 format.
  app.setErrorHandler((err, _req, reply) => {
    const e = err as { statusCode?: number; message?: string };
    const status = e.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      return reply.code(status).send({ error: "invalid_request", details: [{ path: "", message: e.message ?? "" }] });
    }
    app.log.error(err);
    return reply.code(500).send({ error: "internal_error" });
  });

  app.get("/health", async () => ({
    status: "ok",
    decisionMode: defaultMode,
    modules: options.modules ?? {},
    pendingRuns: engine.store.listPending().length,
  }));

  app.post("/run", async (req, reply) => {
    const body = runBodySchema.safeParse(req.body);
    if (!body.success) return badRequest(reply, body.error);
    return engine.run(body.data.input, { mode: body.data.mode ?? defaultMode, interactive: true });
  });

  app.post("/run/:runId/resume", async (req, reply) => {
    const params = runIdParamsSchema.safeParse(req.params);
    if (!params.success) return badRequest(reply, params.error);
    const body = resumeBodySchema.safeParse(req.body);
    if (!body.success) return badRequest(reply, body.error);
    try {
      return await engine.resume(params.data.runId, body.data.action, body.data.comment);
    } catch (err) {
      if (err instanceof RunNotFoundError) return reply.code(404).send({ error: "run_not_found", message: err.message });
      if (err instanceof RunConflictError) {
        return reply.code(409).send({ error: "run_not_pending", message: err.message, state: err.state });
      }
      throw err;
    }
  });

  // Batch mode for evaluation: never pauses (escalates instead).
  app.post("/eval", async (req, reply) => {
    const body = evalBodySchema.safeParse(req.body);
    if (!body.success) return badRequest(reply, body.error);
    const result = await engine.run(body.data.input, { mode: body.data.mode ?? defaultMode, interactive: false });
    return { ...result, ...(body.data.scenarioId !== undefined && { scenarioId: body.data.scenarioId }) };
  });

  app.get("/traces/:traceId", async (req, reply) => {
    const params = traceIdParamsSchema.safeParse(req.params);
    if (!params.success) return badRequest(reply, params.error);
    const { traceId } = params.data;
    if (!isValidTraceId(traceId)) {
      return reply.code(400).send({ error: "invalid_request", details: [{ path: "traceId", message: "format invalide" }] });
    }
    const events = tracer.read(traceId);
    if (!events) return reply.code(404).send({ error: "trace_not_found", message: `Trace introuvable : ${traceId}` });
    return { traceId, events };
  });

  return app;
}
