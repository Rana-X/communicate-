# Still There? — 4-minute demo script

> **"Farming Hope places 71% of grads. Nobody knows if they stay. This finds out — and gives grads a reason to answer."**

Fake data only: 20 seeded fake alumni. Demo person **#9** is due their **3-month check-in in 2 days**.

## Setup checklist (do 30 min before)

- [ ] Node ≥ 22.13, `npm install` done, on branch `feat/event-mvp`.
- [ ] `.env` filled (names only here, never paste values in slides or chat):
  - `SPECTRUM_PROJECT_ID`, `SPECTRUM_PROJECT_SECRET` (Photon project)
  - `OPENROUTER_API_KEY`, `LLM_MODEL` = a `:free` model (fake data only)
  - `AIRTABLE_TOKEN`, `AIRTABLE_BASE_ID` = **sandbox** base, never Farming Hope's
  - `MONDAY_API_TOKEN`, `MONDAY_BOARD_ID`, `MONDAY_NOTIFY_USER_IDS` = **sandbox** board
  - `STAFF_FIRST_NAME`, `STAFF_PHONE` = demo values · `DB_PATH=./data/demo.db`
- [ ] Sandbox base built once: `AIRTABLE_SANDBOX_TOKEN=… npm run sandbox:base -- --base <sandbox id>`
- [ ] Airtable open on `Bot· Check-ins` → view **To approve**. monday board open in a 2nd tab.
- [ ] **Judge phones added** on app.photon.codes → project → **Users** (iPhones only, ≤ 10).
- [ ] **Stop every other listener** on this Photon project (only ONE allowed; two split the stream):
  Ctrl+C any `spectrum-echo`, `imessage-smoke` or other `npm start`. Check: `ps aux | grep tsx`.
- [ ] Demo inside **9:00–20:00 local** (send window). Outside it, sends wait.
- [ ] Terminal font big. Phone on Do Not Disturb **off**, sound on.

## Run order

### A. Console mode first (safe, no network) — rehearse, and keep as fallback

```bash
DB_PATH=./data/demo.db npm run seed -- --reset --demo-phone +14155550199 --lang es
DB_PATH=./data/demo.db CHANNEL=console TASK_SINK=console npm start -- --days 2
```

Type replies as `number: text`:

```
+14155550199: sí
+14155550199: 24
+14155550199: bien
+14155550199: 3
```

- Expect `→ +14155550199: …3 meses… ¿sigues trabajando en Sunrise Bakery?`
- Then wage ask → how-are-you → menu (1 pay average · 2 job leads · 3 meet an alum).
- Console prints the `gift_card` and `intro_approve` tasks.

### B. Live iMessage (the real demo)

```bash
npm run seed -- --reset --demo-phone <judge iPhone, +1…> --lang es
CHANNEL=imessage TASK_SINK=monday AIRTABLE_PUSH_INTERVAL_MIN=1 npm start -- --days 2
```

- `--days 2` = time travel 2 days → #9's 3-month check-in is due now.
- Single-run alternative: `npm run tick -- --days 2` (verify: `scripts/tick.ts` not built yet; `--now` takes an ISO date, not `+2d`).
- **Inbound-first (Free plan):** if no text arrives in ~10 s, judge texts **"hola"** to **+1 (628) 264-7656**. That opens the thread; the bot then sends the check-in (verify order on Task 11 smoke test).

## Script (what to say · what they see)

| Time | Say | Audience sees |
|---|---|---|
| 0:00 | The pitch line, word for word. | Title slide / README. |
| 0:20 | "City contract targets 80% employed at 3 months. Staff can't call 45 grads 4 times a year." | README "How it works" diagram. |
| 0:40 | "We just fast-forwarded 2 days. Your phone is grad #9." Run B. | Terminal: `channel=imessage`. |
| 0:55 | "Answer like a cook would, in Spanish." | **Judge's phone buzzes.** Spanish 3-month ask naming Sunrise Bakery. |
| 1:15 | Judge replies `sí, sigo en Sunrise, $24, 32 horas`. | Bot answers in Spanish, asks how it's going, then the 1/2/3 menu. |
| 1:45 | "The LLM only **reads** the reply. Every text out is a template." | Terminal: parsed JSON (employed yes, $24/h, 32 h). (verify: log line) |
| 2:05 | "Here's what staff get." | Airtable: new `Bot· Check-ins` row, templated `Summary`. monday: `gift_card` item. |
| 2:35 | Pick **Decision = Approve**. "Staff stay in charge." | Within ~1 min: **their own 3-month columns fill in** (empty cells only). (verify: T16 stretch) |
| 3:05 | `DB_PATH=./data/demo.db npm run report` | "Employed within 3 months" number moves. CSV in `data/funder-<date>.csv`. |
| 3:25 | Judge replies `3` (meet an alum). | monday: `intro_approve` item. "No intro without staff + both sides saying yes." |
| 3:45 | "Grads get pay averages, job leads, intros. Staff get clean data. The city gets the number." | Close. |

**Magic moment:** judge's own phone buzzes with a Spanish text → they answer like a person →
a clean row appears in Airtable → one click on Approve fills Farming Hope's real columns.

## If the live line fails

- No buzz in 15 s → judge texts "hola" to +1 (628) 264-7656 (inbound-first).
- Still nothing → check terminal for `NoSpaceError` or auth error. Second listener running? Kill it.
- 30 s rule: Ctrl+C, run **A. Console mode** on the big screen. Same flow, same Airtable row
  (add `TASK_SINK=monday` + Airtable vars to show the board). Say: "Same engine, console channel."
- LLM slow or rate-limited (free tier: 20/min, 50/day) → type short replies (`sí`, `24`) — the fast path skips the LLM.
- Last resort: screenshots of a rehearsal run.

## Likely judge questions

**1. Privacy — these are formerly incarcerated people. Where does their data go?**
- LLM sees **reply text only**. We never add names, phones or ids. Free models = fake data only.
- Airtable read through an **allow-list**. Case notes, infractions, barriers: never requested.
- `Bot· Check-ins` holds no phone, no message text. monday gets first name + task type only.
- Truth lives in SQLite on a Farming Hope–owned Mac. No parole or legal status, ever.

**2. Consent — can they say no?**
- **No consent on file → no text.** First contact is a consent ask from a named staff member.
- **STOP / ALTO / BAJA** works in any state, honored at once, one confirmation text.
- `Do Not Contact` in Airtable blocks even the consent ask. Saying no changes nothing about services.

**3. What happens after the event?**
- Runs on **Farming Hope's own accounts**, not ours. One named staff owner + EN/ES runbook (`docs/runbook.md`).
- Fails loudly: monday alert on errors + outside **heartbeat** email if the Mac dies.
- Free tiers today. Twilio SMS (10DLC) next so Android grads are reached too.
- Next step: one-cohort pilot (~15 grads, 2 weeks) with a written go/no-go.
