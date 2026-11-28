/**
 * English message templates. Every outbound text comes from a template.
 * Placeholders: {name} {staff} {org} {staffPhone} {employer} {months}. See docs/design.md §6.
 */
import type { TemplateId } from "./index.js";

export const en: Record<TemplateId, string> = {
  consent_ask: "Hi {name}, it's {staff} from {org}. Can we text you a few quick job check-ins (about 1, 3, 6 and 12 months)? Staff read replies; funders only see totals. It's optional. Reply YES or NO. Reply STOP anytime. Msg & data rates may apply.",
  consent_nudge: "Hi {name}, {staff} again. OK to send you a few job check-in texts? Reply YES or NO.",
  consent_yes: "Thanks {name}! We'll check in now and then. Reply STOP anytime.",
  consent_retry: "Sorry {name}, I didn't catch that. Reply YES to get job check-in texts, or NO or STOP to not get them.",
  checkin_ask: "Hi {name}, {staff} here. It's been {months} since you graduated! Are you still working at {employer}? Reply YES or NO.",
  checkin_ask_open: "Hi {name}, {staff} here. It's been {months} since you graduated! Are you working right now? Reply YES or NO.",
  ask_job: "Great! Where are you working, and what's your job title?",
  nudge1: "Hi {name}, just checking: are you still working at {employer}? YES or NO is fine.",
  nudge2: "Last try from {staff}: still working at {employer}? Reply 1 yes / 2 no.",
  nudge1_open: "Hi {name}, just checking: are you working right now? YES or NO is fine.",
  nudge2_open: "Last try from {staff}: are you working right now? Reply 1 yes / 2 no.",
  ask_wage: "Great! About how much do you make an hour, and about how many hours a week? (Like: 22, 30 hrs)",
  ask_how: "Thanks. How's it going there? Anything we can help with?",
  offer_menu: "Thanks {name}! Want something back? Reply 1 for average pay of grads in similar jobs, 2 for job openings, 3 to meet another grad.",
  lost_job_ack: "Sorry to hear that, {name}. I've told the team and someone will reach out soon. Meanwhile: reply 1 for average pay, 2 for job openings, 3 to meet another grad.",
  offer_pay_soon: "We don't have enough answers yet to share a fair average. We'll text you when we do.",
  offer_leads_soon: "Got it. Staff will text you current openings from partner employers.",
  intro_requested: "Great! Staff will look for a good match. It can take about a week. If there's no match right now, we'll let you know.",
  thanks_review: "Thanks, {name}! Someone from the team will read this and follow up if needed.",
  stop_confirm: "You won't get more texts from us. Reply START if you change your mind.",
  start_confirm: "Welcome back, {name}. Reply STOP anytime.",
  help_info: "This is {staff} from {org}, checking in about jobs. Call or text {staffPhone}. Reply STOP to end texts.",
  non_text: "Thanks! Can you type your answer, or call us at {staffPhone}?",
  crisis: "{name}, if you're in danger call 911. Call or text 988 anytime to talk to someone. This number isn't watched 24/7, but I've told the team and someone will reach out: {staffPhone}.",
};
