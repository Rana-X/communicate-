# Still There?

**Boardy for Farming Hope grads.** A bilingual (EN/ES) texting agent that checks in with
alumni at 1, 3, 6 and 12 months after graduation, gives them something back (peer intros, job
leads, pay averages), and puts clean employment + wage rows in Farming Hope's Airtable. After a
staff Approve, those answers fill their own check-in columns. Staff alerts go to their monday.com.

> Farming Hope places 71% of grads. Nobody knows if they stay. This finds out.

Full design: [docs/design.md](docs/design.md) · Data layer (what the bot reads and writes in
Airtable): [docs/data-layer.md](docs/data-layer.md)

## How it works

```
Airtable (allow-listed fields: first name, End Date, phone, language, Do Not Contact)
  → g1m / g3m / g6m / g1y due (months after graduation)
  → consent on file? → iMessage in their language → grad replies "sí, sigo en Tartine, $24"
  → LLM reads reply only → strict JSON (zod) → rules normalizer
  → SQLite (truth) → Bot· Check-ins (one clean row per check-in, templated Summary)
           → staff pick Approve → bot fills their check-in columns (empty cells only)
           → "lost my job" / unclear / gift card / intro approval → monday.com board → staff phone
```

## Stack

| Piece | Job |
|---|---|
| `spectrum-ts` (Photon Spectrum cloud, `providers/imessage`) | iMessage send/receive on a managed line (demo: Free shared pool, iPhones only) |
| Twilio (stub) | SMS after 10DLC — the production channel, needed for Android |
| AI SDK 7 (`generateText` + `Output.object`) + `@openrouter/ai-sdk-provider` + zod | Reads replies into strict JSON |
| `node:sqlite` | Source of truth: state, consent, messages |
| `node-cron` | Milestone sweep |
| `airtable` + `bottleneck` | Rate-limited data sync (5 req/s, ~150 calls/month, `typecast` off) |
| monday.com GraphQL API (`TaskSink`) | Staff tasks + notifications (`TASK_SINK=monday`) |

## Run

```bash
npm install
cp .env.example .env
npm start
```

Needs Node ≥ 22.13 (24 LTS recommended). iMessage needs `SPECTRUM_PROJECT_ID` / `SPECTRUM_PROJECT_SECRET`
in `.env`; test with `npx tsx scripts/spectrum-echo.ts` and text the line from a phone added on Photon's Users page.

Schema changed? `npm start` will say so. Before launch, delete `data/*.db` and start again.

## Safety rules

- The LLM only **reads** replies. Every outbound message is a template.
- LLM sees reply text only — we never add names, phones or ids. Free models: fake data only.
- No consent on file → no text. First contact is a consent ask.
- Confidence < 0.7 or "unclear" → staff review, never a guess.
- Consent checked before every send. STOP / ALTO / BAJA works anywhere.
- Every intro: staff approval + both sides say yes. A "no" is never revealed.
- No LLM touches Airtable. The bot reads an allow-list of fields; case notes and other
  sensitive fields are never requested.
- Their columns change only after a staff Approve, and only empty cells.
- Never store parole or legal status. Demo uses fake data only.
