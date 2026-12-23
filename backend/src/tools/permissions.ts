/**
 * Which skill can use which tool, and the risk of each tool.
 * The workflow (workflow/guards.ts) checks it before each call.
 * "sensitive" means that a human must always approve, even if the decider says yes.
 */
import type { ToolPermission } from "../contracts/types.js";

export const TOOL_NAMES = ["get_account_summary", "simulate_loan", "submit_loan_application", "block_card"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

export const TOOL_PERMISSIONS: Record<ToolName, ToolPermission> = {
  get_account_summary: { risk: "read", allowedSkills: ["account_info"] },
  simulate_loan: { risk: "read", allowedSkills: ["loan_request"] },
  submit_loan_application: { risk: "sensitive", allowedSkills: ["loan_request"] },
  block_card: { risk: "sensitive", allowedSkills: ["card_management"] },
};
