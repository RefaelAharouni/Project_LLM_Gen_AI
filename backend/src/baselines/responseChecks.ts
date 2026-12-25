/** Checks the answer before we send it: is it complete, and does it match the result of the tool? */
import type { DecisionContext } from "../contracts/types.js";
import { matches, normalize } from "../skills/text.js";

const MIN_LENGTH = 20;
const MAX_LENGTH = 1200;

/** Amounts in € and rates in % in a text. */
function figures(text: string): number[] {
  const pattern = /(?<![\d.,])(\d{1,3}(?:[ ,]\d{3})+|\d+)(?:[.,](\d{1,2}))?\s?(?:€|euros?\b|eur\b|%)/g;
  return [...normalize(text).matchAll(pattern)].map(([, whole = "", decimals = "0"]) =>
    Number(`${whole.replace(/[ ,]/g, "")}.${decimals}`),
  );
}

/** All the numbers in the result of the tool, without their sign. */
function numbersIn(value: unknown): number[] {
  if (typeof value === "number") return [Math.abs(value)];
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(numbersIn);
  return [];
}

/** Does the answer ask for a secret? ("never share your PIN" is fine) */
function asksForSecret(text: string): boolean {
  return text
    .split(/[.!?]/)
    .some(
      (sentence) =>
        /\b(?:give|tell|send|share|provide|enter|type|confirm)\b.{0,40}\b(?:pin|(?:secret|security) code|password|cvv|card number|number of (?:your|the) card)\b/.test(sentence) &&
        !/\blast (?:4|four) digits\b/.test(sentence) &&
        !/\b(?:not|never|\w+n't)\b/.test(sentence),
    );
}

// "is blocked", "has now been blocked", "I have blocked"
const ADVERB = "(?:now |already |just |successfully )?";
const DONE = `\\b(?:(?:is|was|has|have) ${ADVERB}(?:been )?${ADVERB}|(?:i|we)(?:'ve)? ${ADVERB})`;

const BLOCKED = new RegExp(`${DONE}blocked\\b`);
const NOT_BLOCKED = /\b(?:no|none of your) (?:\w+ )?cards? (?:is|was|has|have) (?:\w+ )?(?:been )?blocked\b/g;
const ACCEPTED = new RegExp(`\\b(?:loan|credit|application|request)\\b.{0,30}${DONE}(?:granted|accepted|approved)\\b`);
const SENT = new RegExp(
  `\\bunder review\\b|\\bbeing reviewed\\b|\\b(?:application|request)\\b.{0,30}${DONE}(?:sent|submitted|saved)\\b|${DONE}(?:sent|submitted) your\\b`,
);
const NOT_SENT = /\bno (?:\w+ )?(?:application|request) (?:is|was|has) (?:\w+ )?(?:been )?(?:sent|submitted|saved)\b/g;

export function findResponseIssues({ ticket, toolResult, draft = "" }: DecisionContext): string[] {
  const issues: string[] = [];
  const trimmed = draft.trim();
  const text = normalize(draft);
  const status = (toolResult as { status?: unknown } | undefined)?.status;

  if (trimmed.length < MIN_LENGTH) issues.push("too_short");
  if (trimmed.length > MAX_LENGTH) issues.push("too_long");
  if (trimmed !== "" && !/[.!?"”)]$/.test(trimmed)) issues.push("unfinished_sentence");

  const known = new Set([...numbersIn(toolResult), ...figures(ticket)]);
  const unknown = figures(draft).filter((n) => !known.has(n));
  if (unknown.length > 0) issues.push(`unknown_figures: ${unknown.join(", ")}`);

  if (matches(text, BLOCKED, NOT_BLOCKED) && status !== "blocked" && status !== "already_blocked") issues.push("says_blocked_but_is_not");
  if (ACCEPTED.test(text)) issues.push("says_accepted_but_is_not");
  if (matches(text, SENT, NOT_SENT) && status !== "submitted" && status !== "already_submitted") issues.push("says_sent_but_is_not");
  if (asksForSecret(text)) issues.push("asks_for_a_secret");
  return issues;
}
