/**
 * App loop: one scheduler cycle now and every 60 s, plus every inbound message, all through ONE
 * serial queue (the engine must not interleave steps for the same person; see app.ts `serialize`).
 *
 *   npm start [-- --now <ISO|+Nd|+Nh> | --days <N>]
 *
 * With CHANNEL=console, type lines like "+14155550199: sí". The loop exits when input ends.
 */
import "dotenv/config";
import { inspect } from "node:util";
import { makeAppDeps, parseNowArgs, runCycle, serialize } from "./app.js";
import { env } from "./config/env.js";
import { handleInbound } from "./fsm/engine.js";

const CYCLE_MS = 60_000;

const deps = await makeAppDeps(env, { now: parseNowArgs(process.argv, new Date()) });
const serial = serialize();

console.log(`Still There? channel=${env.CHANNEL} now=${deps.clock.now().toISOString()} llm=${env.OPENROUTER_API_KEY ? "on" : "off"}`);

const cycle = () =>
  serial(() => runCycle(deps)).then(
    (r) => console.log(`[tick ${deps.clock.now().toISOString()}] ${inspect(r, { breakLength: Infinity, depth: 3 })}`),
    (err: unknown) => console.error(`[tick] failed: ${err instanceof Error ? err.message : String(err)}`),
  );

await cycle();
const timer = setInterval(() => void cycle(), CYCLE_MS);

try {
  for await (const m of deps.channel.inbound()) {
    await serial(async () => {
      try {
        await handleInbound(deps, m);
      } catch (err) {
        // Never log the message body or number.
        console.error(`[inbound] failed: ${err instanceof Error ? err.name : "error"}`);
      }
    });
  }
} finally {
  clearInterval(timer);
  await serial(async () => deps.db.close());
}
