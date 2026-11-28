/**
 * Regex fast-path, runs before any LLM call. Match the WHOLE normalized message only:
 * "BAJA" alone = opt out, but "me dieron de baja" = "I was let go" and must reach the LLM.
 * STOP set: STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, ALTO, BAJA, PARAR, CANCELAR.
 * START set (re-subscribe): START, UNSTOP, EMPEZAR, VOLVER. HELP set: HELP, INFO, AYUDA.
 * Keywords match when ANY single line is exactly the keyword (merged bubbles: "ok\nSTOP").
 * Crisis phrases are the one SUBSTRING check (any state, after the whole-message keywords).
 * "1/2/3" and sí/no are only meaningful in the state that asked for them (state-aware).
 * See docs/design.md §6.
 */
import type { Event, State } from "../fsm/states.js";

const STOP = new Set(["stop", "stopall", "unsubscribe", "cancel", "end", "quit", "alto", "baja", "parar", "cancelar"]);
const START = new Set(["start", "unstop", "empezar", "volver"]);
const HELP = new Set(["help", "info", "ayuda"]);

/** Matched as substrings of the normalized text (diacritics already stripped: "daño" -> "dano"). */
const CRISIS = [
  "hurt myself",
  "kill myself",
  "kill my self",
  "homeless tonight",
  "me quiero matar",
  "suicid",
  "end my life",
  "want to die",
  "evicted tonight",
  "nowhere to sleep",
  "not safe",
  "unsafe",
  "hacerme dano",
  "matarme",
  "quiero morir",
  "no estoy a salvo",
  "me desalojan hoy",
  "no tengo donde dormir",
];

const WRONG_NUMBER = new Set(["wrong number", "who is this", "whos this", "numero equivocado", "quien es", "quien eres"]);

const YES = new Set(["yes", "y", "yeah", "yep", "si", "ok", "okay", "claro", "1"]);
const NO = new Set(["no", "nope", "n", "2"]);

/**
 * A bare hourly number: "24", "$24", "24/hr", "$24.50 la hora", "22 an hour", "18 por hora".
 * At most 3 integer digits, so "1900" (biweekly pay read as a number) never matches.
 * A unit word needs "/" or a rate word ("an", "per", "la", "por"...) before it: a bare
 * "40 hrs" / "32 h" / "40 horas" is an HOURS count and must never become a wage.
 */
const WAGE_SRC = String.raw`\$?\s*(\d{1,3}(?:[.,]\d{1,2})?)(?:\s*(?:dollars?|dolares|dlls?|bucks))?(?:\s*\/\s*(?:h|hr|hour|hora)|\s+(?:an?|per|each|la|por|cada|x)\s+(?:h|hr|hour|hora)|\s+hourly)?`;
const WAGE_RE = new RegExp(`^${WAGE_SRC}$`);

/**
 * Wage then hours, the ask_wage prompt's own example: "22, 30 hrs", "22, 30 horas",
 * "$22/hr and 40 hours a week", "18 por hora, 25 horas por semana". The hours part needs a unit.
 */
const WAGE_HOURS_RE = new RegExp(
  `^${WAGE_SRC}` +
    String.raw`(?:\s*[,;&]\s*(?:(?:y|and)\s+)?|\s+(?:y|and)\s+|\s+)` +
    String.raw`(\d{1,3})\s*(?:h|hrs?|hours?|horas?)(?:\s*(?:\/\s*|(?:a|per|por|a la|cada|each)\s+)(?:week|wk|semana))?$`,
);

/**
 * Consent affirmatives (ruling I1): the ONLY way consent is granted; the LLM never grants it.
 * The whole message must be one or more of these phrases ("sí claro, está bien", "ok, dale").
 * Matched on normalized, punctuation-free tokens; longest phrase first.
 */
const AFFIRMATIVE_PHRASES = [
  ["claro", "que", "si"],
  ["yes", "please"],
  ["si", "claro"],
  ["esta", "bien"],
  ["yes"],
  ["yeah"],
  ["yep"],
  ["sure"],
  ["ok"],
  ["okay"],
  ["si"],
  ["claro"],
  ["dale"],
];

function isAffirmative(m: string): boolean {
  const tokens = m.replace(/[^\p{L}\p{N}\s]+/gu, " ").split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  let i = 0;
  while (i < tokens.length) {
    const hit = AFFIRMATIVE_PHRASES.find((p) => p.every((w, k) => tokens[i + k] === w));
    if (!hit) return false;
    i += hit.length;
  }
  return true;
}

/**
 * NFD, strip diacritics, lowercase, trim, collapse spaces, strip leading/trailing
 * non-letter/digit chars (a leading "$" is kept: "$24" is a wage).
 */
export function normalize(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[^\p{L}\p{N}$]+/u, "")
    .replace(/[^\p{L}\p{N}]+$/u, "")
    .trim();
}

function parseWage(n: string): number | null {
  const m = WAGE_RE.exec(n);
  if (!m) return null;
  const cents = Math.round(Number(m[1]!.replace(",", ".")) * 100);
  return cents > 0 ? cents : null;
}

function parseWageHours(n: string): Event | null {
  const m = WAGE_HOURS_RE.exec(n);
  if (!m) return null;
  const cents = Math.round(Number(m[1]!.replace(",", ".")) * 100);
  const hoursPerWeek = Number(m[2]);
  if (cents <= 0 || hoursPerWeek <= 0 || hoursPerWeek > 100) return null;
  return { type: "WAGE", cents, hoursPerWeek };
}

export function fastPath(body: string, state: State | null): Event | null {
  const n = normalize(body);
  if (n === "") return null;
  // Apostrophes dropped for phrase matching only ("who's this" -> "whos this").
  const m = n.replace(/['’]/g, "");

  // 1) STOP: any single line (the debouncer joins bubbles with "\n") is exactly the keyword.
  //    STOP wins over everything, crisis included.
  const lines = body.split(/\r\n|\r|\n/).map((l) => normalize(l).replace(/['’]/g, ""));
  if (lines.some((l) => STOP.has(l))) return { type: "STOP" };

  // 2) Crisis: substring, any state. Beats START/HELP lines ("help\nI want to die" -> CRISIS).
  if (CRISIS.some((c) => m.includes(c))) return { type: "CRISIS" };

  // START / HELP: any single line is exactly the keyword.
  if (lines.some((l) => START.has(l))) return { type: "START" };
  if (lines.some((l) => HELP.has(l))) return { type: "HELP" };

  // 3) Wrong number: whole message.
  if (WRONG_NUMBER.has(m)) return { type: "WRONG_NUMBER" };

  // 4) State-aware.
  if (state === "ASK_CONSENT" || state === "ASK_EMPLOYED") {
    if (YES.has(m) || isAffirmative(m)) return { type: "YES" };
    if (NO.has(m)) return { type: "NO" };
    return null;
  }
  if (state === "ASK_WAGE") {
    const cents = parseWage(n);
    if (cents !== null) return { type: "WAGE", cents };
    return parseWageHours(n);
  }
  if (state === "OFFER" || state === "IDLE" || state === null) {
    if (m === "1" || m === "2" || m === "3") return { type: "CHOICE", option: Number(m) as 1 | 2 | 3 };
    if (state === "OFFER") {
      // The menu is written in plain words, so match plain-word picks too.
      if (/\b(jobs?|openings?|opportunit|positions?|hiring|trabajos?|ofertas?|vacantes?)\b/.test(m)) return { type: "CHOICE", option: 2 };
      if (/\b(pay|earn|earning|earnings|making|salar|wages?|ganan|sueldo|pagan)\b/.test(m)) return { type: "CHOICE", option: 1 };
      if (/\b(connect|meet|intro|another grad|other grads?|egresad|conocer)\b/.test(m)) return { type: "CHOICE", option: 3 };
    }
  }
  return null;
}
