/**
 * Template ids, render(), and the consent wording version. Every outbound text comes from a template.
 * See docs/design.md §6 and §13.
 */
import { en } from "./en.js";
import { es } from "./es.js";

// TODO(merge W1, R17): replace with `import type { Lang } from "../db/types.js"` (structurally identical).
export type Lang = "en" | "es";

export type TemplateId =
  | "consent_ask"
  | "consent_nudge"
  | "consent_yes"
  | "checkin_ask"
  | "checkin_ask_open"
  | "ask_job"
  | "nudge1"
  | "nudge2"
  | "ask_wage"
  | "ask_how"
  | "offer_menu"
  | "lost_job_ack"
  | "offer_pay_soon"
  | "offer_leads_soon"
  | "intro_requested"
  | "thanks_review"
  | "stop_confirm"
  | "start_confirm"
  | "help_info"
  | "non_text"
  | "crisis";

export interface TemplateVars {
  name: string;
  staff: string;
  org: string;
  staffPhone: string;
  employer: string;
  /** "3 months" | "3 meses", localized by the caller. */
  months: string;
}

/** Version tag stored with every consent grant: which consent_ask wording they said YES to. */
export const CONSENT_WORDING = "consent-ask-v1";

const TEMPLATES: Record<Lang, Record<TemplateId, string>> = { en, es };

/**
 * Fill `{key}` placeholders. Only defined values are substituted; a missing value leaves its
 * `{key}` in place and the render throws, so a half-filled text never goes out.
 */
export function render(id: TemplateId, lang: Lang, vars: TemplateVars): string {
  const values = vars as unknown as Record<string, string | undefined>;
  const missing: string[] = [];
  // Single pass over the template, so braces inside a value (e.g. an employer name) are left alone.
  const text = TEMPLATES[lang][id].replace(/\{([^{}]*)\}/g, (match, key: string) => {
    const v = Object.hasOwn(values, key) ? values[key] : undefined;
    if (v === undefined) missing.push(match);
    return v === undefined ? match : v;
  });
  if (missing.length) throw new Error(`template ${id}/${lang}: no value for ${missing.join(", ")}`);
  return text;
}
