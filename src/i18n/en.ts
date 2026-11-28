/**
 * English message templates. Every outbound text comes from a template.
 * Placeholders: {name} {staff} {org} {staffPhone} {employer} {months}. See docs/design.md §6.
 */
import type { TemplateId } from "./index.js";

export const en: Record<TemplateId, string> = {
  consent_ask: "Hi {name}, it's {staff} from {org}. Hope you're doing well! Would it be okay if I checked in by text every few months to see how work is going? It's totally optional, and you can text STOP anytime.",
  consent_nudge: "Hi {name}, {staff} again. No pressure at all, just wanted to see if it's okay to check in now and then about work?",
  consent_yes: "Thank you, {name}! Really appreciate it. I'll check in every so often. Text STOP anytime if you'd rather not hear from me.",
  consent_retry: "Sorry {name}, I didn't quite catch that. Is it okay if I check in now and then? A simple yes or no works, or text STOP if you'd rather not.",
  checkin_ask: "Hi {name}, it's {staff} from {org}. I can't believe it's already been {months} since you graduated! How are you? Are you still at {employer}?",
  checkin_ask_open: "Hi {name}, it's {staff} from {org}. I can't believe it's already been {months} since you graduated! How are you? Are you working right now?",
  ask_job: "That's great to hear! Where are you working these days, and what's your role?",
  nudge1: "Hey {name}, just thinking of you. Are you still at {employer}?",
  nudge2: "Hi {name}, last little check-in from me. Still at {employer}? A quick yes or no is perfect.",
  nudge1_open: "Hey {name}, just thinking of you. Are you working right now?",
  nudge2_open: "Hi {name}, last little check-in from me. Are you working right now? A quick yes or no is perfect.",
  ask_wage: "That's so good to hear! If you don't mind me asking, roughly what are you making an hour now, and about how many hours a week?",
  ask_how: "Thank you for sharing that. How's it going there? Is there anything we can help with?",
  offer_menu: "Thanks so much, {name}. Is there anything I can send your way? I can share what other grads are earning in similar jobs, send a few job openings, or connect you with another grad.",
  lost_job_ack: "I'm really sorry to hear that, {name}. I've let the team know and someone will reach out soon. In the meantime, I'm happy to send you a few job openings from our partner kitchens.",
  offer_pay_soon: "I don't have enough answers yet to share a fair average, but I'll text you as soon as I do.",
  offer_leads_soon: "You got it. Someone from the team will text you a few openings from our partner kitchens today. Proud of you, {name}.",
  intro_requested: "Love that. I'll look for a good grad to connect you with. It might take about a week, and I'll keep you posted either way.",
  thanks_review: "Thank you, {name}. Someone from the team will read this and get back to you.",
  stop_confirm: "Got it, you won't hear from us again. If you ever change your mind, just text START. Wishing you the best.",
  start_confirm: "Welcome back, {name}! So glad to hear from you. Text STOP anytime.",
  help_info: "Hi, this is {staff} from {org}. I check in with grads about work. You can call or text me at {staffPhone}. Text STOP to stop these messages.",
  non_text: "Thanks for sending that! Could you type out your answer for me, or give us a call at {staffPhone}?",
  crisis: "{name}, if you're in danger call 911. Call or text 988 anytime to talk to someone. This number isn't watched 24/7, but I've told the team and someone will reach out: {staffPhone}.",
};
