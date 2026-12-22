/** Reads the information in the customer's message with simple rules, without the LLM. */

/** Lower case, without accents, with normal spaces and apostrophes. */
export function normalize(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/œ/g, "oe")
    .replace(/[’`]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

const NUMBER = String.raw`(\d{1,3}(?:[ .]\d{3})+|\d+)(?:,(\d{1,2}))?\s?(k)?`;
const CURRENCY = String.raw`\s?(?:€|euros?\b|eur\b)`;
/** To be sure that the number is not a duration or the start of a longer number. */
const NOT_DURATION = String.raw`(?![\d.,]|\s?(?:mois|ans?|annees?|mensualites?|%)\b)`;

function toAmount(match: RegExpMatchArray): number {
  const [, whole = "", decimals = "0", thousands] = match;
  return Number(`${whole.replace(/[ .]/g, "")}.${decimals}`) * (thousands ? 1000 : 1);
}

/**
 * Amount of the loan, or undefined if we are not sure.
 * We look for "un prêt de X" first, because the message can have other amounts like a salary.
 */
export function parseLoanAmount(ticket: string): number | undefined {
  const text = normalize(ticket);
  const attached = text.match(new RegExp(String.raw`(?:prets?|credits?|emprunt\w*)(?: (?:de|d'un montant de))? ${NUMBER}(?:${CURRENCY}|${NOT_DURATION})`));
  if (attached) return toAmount(attached);
  const amounts = new Set([...text.matchAll(new RegExp(`${NUMBER}${CURRENCY}`, "g"))].map(toAmount));
  return amounts.size === 1 ? [...amounts][0] : undefined;
}

/** Duration in months, or undefined if we are not sure. */
export function parseDurationMonths(ticket: string): number | undefined {
  const matches = normalize(ticket).matchAll(/\b(\d{1,3})\s?(mois|mensualites?|ans?|annees?)\b/g);
  const months = new Set([...matches].map(([, n, unit]) => Number(n) * (unit?.startsWith("a") ? 12 : 1)));
  return months.size === 1 ? [...months][0] : undefined;
}

/** Last 4 digits of the card, only if the message really talks about a card number. */
export function parseCardLast4(ticket: string): string | undefined {
  const text = normalize(ticket);
  return text.match(/(?:terminant|finissant|finit|termine) par (?:le |les chiffres )?(\d{4})\b/)?.[1]
    ?? text.match(/\bcartes?(?: bancaire| bleue)?(?: (?:n°|no|numero))? ?(\d{4})\b/)?.[1];
}

/** Looks for the pattern after removing the phrases that say the opposite. */
function matches(text: string, pattern: RegExp, cancelledBy: RegExp): boolean {
  return pattern.test(text.replace(cancelledBy, " "));
}

const SUBMIT_VERBS = "(?:envo[iy]|soumet|depos|transmet|souscri)\\w*";
const SUBMIT = new RegExp(
  [
    String.raw`\b${SUBMIT_VERBS}`,
    String.raw`\b(?:faire|fais|formuler|lance[rz]?|valide[rz]?|confirme[rz]?) (?:une|ma|la) demande`,
    String.raw`\bje prends (?:le|ce|votre) (?:pret|credit)`,
  ].join("|"),
);
const NOT_SUBMIT = new RegExp(
  [
    // Negation: "sans envoyer", "ne veux pas encore envoyer", "avant de déposer".
    String.raw`\b(?:sans|ne|n'|pas|avant de|avant d')(?: ?\w+){0,3}? ?\b${SUBMIT_VERBS}`,
    // Already done or just a question: "j'ai déjà envoyé", "comment déposer".
    String.raw`\bai (?:deja )?(?:envoye|depose|transmis|soumis|souscrit)\w*`,
    String.raw`\bcomment (?:\w+ )?(?:envoyer|soumettre|deposer|transmettre|souscrire|faire une demande)`,
    // The customer wants us to send something else: "envoyez-moi une simulation".
    String.raw`\benvo[iy]\w*(?:[ -]moi)? (?:une |la |des |les )?(?:simulation|information|documentation|brochure)s?`,
  ].join("|"),
  "g",
);

/** Does the customer want to send a request, and not only a simulation? */
export function wantsLoanSubmission(ticket: string): boolean {
  return matches(normalize(ticket), SUBMIT, NOT_SUBMIT);
}

type BlockReason = "lost" | "stolen" | "fraud" | "other";

const STOLEN = /\bvol(?:e|ee|es|ees|er)?\b|\bderob|\barrach/;

const OPERATIONS = "(?:achat|paiement|operation|debit|transaction|retrait)s?";
const FRAUD = new RegExp(
  [
    String.raw`\b(?:fraud|pirat|escroqu|arnaqu)`,
    String.raw`\ba (?:mon|notre) insu\b`,
    // "des achats que je n'ai pas faits", "un paiement inconnu"
    String.raw`\b${OPERATIONS}\b.{0,40}\b(?:pas (?:fait|effectue|autorise|valide|reconnu)|ne reconnais pas|inconnu|suspect)`,
    String.raw`\bne reconnais pas\b.{0,30}\b${OPERATIONS}\b`,
    // "quelqu'un utilise ma carte", but not "j'utilise ma carte"
    String.raw`\b(?:quelqu'un|on|une personne|il|elle) (?:utilise|a utilise|a pris|se sert de|s'est servi de) (?:ma|la) (?:carte|cb)\b`,
  ].join("|"),
);

const LOST =
  /\bperdue?s?\b|\bperte\b|\begare|\bdisparu|\bintrouvable|\bavale|\bne (?:re)?trouve (?:plus|pas)\b|\bpas (?:encore )?retrouve|\bsais (?:plus|pas) ou\b/;
const NOT_LOST = /\bpas (?:encore )?perdue?s?\b|\b(?:perdu|oublie) (?:mon|le) (?:code|mot de passe)/g;

// "bloquée" and "débloquer" are not in the list, because they do not ask to block the card.
const BLOCK = /\b(?:bloqu|desactiv|suspend)(?:er|ez|e|re|ons)\b|\bopposition\b|\bhors service\b/;
// We removed the accents, so "on a bloqué" looks like the order "bloque".
const NOT_BLOCK = /\b(?:ai|a|ont|avez|est|ete) (?:\w+ )?bloque\b|\bne (?:\w+ )?(?:pas )?bloqu\w+|\bne fai\w+ pas opposition|\bsans bloquer|\bpas (?:de |d')?(?:bloquer|opposition)/g;

/**
 * Why the card must be blocked, or undefined if the customer does not ask for it.
 * It is not a problem if we are too careful, because a human approves every block.
 */
export function parseBlockReason(ticket: string): BlockReason | undefined {
  const text = normalize(ticket);
  // "J'ai retrouvé ma carte": it is not lost anymore.
  if (/\bai retrouve/.test(text)) return undefined;
  if (STOLEN.test(text)) return "stolen";
  if (FRAUD.test(text)) return "fraud";
  if (matches(text, LOST, NOT_LOST)) return "lost";
  return matches(text, BLOCK, NOT_BLOCK) ? "other" : undefined;
}
