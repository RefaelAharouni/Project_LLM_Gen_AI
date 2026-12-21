import { WorkflowState, type RunState } from "../contracts/types.js";

/**
 * Keeps runs in memory (lost when the server restarts).
 * Paused runs wait here until /resume.
 */
export class RunStore {
  private readonly runs = new Map<string, RunState>();

  save(run: RunState): void {
    this.runs.set(run.runId, run);
  }

  get(runId: string): RunState | undefined {
    return this.runs.get(runId);
  }

  has(runId: string): boolean {
    return this.runs.has(runId);
  }

  /** Runs waiting for a human. */
  listPending(): RunState[] {
    return [...this.runs.values()].filter((r) => r.state === WorkflowState.PENDING_HUMAN);
  }

  get size(): number {
    return this.runs.size;
  }

  clear(): void {
    this.runs.clear();
  }
}
