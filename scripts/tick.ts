/**
 * One scheduler cycle, then exit. For cron and for the demo's time travel.
 *
 *   npm run tick [-- --now <ISO|+Nd|+Nh> | --days <N>]
 *
 * Sends go out through the configured CHANNEL (console: printed with "→").
 * Note: with CHANNEL=imessage this connects to Spectrum; only one listener per Photon project.
 */
import "dotenv/config";
import { inspect } from "node:util";
import { makeAppDeps, parseNowArgs, runCycle } from "../src/app.js";
import { env } from "../src/config/env.js";

const deps = await makeAppDeps(env, { now: parseNowArgs(process.argv, new Date()) });
try {
  const report = await runCycle(deps);
  console.log(`[tick ${deps.clock.now().toISOString()}] ${inspect(report, { breakLength: Infinity, depth: 3 })}`);
} finally {
  deps.db.close();
}
// The channel may hold the event loop open (stdin for console, a socket for iMessage).
process.exit(0);
