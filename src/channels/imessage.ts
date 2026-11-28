/**
 * iMessage channel via Photon Spectrum cloud (Free plan, shared-pool line).
 *   Spectrum({ projectId, projectSecret, providers: [imessage.config()] })   from "spectrum-ts" + "spectrum-ts/providers/imessage"
 *   inbound: for await (const [space, message] of app.messages)
 *   reply:   space.send(text)
 * Env: SPECTRUM_PROJECT_ID, SPECTRUM_PROJECT_SECRET. Working example: scripts/spectrum-echo.ts.
 * Free/Pro: only phones added on the Photon Users page can text; no cold outreach (demo is inbound-first).
 * Ignore group spaces and outbound echoes. Dedupe inbound by message id (at-least-once delivery).
 * TODO: implement. See plan Task 11.
 */
export {};
