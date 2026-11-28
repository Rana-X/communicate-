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
const SUFFIX =
  "st|street|ave|avenue|av|avenida|blvd|boulevard|rd|road|dr|drive|way|ln|lane|ct|court|pl|place|plaza|ter|terrace|hwy|pkwy|cir|calle";
/** Unit after a street: "apt 3", "#12", "unit B", "depto 4". */
const UNIT = String.raw`(?:\s*(?:apt|unit|ste|suite|depto|dpto|#)\.?\s*#?\s*[\p{L}\p{N}-]+)?`;
/**
 * Number first: "123 Main St", "1234 Folsom Way", "55 Shotwell Lane apt 3".
 * R5: no trailing `\.?`, so the sentence period after "St" survives.
 * Not when the number is a wage ("$24 on Mission St") or an hours count ("40 hrs on Valencia St").
 */
const ADDRESS_RE = new RegExp(
  String.raw`(?<![$\d.,])\b\d{1,5}(?!\s*(?:hrs?|hours?|horas?|dollars?|dolares|bucks|an?\s+hour|per)\b)\s+(?:[\p{L}\p{N}'.-]+\s+){0,3}(?:${SUFFIX})\b` +
    UNIT,
  "giu",
);
/** Spanish, number last: "Calle 24 #315", "la calle Mission 2100", "Avenida Central 45". */
const ADDRESS_ES_RE = new RegExp(
  String.raw`\b(?:calle|avenida|av\.?|ave\.?|blvd\.?)\s+(?:[\p{L}\p{N}'.-]+\s+){0,3}#?\d{1,5}\b(?:\s*#\s*\d{1,5}\b)?`,
  "giu",
);

export function redact(text: string): string {
  return text
    .replace(EMAIL_RE, "[email]")
    .replace(URL_RE, (url) => {
      const trailing = URL_TRAILING_PUNCT.exec(url)?.[0] ?? "";
      return `[url]${trailing}`;
    })
    .replace(PHONE_RE, (run) => ((run.match(/\d/g)?.length ?? 0) >= 10 ? "[phone]" : run))
    // English number-first BEFORE Spanish number-last: otherwise "123 Mission Ave apt 4" loses
    // only "Ave apt 4" to the Spanish pattern and leaks the house number and street.
    .replace(ADDRESS_RE, "[address]")
    .replace(ADDRESS_ES_RE, "[address]");
}
