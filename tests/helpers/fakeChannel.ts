import type { Channel, InboundMessage } from "../../src/channels/channel.js";

/**
 * Records sends in memory. `failNext` makes the next send throw a plain (transient) error;
 * `errors` queues specific errors to throw, one per send; `onSend` runs first (inspection hook).
 */
export class FakeChannel implements Channel {
  readonly kind = "console" as const;
  sent: { to: string; body: string }[] = [];
  failNext = false;
  errors: unknown[] = [];
  onSend?: (to: string, body: string) => void;

  async send(to: string, body: string): Promise<{ providerId?: string }> {
    this.onSend?.(to, body);
    if (this.errors.length > 0) throw this.errors.shift();
    if (this.failNext) {
      this.failNext = false;
      throw new Error("x");
    }
    this.sent.push({ to, body });
    return {};
  }

  async *inbound(): AsyncIterable<InboundMessage> {}
}

/** A provider error saying the number is invalid / unreachable (counts toward a dead number). */
export const undeliverable = () => Object.assign(new Error("number not reachable"), { kind: "undeliverable" });
