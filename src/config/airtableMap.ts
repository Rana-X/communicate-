/**
 * The ONLY place that knows Farming Hope's Airtable field names.
 * Fill this in with the staffer on site (screen-share their base). See docs/design.md §5, §15.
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
  // Free plan caps a base at 1,000 records INCLUDING their own rows, so the mirror is wide:
  // one row per placement with d30/d90/d180/d365 columns, not one row per check-in.
  bot: {
    retention: "Bot· Retention",
    placements: "Bot· Placements",
    intros: "Bot· Intros",
    // Only used when TASK_SINK=airtable (fallback). Default sink is monday.com.
    tasks: "Bot· Tasks",
  },
  // Columns staff may edit in Bot· Retention. Pulled daily; they override bot values in reports.
  staffOverride: {
    employed: "Staff: Employed",
    wage: "Staff: Wage",
  },
} as const;
