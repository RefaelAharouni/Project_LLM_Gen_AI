import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DecisionMode, TraceEvent, TraceEventType, WorkflowState } from "../contracts/types.js";

/** Allowed trace ids: blocks paths like ../ */
const TRACE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function isValidTraceId(traceId: string): boolean {
  return TRACE_ID_PATTERN.test(traceId);
}

export interface TraceInput {
  runId: string;
  decisionMode: DecisionMode;
  type: TraceEventType;
  from?: WorkflowState;
  to?: WorkflowState;
  data?: Record<string, unknown>;
}

/**
 * Writes one JSON line per event to <dir>/<runId>.jsonl.
 * Writes are synchronous so events stay in order.
 */
export class Tracer {
  private readonly seqByRun = new Map<string, number>();

  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  filePath(runId: string): string {
    if (!isValidTraceId(runId)) throw new Error(`Identifiant de trace invalide : ${runId}`);
    return join(this.dir, `${runId}.jsonl`);
  }

  emit(input: TraceInput): TraceEvent {
    const seq = (this.seqByRun.get(input.runId) ?? 0) + 1;
    this.seqByRun.set(input.runId, seq);
    const event: TraceEvent = {
      runId: input.runId,
      seq,
      timestamp: new Date().toISOString(),
      decisionMode: input.decisionMode,
      type: input.type,
      ...(input.from !== undefined && { from: input.from }),
      ...(input.to !== undefined && { to: input.to }),
      ...(input.data !== undefined && { data: input.data }),
    };
    appendFileSync(this.filePath(input.runId), `${JSON.stringify(event)}\n`, "utf8");
    return event;
  }

  /** Reads a trace back, or returns null if it does not exist. */
  read(traceId: string): TraceEvent[] | null {
    if (!isValidTraceId(traceId)) return null;
    const path = this.filePath(traceId);
    if (!existsSync(path)) return null;
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as TraceEvent);
  }
}
