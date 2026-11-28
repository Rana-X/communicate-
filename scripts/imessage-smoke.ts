/**
 * Manual smoke test for IMessageChannel (plan Task 11, human-only).
 * STOP any other listener on this Photon project first (spectrum-echo, the app): two listeners split the stream.
 * Run: npx tsx scripts/imessage-smoke.ts   then text "hola" to the project's line from a phone on the Photon Users page.
 * It prints the first inbound and replies in that Space, then learns two things:
 *   1. can the bot send a second, unprompted message into that Space?
 *   2. can the bot open a Space itself (cached Space dropped), or does send() throw NoSpaceError?
 * Expect 3 texts on the phone if both work.
 * Turn read receipts ON on the phone and open the replies: the script must NOT print anything for
 * the receipts (toInbound drops "read" events). Run `npx tsx scripts/spectrum-echo.ts` afterwards
 * and read its reply to double-check: a receipt must not trigger a second echo.
 */
import "dotenv/config";
import { IMessageChannel, NoSpaceError } from "../src/channels/imessage.js";

const projectId = process.env.SPECTRUM_PROJECT_ID;
const projectSecret = process.env.SPECTRUM_PROJECT_SECRET;
if (!projectId || !projectSecret) {
  throw new Error("Set SPECTRUM_PROJECT_ID and SPECTRUM_PROJECT_SECRET in .env");
}

const channel = await IMessageChannel.create({ projectId, projectSecret });
let exitCode = 0;
try {
  console.log("ready");

  let from: string | undefined;
  for await (const m of channel.inbound()) {
    console.log({ from: m.from, body: m.body, isGroup: m.isGroup, nonText: m.nonText });
    if (m.isGroup) {
      console.log("(group chat ignored; text the line 1:1)");
      continue;
    }
    from = m.from;
    const reply = await channel.send(m.from, "Still There? smoke test");
    console.log("reply sent (cached Space):", reply);
    break;
  }
  if (!from) throw new Error("inbound stream ended before any message arrived");

  // 1) Unprompted second message into the existing Space (no new inbound since the reply).
  const second = await channel.send(from, "Still There? smoke test 2 (same Space, unprompted)");
  console.log("second send in existing Space: OK", second);

  // 2) Bot-initiated: drop the cached Space so send() goes imessage(app).user(to) -> space.create -> send.
  channel.forget(from);
  try {
    const cold = await channel.send(from, "Still There? smoke test 3 (bot-opened Space)");
    console.log("bot-initiated send: OK", cold);
  } catch (err) {
    if (!(err instanceof NoSpaceError)) throw err;
    console.log("bot-initiated send: REFUSED (NoSpaceError). Cause:", err.cause);
  }
} catch (err) {
  console.error(err);
  exitCode = 1;
} finally {
  await channel.stop();
}
process.exit(exitCode);
