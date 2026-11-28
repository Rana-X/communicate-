/**
 * Consent gate. Current consent per person/type comes from append-only consent_events
 * (latest row by id). `canSend` is checked before EVERY send. See docs/design.md §13 and
 * docs/data-layer.md §8.
 *
 * The send window (quiet hours) is NOT checked here: canSend has no clock. tick enforces it for
 * bot-initiated sends; replies to a person's own text go immediately (Ruling R12).
 */
import type { DatabaseSync } from "node:sqlite";
import { closeConversation, getActiveConversation } from "../db/repos/conversations.js";
import { getPerson, primaryChannel, setPersonStatus } from "../db/repos/people.js";
import type { PersonStatus } from "../db/types.js";
import type { SendPurpose } from "../fsm/states.js";

export type ConsentType =
  | "texts"
  | "intro"
  | "wage_stats"
  | "employer_contact"
  | "outreach"
  | "funder_share";

export type Gate =
  | { ok: true }
  | {
      ok: false;
      reason:
        | "do_not_contact"
        | "no_consent"
        | "opted_out"
        | "paused"
        | "unreachable"
        | "erased"
        | "lang_unsupported"
        | "no_channel";
    };

/** Append one consent row. Rows are never updated or deleted. */
export function recordConsent(
  db: DatabaseSync,
  e: {
    personId: number;
    type: ConsentType;
    granted: boolean;
    source: string;
    wording?: string;
    messageId?: number;
  },
  at: string,
): void {
  db.prepare(
    `INSERT INTO consent_events(person_id, type, granted, source, wording, message_id, at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(e.personId, e.type, e.granted ? 1 : 0, e.source, e.wording ?? null, e.messageId ?? null, at);
}

/**
 * Latest row for (person, type); null = no row. For `texts`, `airtable_dnc` rows are an audit
 * trail only: the Do Not Contact block lives in people.status, so unchecking it in Airtable
 * returns the person to "no consent on file".
 */
export function currentConsent(db: DatabaseSync, personId: number, type: ConsentType): boolean | null {
  const row = db
    .prepare(
      `SELECT granted FROM consent_events
       WHERE person_id = ? AND type = ? AND NOT (type = 'texts' AND source = 'airtable_dnc')
       ORDER BY id DESC LIMIT 1`,
    )
    .get(personId, type) as { granted: number } | undefined;
  return row ? row.granted === 1 : null;
}

/**
 * Whether a text of this purpose may go to this person now (send window aside, R12).
 * Order (R11, design §13): do_not_contact → no channel → status → lang_supported → texts consent.
 * `stop_confirm` and `compliance` (HELP / crisis, R14) are blocked only by do_not_contact,
 * no channel, erased and unreachable.
 */
export function canSend(db: DatabaseSync, personId: number, purpose: SendPurpose): Gate {
  const person = getPerson(db, personId);
  if (!person) throw new Error(`canSend: no person ${personId}`);
  const exempt = purpose === "stop_confirm" || purpose === "compliance";

  if (person.status === "do_not_contact") return { ok: false, reason: "do_not_contact" };
  if (!primaryChannel(db, personId)) return { ok: false, reason: "no_channel" };
  if (person.status === "erased") return { ok: false, reason: "erased" };
  if (person.status === "unreachable") return { ok: false, reason: "unreachable" };
  if (exempt) return { ok: true };
  if (person.status === "paused") return { ok: false, reason: "paused" };
  if (person.status === "opted_out") return { ok: false, reason: "opted_out" };
  if (person.lang_supported === 0) return { ok: false, reason: "lang_unsupported" };

  const texts = currentConsent(db, personId, "texts");
  // consent_ask: only while nothing is on file (a decline, or a grant, means never ask again).
  // A grant also returns `no_consent` here: the brief fixes the Gate codes, so read it as
  // "the consent ask is not allowed", not "no consent on file".
  if (purpose === "consent_ask") return texts === null ? { ok: true } : { ok: false, reason: "no_consent" };
  // checkin / reply
  return texts === true ? { ok: true } : { ok: false, reason: "no_consent" };
}

/** STOP / ALTO: texts declined + status opted_out. Never downgrades do_not_contact or erased. */
export function applyStop(db: DatabaseSync, personId: number, at: string, messageId?: number): void {
  recordConsent(db, { personId, type: "texts", granted: false, source: "text_reply", messageId }, at);
  const status = getPerson(db, personId)?.status;
  if (status !== undefined && status !== "do_not_contact" && status !== "erased") {
    setPersonStatus(db, personId, "opted_out", at);
  }
}

/**
 * START: texts granted. Lifts only a bot opt-out: never do_not_contact (staff's wider flag),
 * a staff pause, erased or unreachable. Under do_not_contact / erased no row is written, so a
 * later DNC uncheck returns the person to their pre-DNC state, not straight to check-ins.
 */
export function applyStart(db: DatabaseSync, personId: number, at: string, messageId?: number): void {
  const status = getPerson(db, personId)?.status;
  if (status === "do_not_contact" || status === "erased") return;
  recordConsent(db, { personId, type: "texts", granted: true, source: "text_reply", messageId }, at);
  if (status === "opted_out") setPersonStatus(db, personId, "active", at);
}

/**
 * Airtable signals (data-layer §8). Idempotent: writes only when a signal changed. "Changed" is
 * judged against the last row from that same source, so a repeated sync never overrides a
 * later reply by text (e.g. a stale "stay connected: no" after the person texted YES).
 */
export function applyAirtableSignals(
  db: DatabaseSync,
  personId: number,
  s: { doNotContact: boolean; hsaWaiver: boolean; stayConnected?: "yes" | "no" | null },
  at: string,
): void {
  const person = getPerson(db, personId);
  if (!person) throw new Error(`applyAirtableSignals: no person ${personId}`);

  if (s.doNotContact) {
    // Erasure is terminal; DNC on top of it changes nothing.
    if (person.status !== "do_not_contact" && person.status !== "erased") {
      // The audit row remembers the status DNC replaces (`wording` = "prev:<status>"), so an
      // uncheck can restore it. `wording` is otherwise the consent-copy version; DNC rows have none.
      recordConsent(
        db,
        {
          personId,
          type: "texts",
          granted: false,
          source: "airtable_dnc",
          wording: `${PREV}${person.status}`,
        },
        at,
      );
      setPersonStatus(db, personId, "do_not_contact", at);
      // A staff flag, not the person's STOP.
      const conv = getActiveConversation(db, personId);
      if (conv) closeConversation(db, conv.id, "staff_takeover", at);
    }
  } else if (person.status === "do_not_contact") {
    // Block lifted only; no consent row. Restore the pre-DNC status (never resurrect an opt-out).
    setPersonStatus(db, personId, statusAfterDnc(db, personId), at);
  }

  if (s.hsaWaiver && lastFromSource(db, personId, "funder_share", "hsa_waiver") !== true) {
    recordConsent(db, { personId, type: "funder_share", granted: true, source: "hsa_waiver" }, at);
  }

  if (s.stayConnected === "yes" && lastFromSource(db, personId, "outreach", "followup_form") !== true) {
    recordConsent(db, { personId, type: "outreach", granted: true, source: "followup_form" }, at);
  }
  if (s.stayConnected === "no" && lastFromSource(db, personId, "texts", "followup_form") !== false) {
    recordConsent(db, { personId, type: "texts", granted: false, source: "followup_form" }, at);
  }
}

const PREV = "prev:";
const RESTORABLE: readonly PersonStatus[] = ["active", "paused", "opted_out", "unreachable"];

/**
 * Status to restore when Do Not Contact is unchecked: the one the last DNC row replaced
 * (default `active` for rows without it), or `opted_out` if the person texted STOP while
 * flagged (applyStart writes no row under DNC, so any later text_reply texts=0 row is a STOP).
 */
function statusAfterDnc(db: DatabaseSync, personId: number): PersonStatus {
  const dnc = db
    .prepare(
      `SELECT id, wording FROM consent_events
       WHERE person_id = ? AND type = 'texts' AND source = 'airtable_dnc'
       ORDER BY id DESC LIMIT 1`,
    )
    .get(personId) as { id: number; wording: string | null } | undefined;
  const stopSince = db
    .prepare(
      `SELECT 1 FROM consent_events
       WHERE person_id = ? AND type = 'texts' AND source = 'text_reply' AND granted = 0 AND id > ?
       LIMIT 1`,
    )
    .get(personId, dnc?.id ?? 0);
  if (stopSince) return "opted_out";
  const prev = dnc?.wording?.startsWith(PREV) ? dnc.wording.slice(PREV.length) : null;
  return RESTORABLE.find((st) => st === prev) ?? "active";
}

function lastFromSource(
  db: DatabaseSync,
  personId: number,
  type: ConsentType,
  source: string,
): boolean | null {
  const row = db
    .prepare(
      `SELECT granted FROM consent_events WHERE person_id = ? AND type = ? AND source = ?
       ORDER BY id DESC LIMIT 1`,
    )
    .get(personId, type, source) as { granted: number } | undefined;
  return row ? row.granted === 1 : null;
}
