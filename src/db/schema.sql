-- Still There? — local source of truth (SQLite via node:sqlite). Schema v3.
-- Airtable: we read allow-listed fields of their tables and push one row per check-in to
-- `Bot· Check-ins`; approved rows are written back into their check-in columns.
-- Staff tasks go to a TaskSink. See docs/data-layer.md (what lives where) and docs/design.md §5.
-- Never store parole or legal status.
--
-- Conventions
--   * Timestamps: UTC, ISO-8601 text from datetime('now'). Convert to the person's tz only
--     when deciding whether we may send (scheduler/quietHours.ts).
--   * Dates (started_on, due_on, graduated_on): local calendar dates 'YYYY-MM-DD'.
--   * Money: integer cents. Hourly wage = wage_cents; other pay bases = pay_amount_cents + pay_basis.
--   * Schema changes: bump SCHEMA_VERSION in db.ts. There is no migration runner yet.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS cohorts (
  id            INTEGER PRIMARY KEY,
  airtable_id   TEXT UNIQUE,
  name          TEXT NOT NULL,
  graduated_on  TEXT                      -- ISO date; display only. The milestone anchor is people.graduated_on.
);

CREATE TABLE IF NOT EXISTS people (
  id            INTEGER PRIMARY KEY,
  airtable_id   TEXT UNIQUE,
  first_name    TEXT NOT NULL,            -- first name only: enough for templates, less to leak
  lang          TEXT NOT NULL DEFAULT 'en' CHECK (lang IN ('en','es')),
  tz            TEXT NOT NULL DEFAULT 'America/Los_Angeles',
  cohort_id     INTEGER REFERENCES cohorts(id),
  -- Their `End Date`. Anchor for g1m/g3m/g6m/g1y. NULL = no check-ins.
  graduated_on  TEXT,
  -- From their `Status`. Only 'graduate' is eligible for check-ins.
  program_status TEXT CHECK (program_status IN ('graduate','other')),
  -- 0 = speaks neither English nor Spanish: no bot texts, staff task instead.
  lang_supported INTEGER NOT NULL DEFAULT 1 CHECK (lang_supported IN (0,1)),
  -- Sensitive by proxy (a reentry/recovery partner name reveals status). Local only:
  -- never sent to the LLM, the task sink, or Bot· tables. Leave NULL unless staff need it.
  case_mgr_org  TEXT,
  -- active: may be texted (if consent ok). paused: staff hold. opted_out: STOP received.
  -- unreachable: wrong number / repeated delivery failure. erased: PII removed on request.
  -- do_not_contact: their `Do Not Contact` box is checked. No texts at all, not even the consent ask.
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','paused','opted_out','unreachable','do_not_contact','erased')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Phone numbers change. Never update a row in place: deactivate it and insert a new one.
CREATE TABLE IF NOT EXISTS contact_channels (
  id            INTEGER PRIMARY KEY,
  person_id     INTEGER NOT NULL REFERENCES people(id),
  kind          TEXT NOT NULL CHECK (kind IN ('imessage','sms')),
  e164          TEXT NOT NULL,
  is_primary    INTEGER NOT NULL DEFAULT 1,
  active        INTEGER NOT NULL DEFAULT 1,
  source        TEXT,                     -- airtable | staff | self_reported
  fail_count    INTEGER NOT NULL DEFAULT 0,   -- consecutive send failures
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  deactivated_at TEXT
);
-- A number maps to at most one person while active (inbound routing depends on it).
CREATE UNIQUE INDEX IF NOT EXISTS contact_active_number
  ON contact_channels(e164) WHERE active = 1;
CREATE UNIQUE INDEX IF NOT EXISTS contact_one_primary
  ON contact_channels(person_id) WHERE active = 1 AND is_primary = 1;
CREATE INDEX IF NOT EXISTS contact_by_person ON contact_channels(person_id);

CREATE TABLE IF NOT EXISTS conversations (
  id            INTEGER PRIMARY KEY,
  person_id     INTEGER NOT NULL REFERENCES people(id),
  -- consent: first-contact opt-in. checkin: milestone flow. inbound: grad texted first.
  -- intro_target / intro_confirm: the two short asks of an intro.
  kind          TEXT NOT NULL DEFAULT 'checkin'
                CHECK (kind IN ('consent','checkin','inbound','intro_target','intro_confirm')),
  checkin_id    INTEGER,                  -- checkins.id (no FK: checkins is declared below)
  intro_id      INTEGER,                  -- intros.id
  state         TEXT NOT NULL,
  ctx_json      TEXT NOT NULL DEFAULT '{}',   -- the context-card slice this conversation used (audit)
  nudges_sent   INTEGER NOT NULL DEFAULT 0,
  last_out_at   TEXT,                     -- timeouts count from here
  expires_at    TEXT,
  closed_at     TEXT,
  close_reason  TEXT,                     -- done | timeout | stop | review | staff_takeover | superseded
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
-- One active conversation per person. Anything else that is due waits in its own table.
CREATE UNIQUE INDEX IF NOT EXISTS one_active_conversation
  ON conversations(person_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS conversations_expiring
  ON conversations(expires_at) WHERE closed_at IS NULL;

-- Raw texts stay local. Purge body + llm_json after 12 months (keep the row for audit).
CREATE TABLE IF NOT EXISTS messages (
  id              INTEGER PRIMARY KEY,
  conversation_id INTEGER REFERENCES conversations(id),
  person_id       INTEGER REFERENCES people(id),
  direction       TEXT NOT NULL CHECK (direction IN ('in','out')),
  body            TEXT NOT NULL,
  template_id     TEXT,                   -- outbound: which i18n template (never free-form)
  llm_json        TEXT,
  provider_id     TEXT UNIQUE,            -- inbound dedupe (chat.db GUID). NULL for local iMessage sends.
  -- Outbound idempotency: e.g. 'checkin:42:ask', 'checkin:42:nudge1'. Insert BEFORE sending;
  -- a crash + restart can then never double-text someone.
  dedupe_key      TEXT UNIQUE,
  status          TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','queued','sent','failed')),
  at              TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS messages_by_person ON messages(person_id, at);
CREATE INDEX IF NOT EXISTS messages_by_conversation ON messages(conversation_id);

-- Append-only. Current consent = latest row per (person_id, type). No row = no consent.
CREATE TABLE IF NOT EXISTS consent_events (
  id            INTEGER PRIMARY KEY,
  person_id     INTEGER NOT NULL REFERENCES people(id),
  -- texts: any message at all. intro: be matched / share number. wage_stats: wage counted
  -- in k>=5 averages. employer_contact: we may ask their employer about them (pulse).
  -- outreach: said yes to "stay connected" (follow-up form); basis for the ONE consent ask only.
  -- funder_share: HSA consent waiver; person-level rows may go in an HSA export.
  -- Neither outreach nor funder_share ever allows a send. See docs/data-layer.md §8.
  type          TEXT NOT NULL
                CHECK (type IN ('texts','intro','wage_stats','employer_contact','outreach','funder_share')),
  granted       INTEGER NOT NULL CHECK (granted IN (0,1)),
  -- intake_form | text_reply | no_reply | staff | airtable_dnc | followup_form | hsa_waiver
  source        TEXT NOT NULL,
  wording       TEXT,                     -- version of the consent copy they saw, e.g. 'intake-2026-11'
  message_id    INTEGER REFERENCES messages(id),
  at            TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS consent_latest ON consent_events(person_id, type, id);

CREATE TABLE IF NOT EXISTS employers (
  id                  INTEGER PRIMARY KEY,
  airtable_id         TEXT UNIQUE,
  name                TEXT NOT NULL,
  partnership_level   TEXT,                 -- from `Partnership Level`, classified on pull
  leads_ok            INTEGER NOT NULL DEFAULT 1 CHECK (leads_ok IN (0,1)),  -- 0 = never offered as a job lead
  pulse_contact_e164  TEXT
);

CREATE TABLE IF NOT EXISTS job_leads (
  id            INTEGER PRIMARY KEY,
  airtable_id   TEXT UNIQUE,
  employer_id   INTEGER NOT NULL REFERENCES employers(id),
  role          TEXT NOT NULL,
  wage_cents    INTEGER,
  lang          TEXT CHECK (lang IN ('en','es','both')),
  active        INTEGER NOT NULL DEFAULT 1,
  expires_on    TEXT                      -- stale leads cost trust; hide after this date
);

-- Job history. Derived from answers and legacy cells; it does NOT drive the schedule
-- (milestones count from people.graduated_on). One open row per person.
-- New employer reported => close the old row (ended_on, end_reason='changed_job') and insert a new one.
CREATE TABLE IF NOT EXISTS placements (
  id            INTEGER PRIMARY KEY,
  airtable_id   TEXT UNIQUE,
  person_id     INTEGER NOT NULL REFERENCES people(id),
  employer_id   INTEGER REFERENCES employers(id),
  employer_text TEXT,                     -- as reported, when not one of the partner employers
  role          TEXT,
  started_on    TEXT,                     -- ISO date when known
  ended_on      TEXT,
  end_reason    TEXT,                     -- changed_job | quit | laid_off | fired | unknown
  wage_cents    INTEGER,
  wage_source   TEXT,                     -- intake | checkin | employer | staff
  source        TEXT NOT NULL DEFAULT 'checkin'  -- airtable | checkin | staff | legacy
                CHECK (source IN ('airtable','checkin','staff','legacy')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_placement
  ON placements(person_id) WHERE ended_on IS NULL;
CREATE INDEX IF NOT EXISTS placements_by_person ON placements(person_id);

-- One row per (person, milestone). Milestones count from graduation (people.graduated_on).
-- Bot facts and staff corrections live in separate columns: reports use COALESCE(staff_*, bot
-- value). Nothing is last-write-wins. Pushed to `Bot· Check-ins` (airtable_id = that row).
CREATE TABLE IF NOT EXISTS checkins (
  id            INTEGER PRIMARY KEY,
  person_id     INTEGER NOT NULL REFERENCES people(id),
  placement_id  INTEGER REFERENCES placements(id),   -- optional link to job history
  -- g1m / g3m / g6m / g1y: 1 / 3 / 6 / 12 calendar months after graduation.
  -- pulse: employer-side (stubbed in v1).
  milestone     TEXT NOT NULL
                CHECK (milestone IN ('g1m','g3m','g6m','g1y','pulse')),
  due_on        TEXT NOT NULL,            -- local date
  status        TEXT NOT NULL DEFAULT 'due'
                CHECK (status IN ('due','sent','answered','no_response','review','skipped')),
  -- stale | superseded | no_consent | opted_out | staff_done (their cell already filled) |
  -- language (neither en nor es) | backfill
  skip_reason   TEXT,
  employed      TEXT CHECK (employed IN ('yes','no','unclear')),
  same_employer INTEGER,                  -- 1 = same employer as the last answered check-in, 0 = moved, NULL = unknown
  employer_id   INTEGER REFERENCES employers(id),   -- exact normalized match to a partner only
  employer_text TEXT,                     -- employer as the grad wrote it, trimmed
  job_title     TEXT,
  wage_cents    INTEGER,                  -- hourly only; NULL when pay is not hourly
  pay_basis     TEXT CHECK (pay_basis IN ('hour','day','week','month','year','gig','unknown')),
  pay_amount_cents INTEGER,               -- amount per pay_basis, as stated (never converted by guess)
  hours_per_week REAL,
  ft_pt         TEXT CHECK (ft_pt IN ('ft','pt','not_working')),
  job_started_on TEXT,                    -- local date
  job_started_precision TEXT CHECK (job_started_precision IN ('day','month')),
  needs_help    INTEGER,
  confidence    REAL,
  needs_review  INTEGER NOT NULL DEFAULT 0 CHECK (needs_review IN (0,1)),
  -- JSON array: low_confidence | wage_out_of_band | pay_not_hourly | unparsed | conflict
  review_reasons TEXT NOT NULL DEFAULT '[]',
  source        TEXT NOT NULL DEFAULT 'text' CHECK (source IN ('text','staff','employer','legacy')),
  -- Pulled from `Bot· Check-ins` "Staff:" columns.
  staff_employed   TEXT CHECK (staff_employed IN ('yes','no')),
  staff_wage_cents INTEGER,
  -- Staff gate for writing into their check-in block (pulled from `Bot· Check-ins` Decision).
  staff_decision   TEXT CHECK (staff_decision IN ('approve','approve_overwrite','reject')),
  staff_decided_at TEXT,
  writeback_status TEXT CHECK (writeback_status IN ('pending','done','conflict','skipped','error')),
  written_back_at  TEXT,
  airtable_id   TEXT UNIQUE,              -- `Bot· Check-ins` record id, once pushed
  sent_at       TEXT,
  answered_at   TEXT
);
-- One check-in per person per graduation milestone. pulse may repeat.
CREATE UNIQUE INDEX IF NOT EXISTS checkins_one_per_milestone
  ON checkins(person_id, milestone) WHERE milestone <> 'pulse';
CREATE INDEX IF NOT EXISTS checkins_due ON checkins(status, due_on);
CREATE INDEX IF NOT EXISTS checkins_by_person ON checkins(person_id);
CREATE INDEX IF NOT EXISTS checkins_writeback
  ON checkins(writeback_status) WHERE staff_decision IS NOT NULL;

-- Intro state lives here, NOT in a long-running conversation (that would block check-ins).
CREATE TABLE IF NOT EXISTS intros (
  id              INTEGER PRIMARY KEY,
  requester_id    INTEGER NOT NULL REFERENCES people(id),
  target_id       INTEGER REFERENCES people(id),
  reason          TEXT,
  state           TEXT NOT NULL DEFAULT 'matching'
                  CHECK (state IN ('matching','awaiting_staff','target_asked','requester_confirm','connected','closed')),
  staff_approved  INTEGER,
  -- Internal only. The requester is always told "no match right now", whatever the reason.
  close_reason    TEXT CHECK (close_reason IN ('no_match','staff_rejected','target_declined',
                    'target_no_reply','requester_declined','expired','opt_out','done')),
  expires_at      TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (target_id IS NULL OR target_id <> requester_id)
);
-- One intro at a time per requester; a target is only ever asked about one intro at a time.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_intro_per_requester
  ON intros(requester_id) WHERE state NOT IN ('connected','closed');
CREATE UNIQUE INDEX IF NOT EXISTS one_open_ask_per_target
  ON intros(target_id) WHERE state IN ('target_asked','requester_confirm');

-- Staff work items. Local row is the truth; a TaskSink (monday.com / Airtable / console)
-- shows it to staff and reports status changes back. See src/sync/taskSink.ts.
CREATE TABLE IF NOT EXISTS tasks (
  id            INTEGER PRIMARY KEY,
  person_id     INTEGER REFERENCES people(id),
  checkin_id    INTEGER REFERENCES checkins(id),
  intro_id      INTEGER REFERENCES intros(id),
  type          TEXT NOT NULL
                CHECK (type IN ('lost_job','needs_help','review','intro_approve','wrong_number','sync_error','system','gift_card')),
  priority      TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent','normal','low')),
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','dismissed')),
  resolution    TEXT,                     -- intro_approve: approved | rejected
  note          TEXT,                     -- staff-facing; no raw message text, no phone numbers
  sink          TEXT,                     -- monday | airtable | console
  external_id   TEXT,                     -- item id in the sink, once pushed
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at   TEXT,
  UNIQUE (sink, external_id)
);
-- Don't stack duplicate open alerts for the same person.
CREATE UNIQUE INDEX IF NOT EXISTS one_open_task_per_person_type
  ON tasks(person_id, type) WHERE status = 'open' AND person_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_open ON tasks(status, priority);

-- Sync queue. target says where the row goes. Airtable pushes are batched 10 records/call
-- (table_name 'checkins' -> `Bot· Check-ins`).
CREATE TABLE IF NOT EXISTS outbox (
  id              INTEGER PRIMARY KEY,
  target          TEXT NOT NULL DEFAULT 'airtable' CHECK (target IN ('airtable','task_sink')),
  table_name      TEXT NOT NULL,
  row_id          INTEGER NOT NULL,
  urgent          INTEGER NOT NULL DEFAULT 0,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error      TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (target, table_name, row_id)
);

-- Cursors and counters, e.g. 'imessage_cursor', 'airtable_calls:2026-11', 'monday_calls:2026-11-27'.
-- Airtable schema pins: 'airtable_field_ids' (JSON key -> live field id), 'airtable_schema_hash'.
CREATE TABLE IF NOT EXISTS sync_state (
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL
);
