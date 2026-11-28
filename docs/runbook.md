# Still There? — staff runbook (one page)

**Owner:** ______________ · **Tech help:** ______________ (phone ______________)
Fill these in on day one. Spanish version: [runbook.es.md](runbook.es.md).

## What it does

- Texts grads at **1, 3, 6 and 12 months** after graduation. English or Spanish.
- Asks: still working? where? pay? hours? Then offers something back (pay averages, job leads, meet an alum).
- Only texts grads who said **yes** to texts. Never texts anyone marked **Do Not Contact**.
- Puts answers in Airtable, table **`Bot· Check-ins`**. Sends you tasks on **monday.com**.
- It only changes your own check-in columns **after you click Approve**.
- Texts go out 9am–8pm only. Nobody watches it at night.

## Start and stop

- It lives on the Farming Hope **Mac mini**. The Mac must stay **on and logged in**.
- **Start:** open Terminal → type `cd still-there` → Enter → type `npm start` → Enter. (verify: auto-start is later work)
- **Stop:** click the Terminal window → press **Control + C**.
- After a power cut: log in to the Mac, then Start.

## Your monday.com tasks

| Task | What it means | What you do |
|---|---|---|
| **lost_job** | Grad says they lost their job or are not working. | Call soon. Share job leads. Mark Done. |
| **needs_help** | Grad asked for help, or used crisis words. **Urgent.** | Call **today**. Danger → 911. Crisis → 988. Mark Done. |
| **review** | Bot was not sure (odd pay, unclear answer). | Open the Airtable row. Fix `Staff: Employed` / `Staff: Wage`. Then Approve or Reject. |
| **intro_approve** | Grad wants to meet another alum. | Safe pair? Approve or say no on the item. No intro without you **and** both grads saying yes. (verify: approval flowing back is later work) |
| **gift_card** | Grad finished a check-in. | Send the gift card. Tick `Visa Gift Card sent?` in Airtable yourself. Mark Done. |

Other tasks you may see: **wrong_number** (fix the phone in Airtable), **sync_error** (call tech help).

## Approve a check-in in Airtable

1. Open table **`Bot· Check-ins`** → view **To approve**.
2. Read the **Summary**. Is it right?
3. Wrong? Type the right answer in **`Staff: Employed`** or **`Staff: Wage`**. Yours wins.
4. Set **Decision**:
   - **Approve** — fills your 3-month (or 1/6/12) columns. **Only empty cells.**
   - **Approve + overwrite** — also replaces what is already there. Use rarely.
   - **Reject** — nothing changes in your table.
5. Wait a few minutes. **Write-back** shows `done`.
6. `conflict` = the cell already had a different answer. Check it. Fix by hand or pick Approve + overwrite.

## If it breaks

- **Heartbeat email** (the "it stopped" alert): the Mac is off, asleep or logged out. Turn on, log in, Start.
- Grad says texts stopped? Check the Mac first. Then call tech help.
- Strange texts going out? **Stop it** (Control + C). Call tech help.
- Never fix code yourself. Never share the `.env` file. It holds passwords.

## Turn it off

- **One grad:** tick **Do Not Contact** in Airtable. (verify: bot reads Airtable changes daily — later work)
- **Everyone, right now:** Stop it (Control + C). Leave it stopped. Call tech help.
- **Grad texts STOP / ALTO / BAJA:** the bot stops by itself. Never add them back.

## Privacy rules

- **Never type case notes into it.** Not in monday, not in `Bot· Check-ins`, not in a text.
- No parole, legal, health, housing or court details. Anywhere in this system.
- monday items show first name + task only. Keep the board **private**.
- Need the full story? Call the grad. Write notes in your usual place, not here.
- Do not text a grad from the bot's number by hand. Use the work phone.
