/**
 * Template ids, render(), and the consent wording version. Every outbound text comes from a template.
 * See docs/design.md §6 and §13.
 */
import { en } from "./en.js";
import { es } from "./es.js";

import type { Lang } from "../db/types.js";
export type { Lang };

export type TemplateId =
  | "consent_ask"
  | "consent_nudge"
  | "consent_yes"
  /** First unclear reply to the consent ask: ask once more for YES/SÍ or NO (ruling I1). */
  | "consent_retry"
  | "checkin_ask"
  | "checkin_ask_open"
  | "ask_job"
  | "nudge1"
  | "nudge2"
  /** Nudges for an open ask (employer unknown): pick by ConvCtx.employerName, like checkin_ask_open. */
  | "nudge1_open"
  | "nudge2_open"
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
 * Fill `{key}` placeholders. Only defined, non-blank values are substituted; a missing or blank
 * value for a key the template uses throws, so a half-filled text ("still working at ?") never
 * goes out. Keys the template does not use may be "" (R19: `months` outside check-ins).
 */
export function render(id: TemplateId, lang: Lang, vars: TemplateVars): string {
  const values = vars as unknown as Record<string, string | undefined>;
  const missing: string[] = [];
  // Single pass over the template, so braces inside a value (e.g. an employer name) are left alone.
  const text = TEMPLATES[lang][id].replace(/\{([^{}]*)\}/g, (match, key: string) => {
    const v = Object.hasOwn(values, key) ? values[key] : undefined;
    if (v === undefined || v.trim() === "") {
      missing.push(match);
      return match;
    }
    return v;
  });
  if (missing.length) throw new Error(`template ${id}/${lang}: no value for ${missing.join(", ")}`);
  return text;
}
