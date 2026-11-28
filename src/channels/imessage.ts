/**
 * iMessage channel via Photon Spectrum cloud (Free plan, shared-pool line).
 *   Spectrum({ projectId, projectSecret, providers: [imessage.config()] })   from "spectrum-ts" + "spectrum-ts/providers/imessage"
 *   inbound: for await (const [space, message] of app.messages)
 *   reply:   space.send(text)
 * Credentials are passed in (Ruling R6): this module must not import src/config/env.ts.
 * Working example: scripts/spectrum-echo.ts. Live check: scripts/imessage-smoke.ts.
 * Free/Pro: only phones added on the Photon Users page can text; no cold outreach (demo is inbound-first).
 * Group spaces are flagged (isGroup), outbound echoes dropped. Delivery is at-least-once: callers
 * dedupe on providerId (messages.dedupe_key).
 */
import { Spectrum, type Space } from "spectrum-ts";
import { imessage } from "spectrum-ts/providers/imessage";
import type { Channel, InboundMessage } from "./channel.js";

/**
 * The bot has no Space for this number (they never texted in this process) and could not open
 * one: the plan refused, or the person is not on the Photon Users page. The engine should wait
 * for the person to text first. `cause` holds the provider error.
 */
export class NoSpaceError extends Error {
  readonly to: string;
  constructor(to: string, options?: { cause?: unknown }) {
    super(`iMessage: no Space for ${to}; they must text the line first`, options);
    this.name = "NoSpaceError";
    this.to = to;
  }
}

/**
 * Structural subset of spectrum-ts `Content` that toInbound reads. Real shapes (12.16):
 * text `{type:"text",text}`; inline reply `{type:"reply",content,target}`; effect
 * `{type:"effect",content,effect}`; photo+caption `{type:"group",items: Message[]}`; photo
 * "attachment", voice memo "voice", tapback "reaction", unknown "custom".
 */
export interface InboundContentLike {
  type: string;
  text?: string;
  content?: unknown;
  items?: unknown;
}

export interface InboundMessageLike {
  id: string;
  direction: "inbound" | "outbound";
  content: InboundContentLike;
  sender?: { id: string };
  timestamp: Date;
}

function isContent(v: unknown): v is InboundContentLike {
  return typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";
}

/** Texts inside a content value. Empty array = no text (photo, voice memo, tapback...). */
function textsOf(c: InboundContentLike): string[] {
  if (c.type === "text") return typeof c.text === "string" && c.text !== "" ? [c.text] : [];
  if ((c.type === "reply" || c.type === "effect") && isContent(c.content)) return textsOf(c.content);
  if (c.type === "group" && Array.isArray(c.items)) {
    return c.items.flatMap((item: unknown) => {
      const inner = typeof item === "object" && item !== null ? (item as { content?: unknown }).content : undefined;
      return isContent(inner) ? textsOf(inner) : [];
    });
  }
  return [];
}

/** Map one Spectrum [space, message] to our InboundMessage. null = ignore (outbound echo, no sender). */
export function toInbound(space: { id: string; type: "dm" | "group" }, msg: InboundMessageLike): InboundMessage | null {
  if (msg.direction !== "inbound") return null;
  const from = msg.sender?.id;
  if (!from) return null;
  const texts = textsOf(msg.content);
  return {
    providerId: msg.id,
    from,
    body: texts.join("\n"),
    receivedAt: msg.timestamp,
    isGroup: space.type === "group",
    nonText: texts.length === 0,
  };
}

/** Core `Space` has no `type`; the iMessage provider adds it (spaceSchema: "dm" | "group"). */
function spaceType(space: Space): "dm" | "group" {
  return (space as Space & { type?: unknown }).type === "group" ? "group" : "dm";
}

type SpectrumApp = Awaited<ReturnType<typeof createApp>>;

function createApp(projectId: string, projectSecret: string) {
  return Spectrum({ projectId, projectSecret, providers: [imessage.config()] });
}

export class IMessageChannel implements Channel {
  readonly kind = "imessage";
  /** Last DM Space per sender, so replies land in the conversation they started. */
  private readonly spaces = new Map<string, Space>();

  private constructor(private readonly app: SpectrumApp) {}

  /** Connects to Spectrum cloud. Only ONE listener per Photon project: a second one splits the stream. */
  static async create(opts: { projectId: string; projectSecret: string }): Promise<IMessageChannel> {
    if (!opts.projectId || !opts.projectSecret) {
      throw new Error("IMessageChannel.create needs projectId and projectSecret (SPECTRUM_PROJECT_ID / SPECTRUM_PROJECT_SECRET)");
    }
    return new IMessageChannel(await createApp(opts.projectId, opts.projectSecret));
  }

  async send(to: string, body: string): Promise<{ providerId?: string }> {
    const cached = this.spaces.get(to);
    if (cached) {
      const sent = await cached.send(body);
      return sent?.id ? { providerId: sent.id } : {};
    }
    // Bot-initiated: unverified on Free/Pro (shared-mode space.create is local, so a refusal
    // would surface at send). Any failure on this path means "no usable Space".
    try {
      const im = imessage(this.app);
      const user = await im.user(to);
      const space = await im.space.create(user);
      const sent = await space.send(body);
      this.spaces.set(to, space);
      return sent?.id ? { providerId: sent.id } : {};
    } catch (err) {
      throw new NoSpaceError(to, { cause: err });
    }
  }

  /** Drop the cached Space for `to`, so the next send() takes the bot-initiated path. Used by the smoke test. */
  forget(to: string): void {
    this.spaces.delete(to);
  }

  inbound(): AsyncIterable<InboundMessage> {
    const app = this.app;
    const spaces = this.spaces;
    return {
      async *[Symbol.asyncIterator]() {
        for await (const [space, msg] of app.messages) {
          const m = toInbound({ id: space.id, type: spaceType(space) }, msg);
          if (!m) continue;
          if (!m.isGroup) spaces.set(m.from, space);
          yield m;
        }
      },
    };
  }

  async stop(): Promise<void> {
    await this.app.stop();
  }
}
