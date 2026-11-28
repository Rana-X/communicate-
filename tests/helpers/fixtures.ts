import type { DatabaseSync } from "node:sqlite";
import { recordConsent } from "../../src/compliance/consent.js";
import { insertAnsweredCheckin } from "../../src/db/repos/checkins.js";
import { addChannel, insertPerson } from "../../src/db/repos/people.js";
import type { Lang } from "../../src/db/types.js";
import type { EngineDeps } from "../../src/fsm/engine.js";
import { createNlu, type ExtractFn } from "../../src/nlu/index.js";
import type { Clock } from "../../src/util/clock.js";
import { FakeChannel } from "./fakeChannel.js";

/** When fixtures were created: before every test instant. */
const SETUP_AT = "2026-09-01T18:00:00.000Z";

/**
 * One graduate: first name "Maria", graduated 2026-09-01 (g3m due 2026-12-01), texts consent
 * granted by default (`consent: null` = nothing on file). `employerKnown` (default true) adds an
 * answered legacy g1m at "Sunrise Bakery" ($20/h).
 */
export function makePerson(
  db: DatabaseSync,
  o: { lang?: Lang; consent?: boolean | null; phone?: string; employerKnown?: boolean; firstName?: string } = {},
): { personId: number; phone: string } {
  const phone = o.phone ?? "+14155550101";
  const personId = insertPerson(
    db,
    { firstName: o.firstName ?? "Maria", lang: o.lang ?? "en", graduatedOn: "2026-09-01", programStatus: "graduate" },
    SETUP_AT,
  );
  addChannel(db, personId, phone, SETUP_AT, { source: "airtable" });
  const consent = o.consent === undefined ? true : o.consent;
  if (consent !== null) {
    recordConsent(db, { personId, type: "texts", granted: consent, source: "text_reply" }, SETUP_AT);
  }
  if (o.employerKnown ?? true) {
    insertAnsweredCheckin(db, {
      personId,
      milestone: "g1m",
      dueOn: "2026-10-01",
      answeredAt: "2026-10-02T18:00:00.000Z",
      source: "legacy",
      patch: { employed: "yes", employer_text: "Sunrise Bakery", wage_cents: 2000, pay_basis: "hour" },
    });
  }
  return { personId, phone };
}

/** Engine deps over a FakeChannel. No extractor = offline NLU (fast path only). */
export function makeDeps(
  db: DatabaseSync,
  clock: Clock,
  o: { extract?: ExtractFn } = {},
): EngineDeps & { channel: FakeChannel } {
  return {
    db,
    clock,
    channel: new FakeChannel(),
    nlu: createNlu({ extract: o.extract }),
    cfg: {
      staffName: "Sam",
      staffPhone: "(415) 555-0100",
      orgName: "Farming Hope",
      sendWindow: { start: 9, end: 20 },
      maxSendsPerHour: 20,
    },
  };
}
