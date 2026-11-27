/**
 * The ONLY place that knows Farming Hope's Airtable field names.
 * Fill this in with the staffer on site (screen-share their base). See docs/design.md §5, §10.
 *
 * Their tables: read-only. Our tables: prefixed "Bot·", written by the bot.
 */
export const airtableMap = {
  // Their existing alumni table (ASSUMED — validate on site).
  alumni: {
    table: "Apprentices",
    fields: {
      firstName: "First Name",
      phone: "Phone",
      language: "Language",
      cohort: "Cohort",
      caseManagerOrg: "Case Manager Org",
      employer: "Employer",
      hireDate: "Hire Date",
    },
  },
  // Tables the bot owns and writes.
  bot: {
    checkins: "Bot· Check-ins",
    placements: "Bot· Placements",
    intros: "Bot· Intros",
    tasks: "Bot· Tasks",
  },
} as const;
