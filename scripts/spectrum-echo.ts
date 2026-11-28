/**
 * Smoke test: proves our Photon Spectrum credentials work.
 * Run: npx tsx scripts/spectrum-echo.ts   then text the project's line from an added phone.
 * Replies "still-there echo: <your text>". Ctrl+C to stop.
 * Free plan: shared pool, only phones added on the Photon Users page can text it.
 */
import "dotenv/config";
import { Spectrum } from "spectrum-ts";
import { imessage } from "spectrum-ts/providers/imessage";

const projectId = process.env.SPECTRUM_PROJECT_ID;
const projectSecret = process.env.SPECTRUM_PROJECT_SECRET;
if (!projectId || !projectSecret) {
  throw new Error("Set SPECTRUM_PROJECT_ID and SPECTRUM_PROJECT_SECRET in .env");
}

const app = await Spectrum({ projectId, projectSecret, providers: [imessage.config()] });

const stop = async () => {
  await app.stop();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

console.log("still-there echo: listening. Text the line now.");
for await (const [space, message] of app.messages) {
  const text = message.content.type === "text" ? message.content.text : `(${message.content.type})`;
  console.log(`in: ${text}`);
  await space.send(`still-there echo: ${text}`);
}
