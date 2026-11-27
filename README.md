# Still There?

**Boardy for Farming Hope grads.** A bilingual (EN/ES) texting agent that checks in with
alumni after they're hired, gives them something back (peer intros, job leads, pay averages),
and writes retention + wage data into Farming Hope's Airtable.

> Farming Hope places 71% of grads. Nobody knows if they stay. This finds out.

Full design: [docs/design.md](docs/design.md)

## How it works

```
Airtable (grads + hire dates) → day 30/90/180 due
  → iMessage in their language → grad replies "sí, sigo en Tartine, $24"
  → free LLM reads reply → strict JSON (zod)
  → SQLite → batched sync → Airtable "Bot·" tables → retention % + at-risk list
```

## Stack

| Piece | Job |
|---|---|
| `spectrum-ts` + `@spectrum-ts/imessage-local` | iMessage send/receive (macOS) |
| Twilio (stub) | SMS fallback after 10DLC |
| AI SDK + `@openrouter/ai-sdk-provider` + zod | Free models, strict JSON |
| `node:sqlite` | Source of truth: state, consent, messages |
| `node-cron` | Milestone sweep |
| `airtable` + `bottleneck` | Rate-limited sync (5 req/s, ~600 calls/month) |

## Run

```bash
npm install
cp .env.example .env
npm start
```

Needs Node ≥ 22.5. iMessage channel needs macOS with Full Disk Access.

## Safety rules

- The LLM only **reads** replies. Every outbound message is a template.
- LLM sees reply text only — no names or phones.
- Confidence < 0.7 or "unclear" → staff review, never a guess.
- Consent checked before every send. STOP / ALTO / BAJA works anywhere.
- Every intro: staff approval + both sides say yes.
- Never store parole or legal status. Demo uses fake data only.
