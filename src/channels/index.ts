/**
 * Channel factory. channels/ never reads env: credentials come in from makeAppDeps (Ruling R6).
 */
import { INBOUND_DEBOUNCE_SECONDS } from "../fsm/states.js";
import type { Channel } from "./channel.js";
import { ConsoleChannel } from "./console.js";
import { debounceInbound } from "./debounce.js";
import { IMessageChannel } from "./imessage.js";

export interface ChannelCreds {
  projectId: string;
  projectSecret: string;
}

/** Same channel, but inbound() merges each sender's bursts (debounce.ts). */
export function debounced(inner: Channel, quietMs: number): Channel {
  return {
    kind: inner.kind,
    send: (to, body) => inner.send(to, body),
    inbound: () => debounceInbound(inner.inbound(), quietMs),
  };
}

/**
 * console -> ConsoleChannel on stdin/stdout.
 * imessage -> IMessageChannel.create(creds) (connects to Spectrum cloud), inbound debounced by
 * INBOUND_DEBOUNCE_SECONDS. Without creds it throws before any connection is made.
 */
export async function makeChannel(kind: "console" | "imessage", creds?: ChannelCreds): Promise<Channel> {
  if (kind === "console") return new ConsoleChannel();
  if (!creds?.projectId || !creds.projectSecret) {
    throw new Error("makeChannel(imessage) needs creds (SPECTRUM_PROJECT_ID / SPECTRUM_PROJECT_SECRET)");
  }
  const ch = await IMessageChannel.create(creds);
  return debounced(ch, INBOUND_DEBOUNCE_SECONDS * 1000);
}
