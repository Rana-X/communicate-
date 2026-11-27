-- Still There? — local source of truth (SQLite via node:sqlite).
-- Airtable gets a mirror of selected tables (see docs/design.md §5).
-- Never store parole or legal status.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS cohorts (
  id            INTEGER PRIMARY KEY,
  airtable_id   TEXT UNIQUE,
  name          TEXT NOT NULL,
  graduated_on  TEXT                      -- ISO date
);

CREATE TABLE IF NOT EXISTS people (
  id            INTEGER PRIMARY KEY,
  airtable_id   TEXT UNIQUE,
  first_name    TEXT NOT NULL,
  lang          TEXT NOT NULL DEFAULT 'en' CHECK (lang IN ('en','es')),
  cohort_id     INTEGER REFERENCES cohorts(id),
  case_mgr_org  TEXT,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','opted_out')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS contact_channels (
  id            INTEGER PRIMARY KEY,
  person_id     INTEGER NOT NULL REFERENCES people(id),
  kind          TEXT NOT NULL CHECK (kind IN ('imessage','sms')),
  e164          TEXT NOT NULL,
  is_primary    INTEGER NOT NULL DEFAULT 1,
  UNIQUE (kind, e164)
);

-- Append-only. Current consent = latest row per (person_id, type).
CREATE TABLE IF NOT EXISTS consent_events (
  id            INTEGER PRIMARY KEY,
  person_id     INTEGER NOT NULL REFERENCES people(id),
  type          TEXT NOT NULL CHECK (type IN ('texts','intro','wage_stats')),
  granted       INTEGER NOT NULL,
  source        TEXT NOT NULL,            -- intake_form | text_reply | staff
  message_id    INTEGER REFERENCES messages(id),
  at            TEXT NOT NULL DEFAULT (datetime('now'))
);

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
  lang          TEXT,                     -- en | es | both
  active        INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS placements (
  id            INTEGER PRIMARY KEY,
  airtable_id   TEXT UNIQUE,
  person_id     INTEGER NOT NULL REFERENCES people(id),
  employer_id   INTEGER REFERENCES employers(id),
  role          TEXT,
  started_on    TEXT NOT NULL,            -- ISO date; milestones count from here
  ended_on      TEXT,
  end_reason    TEXT,
  wage_cents    INTEGER,
  wage_source   TEXT                      -- intake | checkin | employer | staff
);

CREATE TABLE IF NOT EXISTS checkins (
  id            INTEGER PRIMARY KEY,
  person_id     INTEGER NOT NULL REFERENCES people(id),
  placement_id  INTEGER REFERENCES placements(id),
  milestone     TEXT NOT NULL CHECK (milestone IN ('d30','d90','d180','d365','pulse')),
  due_at        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'due'
                CHECK (status IN ('due','sent','answered','no_response','review','skipped')),
  employed      TEXT CHECK (employed IN ('yes','no','unclear')),
  wage_cents    INTEGER,
  needs_help    INTEGER,
  confidence    REAL,
  answered_at   TEXT,
  UNIQUE (placement_id, milestone)
);

CREATE TABLE IF NOT EXISTS conversations (
  id            INTEGER PRIMARY KEY,
  person_id     INTEGER NOT NULL REFERENCES people(id),
  state         TEXT NOT NULL,
  ctx_json      TEXT NOT NULL DEFAULT '{}',
  expires_at    TEXT,
  closed_at     TEXT,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
-- One active conversation per person.
CREATE UNIQUE INDEX IF NOT EXISTS one_active_conversation
  ON conversations(person_id) WHERE closed_at IS NULL;

-- Raw texts stay local. Purge after 12 months.
CREATE TABLE IF NOT EXISTS messages (
  id              INTEGER PRIMARY KEY,
  conversation_id INTEGER REFERENCES conversations(id),
  person_id       INTEGER REFERENCES people(id),
  direction       TEXT NOT NULL CHECK (direction IN ('in','out')),
  body            TEXT NOT NULL,
  llm_json        TEXT,
  provider_id     TEXT UNIQUE,            -- dedupe inbound
  at              TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS intros (
  id              INTEGER PRIMARY KEY,
  requester_id    INTEGER NOT NULL REFERENCES people(id),
  target_id       INTEGER REFERENCES people(id),
  reason          TEXT,
  state           TEXT NOT NULL DEFAULT 'matching'
                  CHECK (state IN ('matching','awaiting_staff','target_asked','requester_confirm','connected','closed')),
  staff_approved  INTEGER,
  expires_at      TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tasks (
  id            INTEGER PRIMARY KEY,
  airtable_id   TEXT UNIQUE,
  person_id     INTEGER REFERENCES people(id),
  type          TEXT NOT NULL CHECK (type IN ('lost_job','needs_help','review','intro_approve','sync_error')),
  priority      TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent','normal','low')),
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','dismissed')),
  note          TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Airtable sync queue. Batched 10 records/call.
CREATE TABLE IF NOT EXISTS outbox (
  id            INTEGER PRIMARY KEY,
  table_name    TEXT NOT NULL,
  row_id        INTEGER NOT NULL,
  urgent        INTEGER NOT NULL DEFAULT 0,
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (table_name, row_id)
);

CREATE TABLE IF NOT EXISTS sync_state (
  key           TEXT PRIMARY KEY,
  value         TEXT NOT NULL
);
