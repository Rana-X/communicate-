/**
 * Messaging channel interface. Implementations:
 * - console.ts   local terminal, for building/testing the FSM
 * - imessage.ts  Photon Spectrum cloud (spectrum-ts/providers/imessage), Free shared-pool line
 * - sms.stub.ts  Twilio, after A2P 10DLC registration
 */
export interface InboundMessage {
  providerId: string; // used to dedupe
  from: string; // E.164 or iMessage handle
  body: string;
  receivedAt: Date;
  /** Group chats are ignored: the bot only talks 1:1. */
  isGroup?: boolean;
  /** Photo, voice memo, tapback... `body` may be empty. */
  nonText?: boolean;
}

export interface Channel {
  readonly kind: "console" | "imessage" | "sms";
  /**
   * Resolves when the message is handed to the provider, NOT when it is delivered.
   * Local iMessage returns no id (osascript exits; that is all we know). Idempotency comes
   * from messages.dedupe_key, written before calling send().
   */
  send(to: string, body: string): Promise<{ providerId?: string }>;
  /** Yields inbound messages until the process stops. */
  inbound(): AsyncIterable<InboundMessage>;
}
