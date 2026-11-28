/**
 * Strip phones, emails, URLs and street addresses from reply text before it reaches the LLM.
 * Names cannot be removed reliably (employer and coworker names are the answer), so the real
 * guarantee is: we never ADD identity. No stored name, phone, cohort or id goes in the prompt.
 * Wages ("$24", "24.50") are kept: they are the answer. See docs/design.md §6.
 */

const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"']+/gi;
const URL_TRAILING_PUNCT = /[.,;:!?)\]]+$/;
/** Candidate phone run; only counted as a phone if it holds >= 10 digits. */
const PHONE_RE = /[+()\d][\d\s().-]{8,}\d/g;
/** R5: no trailing `\.?`, so the sentence period after "St" survives. */
const ADDRESS_RE = /\b\d{1,5}\s+(?:\w+\s){0,3}(?:st|street|ave|avenue|blvd|rd|road|dr|drive|calle|ave\.)\b/gi;

export function redact(text: string): string {
  return text
    .replace(EMAIL_RE, "[email]")
    .replace(URL_RE, (url) => {
      const trailing = URL_TRAILING_PUNCT.exec(url)?.[0] ?? "";
      return `[url]${trailing}`;
    })
    .replace(PHONE_RE, (run) => ((run.match(/\d/g)?.length ?? 0) >= 10 ? "[phone]" : run))
    .replace(ADDRESS_RE, "[address]");
}
