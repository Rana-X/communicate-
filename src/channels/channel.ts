/**
 * Messaging channel interface. Implementations:
 * - console.ts   local terminal, for building/testing the FSM
 * - imessage.ts  spectrum-ts + @spectrum-ts/imessage-local (macOS, Full Disk Access)
 * - sms.stub.ts  Twilio, after A2P 10DLC registration
 */
export interface InboundMessage {
  providerId: string; // used to dedupe
  from: string; // E.164 or iMessage handle
  body: string;
  receivedAt: Date;
}

export interface Channel {
  readonly kind: "console" | "imessage" | "sms";
  send(to: string, body: string): Promise<{ providerId: string }>;
  /** Yields inbound messages until the process stops. */
  inbound(): AsyncIterable<InboundMessage>;
}
