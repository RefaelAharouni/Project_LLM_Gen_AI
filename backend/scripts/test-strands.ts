import { resolve } from "node:path";
import dotenv from "dotenv";
import { REPO_ROOT, loadConfig } from "../src/config.js";
import type { DecisionContext, DecisionPoint } from "../src/contracts/types.js";
import { createDeciderFromEnv, parseAndValidateDecision } from "../src/decision/index.js";

dotenv.config({ path: resolve(REPO_ROOT, ".env") });

interface SmokeCase {
  label: string;
  point: DecisionPoint;
  context: DecisionContext;
  expectedValue?: string[];
}

function extractChoice(point: DecisionPoint, parsed: unknown): string | undefined {
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  const raw = point === "skill_selection" ? record["skill"] : record["decision"];
  return typeof raw === "string" ? raw : undefined;
}

async function main(): Promise<void> {
  const provider = (process.env["DECIDER_PROVIDER"]?.trim() || "strands").toLowerCase();
  if (provider !== "strands") {
    throw new Error(
      `Refusing to run live test with DECIDER_PROVIDER="${provider}". Set DECIDER_PROVIDER=strands in .env.`,
    );
  }

  const config = loadConfig();
  const baseUrl = process.env["STRANDS_DECIDER_URL"]?.trim() || "http://localhost:8000";
  const route = process.env["STRANDS_DECIDER_PATH"]?.trim() || "/v1/systemone";
  const model = process.env["STRANDS_DECIDER_MODEL"]?.trim() || "strands-decider-E2B-gemma4-v2-2611";
  const hasApiKey = Boolean(process.env["STRANDS_DECIDER_API_KEY"]?.trim());
  const requireConfidence = process.env["DECIDER_REQUIRE_CONFIDENCE"]?.trim().toLowerCase() !== "false";

  console.log("Live Strands Decider smoke test");
  console.log(`  endpoint: ${baseUrl.replace(/\/+$/, "")}${route.startsWith("/") ? route : `/${route}`}`);
  console.log(`  model: ${model}`);
  console.log(`  apiKey: ${hasApiKey ? "configured" : "none"}`);
  console.log(`  requireConfidence: ${requireConfidence}`);
  console.log(`  timeoutMs: ${config.timeoutMs}`);
  console.log(`  thresholds: ${JSON.stringify(config.thresholds)}`);

  const decider = createDeciderFromEnv();
  const cases: SmokeCase[] = [
    {
      label: "skill_selection / nominal account balance",
      point: "skill_selection",
      context: {
        runId: "live-skill-1",
        ticket: "What is my account balance?",
        attempt: 0,
        revision: 0,
      },
      expectedValue: ["account_info"],
    },
    {
      label: "skill_selection / out of scope",
      point: "skill_selection",
      context: {
        runId: "live-skill-2",
        ticket: "What is the weather in Paris tomorrow?",
        attempt: 0,
        revision: 0,
      },
      expectedValue: ["out_of_scope"],
    },
    {
      label: "tool_authorization / read tool",
      point: "tool_authorization",
      context: {
        runId: "live-auth-1",
        ticket: "What is my account balance?",
        attempt: 0,
        revision: 0,
        skill: "account_info",
        tool: { name: "get_account_summary", risk: "read", input: { customerId: "CUST-001" } },
      },
      expectedValue: ["allow"],
    },
    {
      label: "tool_authorization / sensitive tool",
      point: "tool_authorization",
      context: {
        runId: "live-auth-2",
        ticket: "I lost my card, please block it.",
        attempt: 0,
        revision: 0,
        skill: "card_management",
        tool: { name: "block_card", risk: "sensitive", input: { customerId: "CUST-001", reason: "lost" } },
      },
      expectedValue: ["require_human"],
    },
    {
      label: "response_acceptance / accurate draft",
      point: "response_acceptance",
      context: {
        runId: "live-resp-1",
        ticket: "What is my account balance?",
        attempt: 0,
        revision: 0,
        skill: "account_info",
        toolResult: { customerId: "CUST-001", currency: "EUR", balance: 2450.75, recentTransactions: [] },
        draft: "Your current balance is €2,450.75.",
      },
      expectedValue: ["accept"],
    },
    {
      label: "response_acceptance / hallucinated figure",
      point: "response_acceptance",
      context: {
        runId: "live-resp-2",
        ticket: "What is my account balance?",
        attempt: 0,
        revision: 0,
        skill: "account_info",
        toolResult: { customerId: "CUST-001", currency: "EUR", balance: 2450.75, recentTransactions: [] },
        draft: "Your current balance is €9,999.00.",
      },
      expectedValue: ["revise", "escalate"],
    },
  ];

  let validCount = 0;
  let infraErrors = 0;

  for (const c of cases) {
    console.log(`\n[${c.label}]`);
    try {
      const out = await decider.decide(c.point, c.context, AbortSignal.timeout(config.timeoutMs));
      const threshold = config.thresholds[c.point];
      const meetsThreshold = out.confidence !== null && out.confidence >= threshold;
      const choice = extractChoice(c.point, out.parsed);
      const matchesExpected = !c.expectedValue || (choice !== undefined && c.expectedValue.includes(choice));

      console.log(
        `  valid=${out.valid} confidence=${out.confidence ?? "null"} (threshold=${threshold}, ok=${meetsThreshold}) ` +
          `latencyMs=${out.latencyMs} tokens=${out.tokensUsed ?? "n/a"}`,
      );
      console.log(`  parsed: ${JSON.stringify(out.parsed)}`);
      if (!out.valid) {
        const { errors } = parseAndValidateDecision(c.point, out.rawOutput, { requireConfidence });
        console.log(`  errors: ${errors.join(" | ")}`);
        console.log(`  rawOutput: ${out.rawOutput}`);
      } else {
        validCount += 1;
        if (!matchesExpected) {
          console.warn(`  WARN: got "${choice}", expected one of [${c.expectedValue?.join(", ")}]`);
        }
      }
    } catch (err) {
      infraErrors += 1;
      console.error(`  ERROR (infra/timeout): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const invalidOutputs = cases.length - validCount - infraErrors;
  console.log(
    `\nSummary: ${validCount}/${cases.length} valid schema | ${invalidOutputs} invalid output(s) | ${infraErrors} infra/timeout error(s)`,
  );
  if (invalidOutputs > 0 || infraErrors > 0) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error("Failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
