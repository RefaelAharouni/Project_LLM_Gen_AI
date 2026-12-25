/** Reads the information in the customer's message with simple rules, without the LLM. */

const DIGITS = String.raw`(?:\d{1,3}(?:,\d{3})+|\d{1,3}(?: \d{3})+|\d+)`;
/** "€10,000" or "EUR 10000". We skip "10,000 € 48 months", because there the € is for the number before it. */
const CURRENCY_FIRST = new RegExp(
  String.raw`(?<!\d ?k? ?)(?:€|\beur(?:os?)?\b) ?(${DIGITS}(?:[.,]\d{1,2})?(?: ?k\b)?)(?![.,]?\d)`,
  "g",
);

/** Lower case, with normal spaces and apostrophes, and the currency always after the number ("€10,000" → "10,000 €"). */
export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/\s+/g, " ")
    .replace(CURRENCY_FIRST, "$1 €")
    .trim();
}

const NUMBER = String.raw`(?<![\d.,])(${DIGITS})(?:\.(\d{1,2}))?(?: ?(k)\b)?`;
const CURRENCY = String.raw` ?(?:€|euros?\b|eur\b)`;
/** To be sure that the number is not a duration or the start of a longer number. */
const NOT_DURATION = String.raw`(?![.,]?\d|[ -]?(?:months?|years?|monthly|instal?lments?)\b| ?%)`;

function toAmount(match: RegExpMatchArray): number {
  const [, whole = "", decimals = "0", thousands] = match;
  return Number(`${whole.replace(/[ ,]/g, "")}.${decimals}`) * (thousands ? 1000 : 1);
}

/**
 * Amount of the loan, or undefined if we are not sure.
 * We look for "a loan of X" or "a X loan" first, because the message can have other amounts like a salary.
 */
export function parseLoanAmount(ticket: string): number | undefined {
  const text = normalize(ticket);
  const attached =
    text.match(new RegExp(String.raw`\b(?:loans?|credits?|borrow\w*)(?: (?:application|request))?(?: (?:of|for))? ${NUMBER}(?:${CURRENCY}|${NOT_DURATION})`)) ??
    text.match(new RegExp(String.raw`${NUMBER}(?:${CURRENCY}|(?<=k)) (?:\w+ )?(?:loan|credit)\b`));
  if (attached) return toAmount(attached);
  const amounts = new Set([...text.matchAll(new RegExp(`${NUMBER}${CURRENCY}`, "g"))].map(toAmount));
  return amounts.size === 1 ? [...amounts][0] : undefined;
}

/** Duration in months, or undefined if we are not sure. */
export function parseDurationMonths(ticket: string): number | undefined {
  const matches = normalize(ticket).matchAll(/\b(\d{1,3})[ -]?(months?|years?|(?:monthly )?payments?|instal?lments?)\b/g);
  const months = new Set([...matches].map(([, n, unit]) => Number(n) * (unit?.startsWith("y") ? 12 : 1)));
  return months.size === 1 ? [...months][0] : undefined;
}

/** Last 4 digits of the card, only if the message really talks about a card number. */
export function parseCardLast4(ticket: string): string | undefined {
  const text = normalize(ticket);
  return text.match(/\b(?:ending|ends) (?:in|with) (?:the digits )?(\d{4})\b/)?.[1]
    ?? text.match(/\bcards?(?: (?:number|no\.?))? ?(\d{4})\b/)?.[1];
}

/** Looks for the pattern after removing the phrases that say the opposite. */
export function matches(text: string, pattern: RegExp, cancelledBy: RegExp): boolean {
  return pattern.test(text.replace(cancelledBy, " "));
}

const SUBMIT_VERBS = "(?:send|submit|forward|apply|take out)";
const SUBMIT = new RegExp(
  [
    String.raw`\b(?:send|submit|forward|apply)\b`,
    String.raw`\btake out (?:a|the|this|my) (?:\w+ )?(?:loan|credit)\b`,
    String.raw`\b(?:make|start|launch|validate|confirm) (?:a|my|the) (?:loan |credit )?(?:application|request)\b`,
    String.raw`\bi(?:'ll| will) take (?:the|this|your) (?:loan|credit)\b`,
  ].join("|"),
);
const NOT_SUBMIT = new RegExp(
  [
    // Negation: "without sending", "don't want to send", "before submitting".
    String.raw`\b(?:without|not|never|before|\w+n't)(?: \w+){0,3}? ${SUBMIT_VERBS}\b`,
    // Just a question: "how do I submit", "did you send", "if I apply".
    String.raw`\b(?:(?:how|did) (?:\w+ ){1,3}?|if i )${SUBMIT_VERBS}\b`,
    // The customer wants us to send something else: "send me a simulation".
    String.raw`\bsend(?: me)?(?: (?:a|an|the|some))? (?:simulation|information|documentation|brochure)s?\b`,
  ].join("|"),
  "g",
);

/** Does the customer want to send a request, and not only a simulation? */
export function wantsLoanSubmission(ticket: string): boolean {
  return matches(normalize(ticket), SUBMIT, NOT_SUBMIT);
}

type BlockReason = "lost" | "stolen" | "fraud" | "other";

const STOLEN = /\b(?:stolen|stole|steal|theft|robbed|snatched)\b/;

const OPERATIONS = "(?:purchase|payment|operation|debit|transaction|withdrawal)s?";
const NOT_BY_ME = "(?:not|never|\\w+n't) (?:make|made|authori[sz]ed?|recogni[sz]e)";
const FRAUD = new RegExp(
  [
    String.raw`\b(?:fraud|hack|scam)`,
    String.raw`\bwithout (?:my|our) knowledge\b`,
    // "purchases that I did not make", "an unknown payment"
    String.raw`\b${OPERATIONS}\b.{0,40}\b(?:${NOT_BY_ME}|unknown|suspicious)\b`,
    String.raw`\b(?:${NOT_BY_ME}|unknown|suspicious)\b.{0,30}\b${OPERATIONS}\b`,
    // "someone is using my card", but not "I use my card"
    String.raw`\b(?:someone|somebody|he|she|they)(?: else)? (?:is using|uses|used|has used|took|has taken) (?:my|the) (?:\w+ )?card\b`,
  ].join("|"),
);

const LOST =
  /\blost\b|\bloss\b|\bmisplaced\b|\bdisappeared\b|\bmissing\b|\bswallowed\b|\b(?:can't|cannot|can not|couldn't) find\b|\b(?:not|haven't) found\b|\b(?:not|don't) know where\b/;
const NOT_LOST = /\b(?:not|never|\w+n't) (?:yet )?lost\b|\b(?:lost|can't find|cannot find) (?:my|the) (?:\w+ )?(?:pin|code|password)\b/g;

// "blocked" and "unblock" are not in the list, because they do not ask to block the card.
const BLOCK_VERBS = "(?:block|deactivate|disable|suspend|freeze|cancel)";
const BLOCK = new RegExp(String.raw`\b(?:block|deactivate|disable|suspend|freeze)\b|\bcancel (?:my|the|this) (?:\w+ )?card\b|\bout of service\b`);
// "Do not block my card", "Why did you block my card?"
const NOT_BLOCK = new RegExp(
  String.raw`\b(?:do not|don't|never|without)(?: want to)? ${BLOCK_VERBS}\b|\bdid (?:\w+ ){1,2}?${BLOCK_VERBS}\b`,
  "g",
);

/**
 * Why the card must be blocked, or undefined if the customer does not ask for it.
 * It is not a problem if we are too careful, because a human approves every block.
 */
export function parseBlockReason(ticket: string): BlockReason | undefined {
  const text = normalize(ticket);
  // "I found my card": it is not lost anymore.
  if (/\bi(?:'ve| have)?(?: just| finally)? found (?:it|(?:my|the) (?:\w+ )?card)\b/.test(text)) return undefined;
  if (STOLEN.test(text)) return "stolen";
  if (FRAUD.test(text)) return "fraud";
  if (matches(text, LOST, NOT_LOST)) return "lost";
  return matches(text, BLOCK, NOT_BLOCK) ? "other" : undefined;
}
