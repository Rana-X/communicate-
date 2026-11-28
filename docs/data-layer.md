# Data layer: where truth lives, what the bot reads, what it writes

Status: **approved, not built.** Written 2026-11-27 from Farming Hope's real Airtable schema
(metadata only). Supersedes design.md §4 "Airtable sync" row, §5 milestones and
"Assumptions about their Airtable". Applied 2026-11-27 to design.md, the event plan,
`schema.sql` (v3), `src/fsm/states.ts`, `src/config/airtableMap.ts` and stubs in `src/data/`.

Privacy of this file: field and table **names** only. No record values. No select-choice text except generic status words (Yes / No / FT / PT and the like).
Example strings below ("$29", "9/2") are synthetic.

---

## 1. Decision

**SQLite stays the truth. Airtable gets ONE bot table, `Bot· Check-ins` (clean, typed, one row
per check-in, linked to their apprentice row). Staff pick Approve there; only then does the bot
copy the values into Farming Hope's own check-in columns.**

The "mirror table + agent" idea is kept, moved to safer places:

| The idea | Where it lands |
|---|---|
| Mirror of the safe subset | **SQLite** (`people`, `checkins`). Private, typed, free, transactional. |
| "Our additions" | **`Bot· Check-ins`** in their base, linked to `Apprentice Dashboard`. |
| "Agent writes data an agent can read" | **Data dictionary** (§5) + **normalizer** (§6) + **templated `Summary` line** + **context card** (§7). |
| A free-running LLM agent on the base | **No.** No LLM ever holds the Airtable token or sees identity. |

### Options compared

| | A. Write straight into their columns | B. `Bot·` tables only | C. Per-alum mirror table, approve, write back | **D. SQLite truth + `Bot· Check-ins` staging + approved write-back (pick)** | E. Separate bot base fed by Airtable Sync |
|---|---|---|---|---|---|
| Staff adoption | Best: data is where they report | Worst: a table nobody opens | Good | **Good: ends in their columns** | Poor: second base |
| Bot guesses in their record | Yes (anti-goal) | No | No | **No: human gate** | No |
| Dirty select fields | Fails, or `typecast` pollutes | Not touched | Handled at write-back | **Handled at write-back** | No write-back possible |
| Identity copies | 2 | 2 | **3** (theirs, SQLite, mirror) → drift | 2 | 3 |
| Records added (Free cap 1,000/base) | 0 | 1 per check-in | 1 per alum (all ~N at once) | **1 per bot check-in (~240/yr)** | N + check-ins, other base |
| API calls/month | low | low | medium | **~150** | low |
| Token can read sensitive fields | Yes | Yes | Yes | **Yes; code allow-list (§9)** | **No** (structural) |
| If the bot dies | Their columns keep working | Reporting stops | Stale mirror confuses | **Their columns keep working, as today** | Stale base |
| 4-hour event | Risky | Easy | Too much | **Fits: 1 table + 1 write-back block** | Too much |

Why D beats C: a per-alum mirror is a third copy of identity that drifts, costs N records on day
one, and shows staff two rows per person. A linked check-in table gives the same join for free.

E is the hardening path if Farming Hope wants the token to be *unable* to read case notes. It
costs the write-back, so it is not v1.

### Airtable facts checked today (support.airtable.com)

| Plan | Records/base | API calls/workspace/month | Over the limit |
|---|---|---|---|
| Free | 1,000 | 1,000 | Blocked until month resets (one 30-day grace, once) |
| Team (nonprofit: 50% off) | 50,000 | 100,000 | Throttled to 2 req/s |
| Business | 125,000 | Unlimited | — |

- **AI credits are in every plan, Free included.** Their `aiText` field does **not** prove a paid plan. Still unknown. Design for Free.
- 5 req/s per base on all plans. 10 records per write call. 100 records per read page.
- A personal access token is scoped to **bases**, not tables or fields. Field-level privacy is code (§9), or option E.
- Their file has **5 tables**, not 6: `Apprentice Dashboard` (122 fields), `Demographic`, `Employment Partnerships`, `Employment Follow-ups`, `Narrative Reports`.

### `typecast: true` — verdict

| | |
|---|---|
| What it does | Creates new select options, and new **linked records**, from any string. |
| Default | **Off. Always.** The plan's Task 13 turns it on for every call: remove that. |
| The one fenced use | A request that holds **only** fields flagged `open_select` (§5), with a string **built by code** (`$24.00`, `06/01/2026`, `32`), **after** staff approval. Same thing staff do by hand today. |
| Better fix | Farming Hope converts the ~16 dirty selects to currency/date/number. The writer picks its format from the **live field type**, so nothing changes in code when they do. |

---

## 2. Data flow

```
THEIR BASE (Airtable)                         THE MAC (SQLite = truth)                STAFF
---------------------                         ------------------------                -----
Apprentice Dashboard ──pull 1×/day───────────▶ people, cohorts, consent_events
  allow-listed fields only (fields[] by id)    (first name only; phone → contact_channels)
  + check-in blocks (legacy backfill)  ──rules▶ checkins (source = legacy)
Employment Partnerships ──pull 1×/day────────▶ employers
Employment Follow-ups ──pull 1×/day──────────▶ consent_events (match by phone only)

                                               scheduler: g1m / g3m / g6m / g1y due
                                               context card (code) ──▶ template ──▶ text
                                               reply ──▶ fast path ──▶ LLM (reply text only)
                                                     ──▶ normalizer ──▶ checkins (clean + confidence)

Bot· Check-ins ◀──push 2×/day (outbox)──────── checkins                               sees clean row + Summary
Bot· Check-ins ──pull Decision 1×/day────────▶ checkins.staff_decision                picks Approve / Reject
Apprentice Dashboard ◀──write-back───────────── approved rows only, fill-empty         reports from own columns
  the matching check-in block, by field id

monday.com board ◀──tasks (TaskSink)────────── tasks: lost_job, needs_help, review, gift_card
```

Three rules that make it safe:

1. **Read** only allow-listed fields (§9). Everything else is denied by default.
2. **Write to their table** only: the four check-in blocks, only after a staff Decision, empty cells only unless staff chose overwrite.
3. **LLM** sees one thing: the grad's reply text, redacted. Never an Airtable cell, name or id.

### Call budget (Free plan, 1,000/month)

| Job | Calls/month |
|---|---|
| Pull `Apprentice Dashboard`, modified since last pull | ~30 |
| Pull `Employment Partnerships` + `Employment Follow-ups` | ~60 (drop to weekly: ~8) |
| Pull `Bot· Check-ins` decisions | ~30 |
| Push `Bot· Check-ins` (10 rows/call) | ≤ 60 |
| Write-back (read block + patch, 10 rows/call) | ≤ 20 |
| Schema drift check (1×/day) | ~30 |
| **Total** | **~230 worst case, ~150 typical. Hard stop stays 900.** |

---

## 3. `Bot· Check-ins` table spec

- Lives in **their base** (the link field needs it). One row per check-in **the bot ran**. Legacy check-ins are not copied in.
- Holds the same class of data staff already see in `Apprentice Dashboard`. Nothing more sensitive.
- Every field gets an Airtable **description** copied from this table, so Airtable AI and people read it the same way.
- Creating the link adds one inverse field to `Apprentice Dashboard`. Staff can hide it.

| Field | Type | Written by | Meaning |
|---|---|---|---|
| `Check-in` (primary) | text | bot | `<first name> · <milestone> · <due month>` |
| `Apprentice` | link → `Apprentice Dashboard` (single) | bot | The person. Bot writes the record id; never reads through it. |
| `Milestone` | single select: 1 month / 3 months / 6 months / 1 year | bot | From graduation (`End Date`). |
| `Due on` | date | bot | Graduation + 1 / 3 / 6 / 12 calendar months. |
| `Status` | single select: due / sent / answered / no response / review / skipped / opted out | bot | Where the check-in stands. |
| `Answered on` | date | bot | Local date of the reply. |
| `Employed` | single select: Yes / No / Unclear | bot | As answered. |
| `Employer` | text | bot | As the grad wrote it, trimmed. |
| `Employer is partner` | checkbox | bot | Exact match to `Employment Partnerships`. |
| `Job title` | text | bot | |
| `Wage per hour` | currency | bot | Only when pay basis is hourly, or converted by staff. |
| `Pay basis` | single select: hour / day / week / month / year / gig / unknown | bot | |
| `Hours per week` | number (1 dp) | bot | |
| `FT/PT` | single select: FT / PT / Not working | bot | Derived from hours (threshold: ask FH). |
| `Job start date` | date | bot | Optional. |
| `Same employer as last check-in` | single select: Yes / No / Unknown | bot | Retention signal. |
| `Source` | single select: text reply / staff | bot | |
| `Confidence` | number 0–1 | bot | Normalizer + NLU. |
| `Needs review` | checkbox | bot | True when any review reason exists. |
| `Review reasons` | multi select: low confidence / wage out of band / pay not hourly / unparsed / conflict | bot | |
| `Summary` | long text | bot | **Templated, not LLM.** e.g. `3-month · employed · line cook @ partner · $24.00/h · 32 h/wk · answered 2026-12-01 · high confidence` |
| `Staff: Employed` | single select | **staff** | Correction. Wins over the bot value. |
| `Staff: Wage` | currency | **staff** | Correction. Wins over the bot value. |
| `Decision` | single select: Approve / Approve + overwrite / Reject | **staff** | Gate for write-back. |
| `Write-back` | single select: pending / done / conflict / skipped / error | bot | |
| `Written back on` | date | bot | |

**Never in this table:** phone, message text, "needs help" detail, consent wording, intro data.

Staff views (make once): **To approve** (answered or review, no Decision) · **Conflicts** · **By cohort × milestone** (grouped; the summary bar gives average wage and counts with zero code).

Record cap: ~240 rows/year. If the base is on Free and already past ~700 records, prune rows 12 months after write-back (SQLite keeps them).

### Write-back algorithm

1. Pull rows with a `Decision` and `Write-back` ≠ done. One call.
2. Effective value = `Staff:` column if set, else bot value.
3. Read the target check-in block for those records (`fields[]` = that block only).
4. Per cell: **empty → write. Same value → skip. Different →** write only if `Approve + overwrite`; else mark `conflict`, write nothing for that row.
5. Patch 10 records per call, by **field id**. Typed and controlled-select fields: `typecast` off. `open_select` fields: separate request (§1).
6. Mark `done`. Drop the response body (it contains the whole record); never log it.
7. `Reject` → `Write-back = skipped`. Nothing touches their table.

Never written by the bot: `Notes`…`Notes 4`, every `Visa Gift Card sent?` field, any field outside the four blocks. Benefits / PTO / 401K stay empty until the bot asks those questions (later).

---

## 4. Milestones: switch to graduation-based

**Yes.** One anchor: `End Date` of rows where `Status` is the graduate option. It matches their
columns and the HSA target ("employed within 3 months").

| Bot milestone | Due | Their block (suffix) | Stale after |
|---|---|---|---|
| `g1m` | `End Date` + 1 month | 1 month post-graduation (no suffix) | 14 days |
| `g3m` | + 3 months | 3 month check in (`2`) | 30 days |
| `g6m` | + 6 months | 6 month check in (`3`) | 45 days |
| `g1y` | + 12 months | 1 year check in (`4`) | 60 days |

- Dropped: `d30 / d90 / d180 / d365` and `g30 / g60 / g90`. One track for everyone, placed or not.
- Calendar months, clamped (Jan 31 + 1 month = Feb 28).
- Before sending: if their `Employed…?` cell for that block is already filled, staff did it by hand → `skipped (staff_done)`.
- `placements` stops driving the schedule. It becomes job history derived from answers (new employer reported → close old, open new).

"Employed within a month of graduation?" vs our model:

| Their field | How the bot fills it |
|---|---|
| `Employed within a month of graduation?` | `g1m` answer: yes → Yes, no → No. No reply → left empty. |
| `Employed at 3 / 6 month / 1 year check in? (yes/no)` | Same, per milestone. |
| Other statuses (student, retired, disability, on-call) | **Never auto-picked.** Row goes to review; staff choose in their own column. |
| HSA "employed within 3 months" (metric) | Yes at `g1m` **or** `g3m`, or a job start date ≤ graduation + 3 months. Shown with two denominators: all graduates, and graduates reached. |

---

## 5. Data dictionary (fields the bot touches)

Legend — **Access:** R = read, W = write-back target, RW = both. **Clean type** is what SQLite stores.
Write strategy follows the **live** field type: `typed` (date/currency/text), `select_existing`
(value must already be an option), `open_select` (dirty select; fenced typecast, §1).

At install the bot resolves each name to its **field id** and pins it. After that, renames are
harmless; a deleted field or changed type pauses that field and opens a `sync_error` task.
Names below are exact. Watch the traps marked ⚠.

### 5a. `Apprentice Dashboard` — identity and eligibility (read only)

| Field | Type | Clean type | Use |
|---|---|---|---|
| `Name` | long text | `first_name` text | **First line, first word only is stored.** Full name never persisted. |
| `Status` | single select | `program_status` enum | Only the graduate option is eligible for check-ins. |
| `Cohort` | text | cohort name | Trimmed, exact match. Free text: expect variants. |
| `End Date` | date | `graduated_on` date | Milestone anchor. Empty → no check-ins. |
| `Phone Number` | phone | E.164 → `contact_channels` | Local only. Never pushed anywhere. |
| `Languages` | multi select | `lang` en/es, `lang_supported` bool | Spanish only → es. Any English, no Spanish → en. Both → en, bilingual first text. Neither → **no bot texts**, staff task. Classify by pattern, not by a copied option list. |
| `Do Not Contact` | checkbox | consent block | §8. Checked every pull. |
| `HSA Consent Waiver` | checkbox | `funder_share` consent | §8. Not consent to text. |
| record id, created time | meta | `airtable_id` | Link target for `Bot· Check-ins`. |

### 5b. `Apprentice Dashboard` — the four check-in blocks (read for backfill and conflict check; write after approval)

| Meaning | `g1m` field | `g3m` field | `g6m` field | `g1y` field | Clean type | Access |
|---|---|---|---|---|---|---|
| Check-in date | `DATE at 1 month post-graduation` (date) | `DATE for 3 month check in` (date) | `DATE for 6 month check in` (date) | `DATE for 1 year check in` (date) | date | RW typed |
| Employed? | `Employed within a month of graduation?` (select) | `Employed at 3 month check in? (yes/no)` (select) | `Employed at 6 month check in? (yes/no)` (select) | `Employed at 1 year check in? (yes/no)` (select) | yes / no / other | RW select_existing: `Yes`, `No` |
| FT / PT | `Full time or part time post-FH job?` (select) | `Full time or part time 3 month check in` (select) | `Full time or part time 6 month check in` (select) | `Full time or part time 1 year check in` (select) | ft / pt / not_working | RW select_existing: `FT`, `PT`, `Not Working` |
| Wage (primary) | `Wages post-FH (per hour)` (currency) | `Wages at 3 month check-in (per hour)` (select ⚠) | `Wages at 6 month check-in (per hour)` (select ⚠) | `Wages at 1 year check-in (per hour)` (select ⚠) | cents/hour + pay basis | RW typed / open_select |
| Wage (duplicate) | `Hourly Wage` (currency) | `Hourly Wage 2` (select ⚠) | `Hourly Wage 3` (select ⚠) | `Hourly Wage 4` (text) | cents/hour | RW, same value as primary |
| Employer | `Employer Name` (text) | `Employer Name 2` (select ⚠) | `Employer Name 3` (select ⚠) | `Employer Name 4` (long text) | text + partner match | RW typed / open_select |
| Job title | `Job Title` (long text) | `Job Title 2` (select ⚠) | `Job Title 3` (select ⚠) | `Job Title 4` (long text) | text | RW typed / open_select |
| Job start date | `Employment Start Date` (date) | `Employment Start Date 2` (select ⚠) | `Employment Start Date 3` (select ⚠) | `Employment Start Date 4` (dateTime ⚠) | date + precision | RW typed / open_select |
| Hours per week | `Hours Per Week` (long text) | `Hours Per Week 2` (select ⚠) | `Hours Per Week 3` (select ⚠) | `Hours Per Week 4` (long text) | number | RW typed / open_select |
| Benefits | `Benefits` | `Benefits 2` | `Benefits 3` | `Benefits 4` (all select) | yes / no / unknown | R only (v1) |
| PTO | `PTO` | `PTO 2` | `PTO 3` | `PTO 4` (all select) | yes / no / unknown | R only (v1) |
| 401K | `401K` | `401K 2` | `401K 3` | `401K 4` (all select) | yes / no / unknown | R only (v1) |
| Gift card sent | `Visa Gifts Card sent? ` ⚠ | `Visa Gift Card sent? ` ⚠ | `Visa Gift Card sent?  2` ⚠ | `Visa Gift Card sent?  3` ⚠ | — | **R only, forever.** Staff own money. |
| Notes | `Notes` | `Notes 2` | `Notes 3` | `Notes 4` | — | **Denied** (free text) |

⚠ traps:
- **Gift-card names are off by one and have odd spaces.** The 3-month one has no number; the 6-month one is `…  2`; the 1-year one is `…  3`; the 1-month one says "Gifts". Trailing and double spaces are real. Use field ids.
- **Dirty selects** (blocks 2 and 3, and the 1-year wage): wages, dates, hours, employers, titles stored as option text.
- **Option text can hold sensitive free text** (staff typed notes into cells). Cell text is parsed in memory by rules only; only the clean value or an `unparsed` flag is kept. Never logged, never sent to an LLM.
- `Employment Start Date 4` is a dateTime: take the date in `America/Los_Angeles`.

### 5c. `Employment Partnerships` (read only)

| Field | Clean type | Use |
|---|---|---|
| `Employer Name` | `employers.name` | Match target for reported employers. |
| `Partnership Level` | enum | The do-not-engage level → never offered as a job lead. |
| `Priority` | enum | Lead ordering. |

Denied: contact person / phone / email / role, `Notes`, `Location(s)`, `Previously Hired from FH?`, `Background Checks?` (using it per person would imply a record; decide with FH before any use).

### 5d. `Employment Follow-ups` (read only, alumni form)

| Field | Use |
|---|---|
| `Phone Number` | **Only** join key (exact E.164). No name matching. No match → ignored. |
| `Would you like to stay connected with Farming Hope for future events, outreach opportunities and alumni engagement?` | §8. |
| created time | Date of the answer. |

Denied: everything else in the table (employment answers are undated self-reports; not imported in v1).

### 5e. Not read at all

`Demographic` (duplicate of sensitive identity data) · `Narrative Reports`.

---

## 6. Normalizer

Pure functions. Input: one raw string + field kind. Output:

```ts
{ value: T | null, confidence: number, needs_review: boolean, reasons: string[], precision?: "day" | "month" }
```

**Rules first. LLM only for a grad's reply text. Legacy Airtable cells never go to any LLM, free or paid** — a leftover goes to a human, with a link to the cell and no value copied.

| Kind | Rule (in order) | Result |
|---|---|---|
| any | trim, collapse spaces, lowercase for matching | — |
| null words | blank, `n/a`, `na`, `na/`, `unknown`, `-` | null, confidence 1 |
| wage | `$29`, `29`, `22.50`, `$24.00` | cents/hour, basis `hour`, confidence 1 |
| wage | number outside **$16–$75** | kept, `needs_review` (wage out of band) |
| wage | "per day", "daily", "salary", "month", "week" + number | `pay_amount` + `pay_basis`; hourly wage **null**; review. Never converted by guess. |
| wage | range `130-150` | midpoint as `pay_amount`; review |
| wage | "percentage", "gig", "depends", "varies" | null, basis `gig`; review |
| wage | "unemployed", "not working" | null + hint `employed = no`; review if it contradicts the Employed cell |
| wage | two numbers with words (two jobs) | null; review |
| wage | look-alike characters inside a number (letter o for zero) | fixed, confidence 0.6; review |
| date | ISO, `M/D/YYYY`, `MM/DD/YYYY`, `Month D, YYYY`, `Month D,YYYY` | date, precision `day`, confidence 1 |
| date | `March 2024` | first of month, precision `month`, confidence 0.8 |
| date | `9/2` (no year) | year inferred as the latest one that puts the date on or before the check-in date; confidence 0.6; review |
| date | in the future (> 30 days) or before program start | null; review |
| hours | `40`, `31.5`, `10 hrs` | number; outside 1–80 → review |
| hours | clock ranges, "N days a week", "varies" | null; review. Never computed. |
| yes/no | `yes`, `y`, `sí`, `si` / `no` | yes / no |
| yes/no | anything else | `other`; review |
| employed | exact yes / no option | yes / no |
| employed | any other option | `unclear`; counted per FH's metric definition (default: listed apart, not in the denominator) |
| employer | strip punctuation and Inc/LLC, compare whole normalized name to `Employment Partnerships` | match → `employer_id`; else free text. No fuzzy auto-link. |
| anything left | — | `unparsed`; review |

Confidence: rule exact = 1.0 · rule with a fix-up ≤ 0.8 · LLM = model score, capped at 0.9. Below 0.7 → review. Review items never auto-write-back; they sit in **To approve** with the reason.

LLM leftovers (grad replies only):
- Prompt = redacted reply text + `lang` + which question was asked. Nothing else.
- Provider that does not train on prompts for real alumni; free endpoints for fake data only.
- Output through zod; the code, not the model, compares employers and decides `same_employer`.

**Legacy dry-run report** (one script, read-only): per dirty field, counts of parsed / review / unparsed, plus a list of record links to fix by hand. No values in the report. This is also the hand-off for the type conversion in §1.

---

## 7. Context card

Built on demand by `buildContextCard(db, personId, now)`. Read by **code** (scheduler, FSM,
templates). Not stored, so never stale; the slice a conversation used is saved in
`conversations.ctx_json` for audit.

| Group | Field | Type | Source |
|---|---|---|---|
| person | `first_name` | text | `people` |
| | `lang` | en / es | `people` |
| | `tz` | IANA | `people` |
| | `status` | active / paused / opted_out / unreachable / do_not_contact / erased | `people` |
| program | `cohort` | text | `cohorts` |
| | `graduated_on` | date | `people` |
| | `months_since_grad` | integer | computed |
| consent | `texts` | granted / none / revoked (+ date) | `consent_events` |
| | `intro`, `wage_stats`, `employer_contact` | granted / none | `consent_events` |
| | `outreach_ok` | yes / no / unknown | follow-up form (§8) |
| | `do_not_contact` | bool | Airtable checkbox |
| job (last known) | `employed` | yes / no / unknown | latest answered check-in |
| | `employer`, `employer_is_partner` | text, bool | same |
| | `title` | text | same |
| | `wage_cents`, `pay_basis` | integer, enum | same |
| | `hours_per_week`, `ft_pt` | number, enum | same |
| | `as_of`, `source`, `confidence` | date, text / staff / legacy, 0–1 | same |
| last check-in | `milestone`, `status`, `answered_on`, `needs_help` | — | `checkins` |
| next check-in | `milestone`, `due_on` | — | `checkins` |
| open | `conversation` (kind + state), `tasks` (types), `intro` (state), `gift_card_pending` | — | `conversations`, `tasks`, `intros` |
| contact | `channel_kind`, `reachable`, `fail_count` | — | `contact_channels` (no number) |

**Excluded, always:** last name · phone · email · date of birth · address / zip · gender, pronouns, ethnicity · barriers · housing · baseline income · household · case notes · infractions · referral partner · `case_mgr_org` · raw message text · any `Notes` field · Airtable ids · anyone else's data.

**LLM-safe slice** (the only part that may enter a prompt): `lang` + the question that was asked. No name, no employer, no cohort.

What the card changes in the flow: employer known → "still at {employer}?"; unknown → "are you working right now?".

### Cohort summarizer — later, not v1

- v1: `npm run report` prints **numbers + one templated paragraph** per cohort (no LLM). Staff paste it into the quarterly narrative.
- Later: push that block as a note for `Narrative Reports`, once staff ask for it. An LLM-written summary is a guess in their record: not before a human-review step exists.

---

## 8. Consent mapping

Conservative reading: **none of the three Airtable signals is consent to automated texts.**

| Signal | Value | `consent_events` row | Effect |
|---|---|---|---|
| `Do Not Contact` | checked | `texts`, granted 0, source `airtable_dnc` | `people.status = do_not_contact`. **No texts at all, not even the consent ask.** Closes any open conversation. |
| `Do Not Contact` | unchecked later | none | Block lifted only. Back to "no consent on file". |
| `HSA Consent Waiver` | checked | `funder_share`, granted 1, source `hsa_waiver` | Person-level rows may go in an HSA export. **Not** consent to text. |
| `HSA Consent Waiver` | unchecked | none | Totals only for this person. Texting unaffected. |
| Follow-up form "stay connected" | No | `texts`, granted 0, source `followup_form` | Never sent the consent ask. |
| Follow-up form "stay connected" | Yes | `outreach`, granted 1, source `followup_form` | Best basis for sending the **one-time consent ask**. Still no check-ins until they reply YES. |
| No signal | — | none | Consent ask only if FH confirms it is okay (design §15 Q2). |
| Reply YES / SÍ to the ask | — | `texts`, granted 1, source `text_reply` | Check-ins may start. |
| STOP / ALTO | — | `texts`, granted 0, source `text_reply` | Opted out of bot texts. The bot does **not** tick `Do Not Contact` (that is staff's wider flag). `Bot· Check-ins` shows `opted out`. |

`canSend()` order: `do_not_contact` → status → `lang_supported` → latest `texts` row → send window.

Gift cards: staff already send one per answered check-in. The bot opens a `gift_card` task in monday.com after an answered check-in. It never writes the gift-card fields and never handles money. Mentioning the card in the ask is off until FH says yes.

---

## 9. Privacy rules

1. **Allow-list, not deny-list.** The bot reads only fields in §5. A new field in their base is denied until someone adds it here.
2. Every read sends `fields[]` (by field id). Hidden-in-view is not a guard.
3. A response that contains a field outside the allow-list → throw, stop the sync, open a `sync_error` task.
4. One module talks to Airtable. It never logs a response body. Patch responses are dropped.
5. Full `Name` is read, first word is stored. Phone is stored locally only.
6. Raw text from their cells is never stored, logged, or sent to an LLM.
7. `Bot· Check-ins` holds no phone, no message text, no help details.
8. The token belongs to a Farming Hope staff account, on this one base, scopes `data.records:read`, `data.records:write`, `schema.bases:read`.
9. Tests run against `fixtures/airtable-schema.sanitized.json`. One test fails if any denied field id appears in a request.

**Named denials** (never read, even by mistake): `Case Notes` · `1st Infraction`, `2nd Infraction`, `Final Written` and their reason fields · `Barrier` and both other-barrier fields · `Date of Birth ` · `Housing at onboarding` · `Baseline Income` · `Gender`, `Pronouns`, `Ethnicity`, `Parent`, `Household size`, `Zip Code` · `Email` · all four `Referral Partner…` fields · `Wellness & Wins` · `Monday.com Notes/Updates` · `CCSF Student Number`, `REDF Client ID`, `Application Number` · `Employment Verification on File` · `Notes`…`Notes 5` · the daily check-out fields · the whole `Demographic` table.

---

## 10. Changes (applied 2026-11-27 to docs, schema and config; code is built by the plan)

### `src/db/schema.sql` → `SCHEMA_VERSION = 3`

| Table | Change |
|---|---|
| `people` | + `graduated_on`, + `program_status`, + `lang_supported`; `status` adds `do_not_contact` |
| `consent_events` | `type` adds `outreach`, `funder_share`; `source` values add `airtable_dnc`, `followup_form`, `hsa_waiver` |
| `checkins` | `milestone` → `g1m / g3m / g6m / g1y / pulse`; unique on `(person_id, milestone)`; `placement_id` optional; + `employer_id`, `job_title`, `pay_basis`, `pay_amount_cents`, `hours_per_week`, `ft_pt`, `job_started_on`, `needs_review`, `review_reasons`, `staff_decision`, `staff_decided_at`, `writeback_status`, `written_back_at`, `airtable_id`; `source` adds `legacy`; `skip_reason` adds `staff_done`, `language` |
| `placements` | `started_on` nullable; `source` adds `legacy`. No longer drives the schedule. |
| `employers` | + `partnership_level`, + `leads_ok` |
| `tasks` | `type` adds `gift_card` |
| `sync_state` | new keys: pinned field ids, schema hash |

### `src/config/airtableMap.ts`

- Becomes the **data dictionary**: per table, per field → `{ key, name, type, clean, access, milestone? }`, plus the `Bot· Check-ins` spec and the four block maps.
- Remove the guessed `Apprentices` table and the `Bot· Retention / Placements / Intros` names.
- `resolveFieldIds(schema)` pins ids; `assertAllowed(fieldIds)` guards every request.

### `docs/design.md`

| Section | Change |
|---|---|
| §2 | Check-ins at 1 / 3 / 6 / 12 months **after graduation**. Gift card is theirs already. |
| §4 | Airtable row: one `Bot· Check-ins` table + approved write-back. `typecast` rule. |
| §4a | monday.com is used for the apprentice program: evidence for the decision. New task type `gift_card`. |
| §5 | Tables per above. Replace "Assumptions about their Airtable" with the facts. New call budget. Metric definitions on graduation anchor. "Who wins": their columns after approval; fill-empty. |
| §6 | Questions: employed → employer + title → wage + hours → how's it going. Employer-unknown variant. `Do Not Contact` in the gate. |
| §11 | "Read-only on their tables" → "we write only the four check-in blocks, after staff approval". |
| §12 | Remove gift card from Later. Add: benefits / PTO / 401K questions, type conversion, option E, cohort summarizer. |
| §13 | The three consent signals (§8). |
| §15 | Q4, Q6, Q13 partly answered. Add the new questions below. |

### Event plan, per task

| Task | Change |
|---|---|
| Global | Drop "no schema change"; `SCHEMA_VERSION = 3`. Replace "Write only `Bot·` tables" with the write rule (§2). `typecast` off. |
| **T1** | `Milestone` type and `MILESTONE` event → `g1m…g1y`. `PersonRow` + `graduated_on`, `program_status`; status `do_not_contact`. `CheckinRow` new columns. `ensureCheckin` keyed on `(person, milestone)`. Schema tests updated. |
| T2 | Template copy: "3 months since you graduated". Employer-known / unknown variants. |
| T3 | `canSend`: `do_not_contact` and `lang_supported` first. `outreach` / `funder_share` never allow a send (test). |
| T5 / T6 | `buildContextCard`; templates take card fields. Ask employer when unknown. |
| **T8** | `generateMilestones` from `people.graduated_on` with calendar months; no placement needed; `staff_done` skip. Seed: graduation dates; demo person graduated 3 months minus 2 days ago; 1 person `do_not_contact`. |
| T10 | Extraction adds `job_title`, `hours_per_week`, `pay_basis`, `same_employer`. Prompt gets `lang` + question only. |
| T12 | `gift_card` task after an answered check-in. |
| **T13** | CSV import reads the `Apprentice Dashboard` export shape (`Name`, `Status`, `End Date`, `Cohort`, `Phone Number`, `Languages`, `Do Not Contact`). Push `Bot· Check-ins` (one row per check-in) instead of wide `Bot· Retention`. `typecast` off. |
| **T14** | Metrics by `g*`: employed at milestone, **employed within 3 months**, both denominators, same-employer. CSV header changes. |
| **New T15** (25m) | Normalizer rules + table tests + legacy dry-run on the fixture. |
| **New T16** (35m, stretch) | Pull `Decision` → write back the `g3m` block in the sandbox, fill-empty + conflict. |
| Setup | Script builds the sandbox base from `fixtures/airtable-schema.sanitized.json` (allow-listed fields + blocks + `Bot· Check-ins`). |
| Demo | "…reply in Spanish → clean row in `Bot· Check-ins` → staff pick Approve → **their own 3-month columns fill in** → retention % moves." |

Time risk: about +60–75 minutes across lanes B and C. Cut order: T16 first, then the legacy dry-run half of T15.

---

## 11. Decisions needed from Farming Hope

| # | Question | Blocks |
|---|---|---|
| 1 | Airtable **plan** and **record count** of the base? | Record cap, call budget |
| 2 | Okay to add one table (`Bot· Check-ins`) and one link field to the base? | Whole design |
| 3 | Okay for the bot to fill the check-in columns **after a staff Approve**? | Write-back |
| 4 | Convert the dirty select columns to currency / date / number? (We bring the dry-run.) | `typecast` fence |
| 5 | Which wage column is official: `Wages at…` or `Hourly Wage N`? Retire the other? | Write map |
| 6 | Is the `DATE…` field the due date or the date staff reached the grad? | Write map |
| 7 | Full-time = how many hours? | `FT/PT` |
| 8 | How do student / retired / disability / on-call count in "employed"? Last HSA report? | Metrics |
| 9 | What does the `HSA Consent Waiver` say? Is `Do Not Contact` kept in one table or two? | Consent |
| 10 | Does intake paperwork, or the "stay connected" answer, cover a one-time consent text? | Any real send |
| 11 | Gift card: amount, who sends it, may the text mention it? | Templates, tasks |
| 12 | Follow up non-graduates? Grads who speak neither English nor Spanish? | Eligibility |
