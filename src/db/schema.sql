-- Still There? — local source of truth (SQLite via node:sqlite).
-- Airtable gets a mirror of selected tables; staff tasks go to a TaskSink (see docs/design.md §5).
-- Never store parole or legal status.
--
-- Conventions
--   * Timestamps: UTC, ISO-8601 text from datetime('now'). Convert to the person's tz only
--     when deciding whether we may send (scheduler/quietHours.ts).
--   * Dates (started_on, due_on, graduated_on): local calendar dates 'YYYY-MM-DD'.
--   * Money: integer cents per hour.
--   * Schema changes: bump SCHEMA_VERSION in db.ts. There is no migration runner yet.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS cohorts (
  id            INTEGER PRIMARY KEY,
  airtable_id   TEXT UNIQUE,
  name          TEXT NOT NULL,
  graduated_on  TEXT                      -- ISO date; anchor for "placed within N days" metrics
);

CREATE TABLE IF NOT EXISTS people (
  id            INTEGER PRIMARY KEY,
  airtable_id   TEXT UNIQUE,
  first_name    TEXT NOT NULL,            -- first name only: enough for templates, less to leak
  lang          TEXT NOT NULL DEFAULT 'en' CHECK (lang IN ('en','es')),
  tz            TEXT NOT NULL DEFAULT 'America/Los_Angeles',
  cohort_id     INTEGER REFERENCES cohorts(id),
  -- Sensitive by proxy (a reentry/recovery partner name reveals status). Local only:
  -- never sent to the LLM, the task sink, or Bot· tables. Leave NULL unless staff need it.
  case_mgr_org  TEXT,
  -- active: may be texted (if consent ok). paused: staff hold. opted_out: STOP received.
  -- unreachable: wrong number / repeated delivery failure. erased: PII removed on request.
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','paused','opted_out','unreachable','erased')),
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
  ctx_json      TEXT NOT NULL DEFAULT '{}',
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
  type          TEXT NOT NULL CHECK (type IN ('texts','intro','wage_stats','employer_contact')),
  granted       INTEGER NOT NULL CHECK (granted IN (0,1)),
  source        TEXT NOT NULL,            -- intake_form | text_reply | staff
  wording       TEXT,                     -- version of the consent copy they saw, e.g. 'intake-2026-11'
  message_id    INTEGER REFERENCES messages(id),
  at            TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS consent_latest ON consent_events(person_id, type, id);

CREATE TABLE IF NOT EXISTS employers (
  id                  INTEGER PRIMARY KEY,
  airtable_id         TEXT UNIQUE,
  name                TEXT NOT NULL,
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

-- A job. A person can have many over time, but only one OPEN placement drives check-ins.
-- New job reported => close the old row (ended_on, end_reason='changed_job') and insert a new one.
CREATE TABLE IF NOT EXISTS placements (
  id            INTEGER PRIMARY KEY,
  airtable_id   TEXT UNIQUE,
  person_id     INTEGER NOT NULL REFERENCES people(id),
  employer_id   INTEGER REFERENCES employers(id),
  employer_text TEXT,                     -- as reported, when not one of the partner employers
  role          TEXT,
  started_on    TEXT NOT NULL,            -- ISO date; d30/d90/d180/d365 count from here
  ended_on      TEXT,
  end_reason    TEXT,                     -- changed_job | quit | laid_off | fired | unknown
  wage_cents    INTEGER,
  wage_source   TEXT,                     -- intake | checkin | employer | staff
  source        TEXT NOT NULL DEFAULT 'airtable'  -- airtable | checkin | staff
                CHECK (source IN ('airtable','checkin','staff')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_placement
  ON placements(person_id) WHERE ended_on IS NULL;
CREATE INDEX IF NOT EXISTS placements_by_person ON placements(person_id);

-- One row per (placement, milestone). Bot facts and staff corrections live in separate
-- columns: reports use COALESCE(staff_*, bot value). Nothing is last-write-wins.
CREATE TABLE IF NOT EXISTS checkins (
  id            INTEGER PRIMARY KEY,
  person_id     INTEGER NOT NULL REFERENCES people(id),
  placement_id  INTEGER REFERENCES placements(id),   -- NULL only for g* (no job yet) and pulse
  -- d*: days since placement.started_on. g*: days since cohort graduation, for grads with
  -- no placement ("found work yet?"). pulse: employer-side (stubbed in v1).
  milestone     TEXT NOT NULL
                CHECK (milestone IN ('d30','d90','d180','d365','g30','g60','g90','pulse')),
  due_on        TEXT NOT NULL,            -- local date
  status        TEXT NOT NULL DEFAULT 'due'
                CHECK (status IN ('due','sent','answered','no_response','review','skipped')),
  skip_reason   TEXT,                     -- stale | superseded | no_consent | placement_ended | backfill
  employed      TEXT CHECK (employed IN ('yes','no','unclear')),
  same_employer INTEGER,                  -- 1 = still at the placement employer (retention), 0 = moved
  employer_text TEXT,                     -- employer as the grad wrote it
  wage_cents    INTEGER,
  needs_help    INTEGER,
  confidence    REAL,
  source        TEXT NOT NULL DEFAULT 'text' CHECK (source IN ('text','staff','employer')),
  staff_employed   TEXT CHECK (staff_employed IN ('yes','no')),   -- pulled from Airtable "Staff:" columns
  staff_wage_cents INTEGER,
  sent_at       TEXT,
  answered_at   TEXT,
  UNIQUE (placement_id, milestone)
);
-- UNIQUE above does not bite when placement_id IS NULL (NULLs are distinct in SQLite).
CREATE UNIQUE INDEX IF NOT EXISTS checkins_unique_no_placement
  ON checkins(person_id, milestone, due_on) WHERE placement_id IS NULL;
CREATE INDEX IF NOT EXISTS checkins_due ON checkins(status, due_on);
CREATE INDEX IF NOT EXISTS checkins_by_person ON checkins(person_id);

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
                CHECK (type IN ('lost_job','needs_help','review','intro_approve','wrong_number','sync_error','system')),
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

-- Sync queue. target says where the row goes. Airtable pushes are batched 10 records/call.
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
CREATE TABLE IF NOT EXISTS sync_state (
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL
);
