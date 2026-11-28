/**
 * The one module that talks to Airtable. airtable.js + Bottleneck (5 req/s per base) + monthly
 * call budget. 429 => wait 30s. Every page of a list and every batch of 10 records is one call:
 * count them in sync_state ('airtable_calls:YYYY-MM') and stop at AIRTABLE_MONTHLY_CALL_BUDGET.
 * `typecast` off (one fenced exception: docs/data-layer.md §1). Never logs a response body.
 * Pushes `Bot· Check-ins`; writes back approved rows (docs/data-layer.md §3).
 * TODO: implement (plan Tasks 13, 16).
 */
export {};
