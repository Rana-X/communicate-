# Still There? — what to show (3 min)

**Pitch:** Farming Hope places 71% of grads in jobs. Nobody knows if they stay — and funding depends on it.
Still There? texts every grad at 1, 3, 6 and 12 months, in English or Spanish, and writes the answers straight into a table.

---

## 1. The conversation (3 months after graduation)

> **Bot:** Hi Rana, Sam here. It's been 3 months since you graduated! Are you still working at Sunrise Bakery? Reply YES or NO.
>
> **Rana:** yes
>
> **Bot:** Great! About how much do you make an hour, and about how many hours a week? (Like: 22, 30 hrs)
>
> **Rana:** 24 an hour, 32 hours
>
> **Bot:** Thanks. How's it going there? Anything we can help with?
>
> **Rana:** good, I like it
>
> **Bot:** Thanks Rana! Want something back? Reply 1 for average pay of grads in similar jobs, 2 for job openings, 3 to meet another grad.
>
> **Rana:** 2
>
> **Bot:** Got it. Staff will text you current openings from partner employers.

Say: *"No staff phone call. The grad gets something back — job leads, pay info, a peer intro — so they actually answer."*

## 2. The table — before and after

**Before** (Rana's last answer was her 1-month check-in):

| # | grad | cohort | milestone | check-in | employed | $/hr | hrs/wk | answered |
|---|---|---|---|---|---|---|---|---|
| 9 | Rana | Summer 2026 | g1m | answered | yes | $20.00 | — | 2026-09-30 |

**After** (written by the agent from her texts):

| # | grad | cohort | milestone | check-in | employed | $/hr | hrs/wk | answered |
|---|---|---|---|---|---|---|---|---|
| 9 | Rana | Summer 2026 | **g3m** | **answered** | **yes** | **$24.00** | **32** | 2026-11-29 |

Say: *"Her raise from $20 to $24 is now on record. Staff never typed anything."*

## 3. The safety net (say it, 15 s)

- "lost my job" / "need help" → instant staff alert.
- STOP / ALTO works from any message, always.
- Crisis words → 988 + urgent staff task.
- Unclear answers go to a human — the AI never guesses into the table.

## 4. Close

*"Every answer lands in one table. Plug it into Claude or ChatGPT to write funder reports, track outcomes, and spot grads who are struggling so Farming Hope can bring them back."*

---

### Run it live (terminal)

```bash
cd ~/Downloads/imbude && rm -f data/demo.db && DB_PATH=./data/demo.db npm run seed -- --lang en && sqlite3 data/demo.db "update people set first_name='Rana', lang='en' where id=9;"
```

```bash
DB_PATH=./data/demo.db npm run table
```

```bash
DB_PATH=./data/demo.db CHANNEL=console OPENROUTER_API_KEY= npm run tick -- --now 2026-11-29T18:00:00Z
```

```bash
DB_PATH=./data/demo.db CHANNEL=console OPENROUTER_API_KEY= npm start -- --now 2026-11-29T18:05:00Z
```

Type: `+14155550109: yes` → `+14155550109: 24 an hour, 32 hours` → `+14155550109: good, I like it` → `+14155550109: 2`, then Ctrl+C.

```bash
DB_PATH=./data/demo.db npm run table
```
