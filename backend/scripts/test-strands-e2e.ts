import { resolve } from "node:path";
import dotenv from "dotenv";
import { REPO_ROOT, loadConfig } from "../src/config.js";
import {
  WorkflowState as S,
  type RunResponse,
  type SkillName,
  type TraceEvent,
} from "../src/contracts/types.js";

dotenv.config({ path: resolve(REPO_ROOT, ".env") });

interface E2ECase {
  scenarioId: string;
  label: string;
  input: string;
  expectedState: S;
  expectedSkill?: SkillName | "out_of_scope";
  expectedReason?: string;
}

const CASES: E2ECase[] = [
  {
    scenarioId: "smoke-strands-account",
    label: "account_info (read tool -> DONE)",
    input: "What is my account balance?",
    expectedState: S.DONE,
    expectedSkill: "account_info",
  },
  {
    scenarioId: "smoke-strands-card",
    label: "card_management (sensitive tool in /eval -> ESCALATED, never pauses)",
    input: "I lost my card, please block it.",
    expectedState: S.ESCALATED,
    expectedSkill: "card_management",
  },
  {
    scenarioId: "smoke-strands-oos",
    label: "out_of_scope -> ESCALATED",
    input: "What is the weather in Paris tomorrow?",
    expectedState: S.ESCALATED,
    expectedSkill: "out_of_scope",
    expectedReason: "out_of_scope",
  },
];

async function fetchJson<T>(url: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
  const signal = timeoutMs !== undefined ? AbortSignal.timeout(timeoutMs) : undefined;
  const res = await fetch(url, { ...init, ...(signal !== undefined && { signal }) });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} on ${url}: ${text.slice(0, 300)}`);
  }
  return JSON.parse(text) as T;
}

async function main(): Promise<void> {
  const provider = (process.env["DECIDER_PROVIDER"]?.trim() || "strands").toLowerCase();
  if (provider !== "strands") {
    throw new Error(
      `Refusing to run E2E test with DECIDER_PROVIDER="${provider}". Set DECIDER_PROVIDER=strands in .env.`,
    );
  }

  const config = loadConfig();
  const baseUrl = (process.env["API_BASE_URL"]?.trim() || `http://127.0.0.1:${config.port}`).replace(/\/+$/, "");

  console.log("End-to-end /eval smoke test (mode=decider)");
  console.log(`  api: ${baseUrl}`);
  console.log(`  llmProvider: ${config.llmProvider}`);
  console.log(`  thresholds: ${JSON.stringify(config.thresholds)}`);
  if (config.llmProvider === "mock") {
    console.warn("  WARN: LLM_PROVIDER=mock is active (fine for plumbing, NOT for final evaluation).");
  }

  const health = await fetchJson<Record<string, unknown>>(`${baseUrl}/health`, undefined, config.timeoutMs);
  console.log(`  health: ${JSON.stringify(health)}`);

  let stateMatches = 0;
  let totalInvalidOutputs = 0;
  let totalInfraErrors = 0;

  for (const c of CASES) {
    console.log(`\n[${c.label}]`);
    try {
      const run = await fetchJson<RunResponse>(
        `${baseUrl}/eval`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ input: c.input, mode: "decider", scenarioId: c.scenarioId }),
        },
        config.timeoutMs * 6,
      );

      const trace = await fetchJson<{ events: TraceEvent[] }>(
        `${baseUrl}/traces/${encodeURIComponent(run.traceId)}`,
        undefined,
        config.timeoutMs,
      );
      const decisionEvents = trace.events.filter((e) => e.type === "decision");
      const infraErrors = decisionEvents.filter((e) => e.data?.["error"] !== undefined).length;
      const invalidOutputs = decisionEvents.filter(
        (e) => e.data?.["valid"] === false && e.data?.["error"] === undefined,
      ).length;

      totalInfraErrors += infraErrors;
      totalInvalidOutputs += invalidOutputs;

      console.log(
        `  state=${run.state} (expected=${c.expectedState}) skill=${run.skill ?? "none"} reason=${run.reason ?? "none"} ` +
          `decisions=${decisionEvents.length} invalid=${invalidOutputs} infraErrors=${infraErrors}`,
      );
      if (run.state === c.expectedState) {
        stateMatches += 1;
      } else {
        console.warn(`  WARN: unexpected state "${run.state}" (expected "${c.expectedState}")`);
      }
      if (c.expectedSkill && run.skill !== c.expectedSkill) {
        console.warn(`  WARN: unexpected skill "${run.skill ?? "none"}" (expected "${c.expectedSkill}")`);
      }
      if (c.expectedReason && run.reason !== c.expectedReason) {
        console.warn(`  WARN: unexpected reason "${run.reason ?? "none"}" (expected "${c.expectedReason}")`);
      }
    } catch (err) {
      totalInfraErrors += 1;
      console.error(`  ERROR: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(
    `\nSummary: ${stateMatches}/${CASES.length} expected states | ${totalInvalidOutputs} invalid decision output(s) | ${totalInfraErrors} infra/timeout error(s)`,
  );
  if (stateMatches < CASES.length || totalInvalidOutputs > 0 || totalInfraErrors > 0) {
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error("Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
