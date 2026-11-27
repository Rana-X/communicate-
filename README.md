# Still There?

**Boardy for Farming Hope grads.** A bilingual (EN/ES) texting agent that checks in with
alumni after they're hired, gives them something back (peer intros, job leads, pay averages),
and writes retention + wage data into Farming Hope's Airtable. Staff alerts go to their monday.com.

> Farming Hope places 71% of grads. Nobody knows if they stay. This finds out.

Full design: [docs/design.md](docs/design.md)

## How it works

```
Airtable (grads + hire dates) → day 30/90/180/365 due
  → consent on file? → iMessage in their language → grad replies "sí, sigo en Tartine, $24"
  → LLM reads reply → strict JSON (zod)
  → SQLite → batched sync → Airtable "Bot·" tables → retention % + at-risk list
           → "lost my job" / unclear / intro approval → monday.com board → staff phone
```

## Stack

| Piece | Job |
|---|---|
| `spectrum-ts` + `@spectrum-ts/imessage-local` | iMessage send/receive (macOS, iPhones only) |
| Twilio (stub) | SMS after 10DLC — the production channel, needed for Android |
| AI SDK 7 (`generateText` + `Output.object`) + `@openrouter/ai-sdk-provider` + zod | Reads replies into strict JSON |
| `node:sqlite` | Source of truth: state, consent, messages |
| `node-cron` | Milestone sweep |
| `airtable` + `bottleneck` | Rate-limited data sync (5 req/s, ≤ 600 calls/month) |
| monday.com GraphQL API (`TaskSink`) | Staff tasks + notifications (`TASK_SINK=monday`) |

## Run

```bash
npm install
cp .env.example .env
npm start
```

Needs Node ≥ 22.13 (24 LTS recommended). The iMessage channel needs macOS, Messages signed in
to an Apple ID, Full Disk Access and Automation permission.

Schema changed? `npm start` will say so. Before launch, delete `data/*.db` and start again.

## Safety rules

- The LLM only **reads** replies. Every outbound message is a template.
- LLM sees reply text only — we never add names, phones or ids. Free models: fake data only.
- No consent on file → no text. First contact is a consent ask.
- Confidence < 0.7 or "unclear" → staff review, never a guess.
- Consent checked before every send. STOP / ALTO / BAJA works anywhere.
- Every intro: staff approval + both sides say yes. A "no" is never revealed.
- Never store parole or legal status. Demo uses fake data only.
