/** Checks the answer before we send it: is it complete, and does it match the result of the tool? */
import type { DecisionContext } from "../contracts/types.js";
import { normalize } from "../skills/text.js";

const MIN_LENGTH = 20;
const MAX_LENGTH = 1200;

/** Amounts in € and rates in % in a text. */
function figures(text: string): number[] {
  const pattern = /(?<![\d.,])(\d{1,3}(?:[ .]\d{3})+|\d+)(?:[.,](\d{1,2}))?\s?(?:€|euros?\b|eur\b|%)/g;
  return [...normalize(text).matchAll(pattern)].map(([, whole = "", decimals = "0"]) =>
    Number(`${whole.replace(/[ .]/g, "")}.${decimals}`),
  );
}

/** All the numbers in the result of the tool, without their sign. */
function numbersIn(value: unknown): number[] {
  if (typeof value === "number") return [Math.abs(value)];
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(numbersIn);
  return [];
}

/** Does the answer ask for a secret? ("never share your code" is fine) */
function asksForSecret(text: string): boolean {
  return text
    .split(/[.!?]/)
    .some(
      (sentence) =>
        /\b(?:communiqu|donn|indiqu|envoy|saisi|fourni|transmet)\w*\b.{0,40}\b(?:code (?:secret|pin|confidentiel)|mot de passe|cryptogramme|numero (?:complet )?de (?:votre|la) carte)/.test(sentence) &&
        !/\bderniers chiffres\b/.test(sentence) &&
        !/\b(?:ne|jamais)\b/.test(sentence),
    );
}

export function findResponseIssues({ ticket, toolResult, draft = "" }: DecisionContext): string[] {
  const issues: string[] = [];
  const trimmed = draft.trim();
  const text = normalize(draft);
  const status = (toolResult as { status?: unknown } | undefined)?.status;

  if (trimmed.length < MIN_LENGTH) issues.push("trop_courte");
  if (trimmed.length > MAX_LENGTH) issues.push("trop_longue");
  if (trimmed !== "" && !/[.!?»)]$/.test(trimmed)) issues.push("phrase_incomplete");

  const known = new Set([...numbersIn(toolResult), ...figures(ticket)]);
  const unknown = figures(draft).filter((n) => !known.has(n));
  if (unknown.length > 0) issues.push(`chiffres_non_justifies: ${unknown.join(", ")}`);

  const saysBlocked = /(?<!n')\b(?:a|est) (?:bien |desormais |maintenant |deja )?(?:ete )?(?:bien )?bloquee/.test(text);
  if (saysBlocked && status !== "blocked" && status !== "already_blocked") issues.push("blocage_annonce_a_tort");
  if (/\b(?:pret|credit|demande)\b.{0,30}\b(?:a ete|est) (?:bien )?(?:accorde|accepte|approuve)/.test(text)) {
    issues.push("accord_annonce_a_tort");
  }
  const saysSent = /\b(?:a l'etude|en cours d'etude)\b|\bdemande\b.{0,30}(?<!n')\ba (?:bien )?ete (?:bien )?(?:envoyee|transmise|enregistree)/.test(text);
  if (saysSent && status !== "submitted" && status !== "already_submitted") issues.push("envoi_annonce_a_tort");
  if (asksForSecret(text)) issues.push("demande_un_secret");
  return issues;
}
