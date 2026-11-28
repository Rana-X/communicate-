import type { Channel, InboundMessage } from "../../src/channels/channel.js";

/** Records sends in memory. `failNext` makes the next send throw; `onSend` runs first (inspection hook). */
export class FakeChannel implements Channel {
  readonly kind = "console" as const;
  sent: { to: string; body: string }[] = [];
  failNext = false;
  onSend?: (to: string, body: string) => void;

  async send(to: string, body: string): Promise<{ providerId?: string }> {
    this.onSend?.(to, body);
    if (this.failNext) {
      this.failNext = false;
      throw new Error("x");
    }
    this.sent.push({ to, body });
    return {};
  }

  async *inbound(): AsyncIterable<InboundMessage> {}
}
