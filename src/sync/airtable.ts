/**
 * airtable.js + Bottleneck (5 req/s per base) + monthly call budget. 429 => wait 30s.
 * Every page of a list and every batch of 10 records is one call: count them all in
 * sync_state ('airtable_calls:YYYY-MM') and stop at AIRTABLE_MONTHLY_CALL_BUDGET.
 * TODO: implement. See docs/design.md.
 */
export {};
