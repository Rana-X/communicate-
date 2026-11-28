/**
 * iMessage channel via Photon Spectrum cloud (Free plan, shared-pool line).
 *   Spectrum({ projectId, projectSecret, providers: [imessage.config()] })   from "spectrum-ts" + "spectrum-ts/providers/imessage"
 *   inbound: for await (const [space, message] of app.messages)
 *   reply:   space.send(text)
 * Credentials are passed in (Ruling R6): this module must not import src/config/env.ts.
 * Working example: scripts/spectrum-echo.ts. Live check: scripts/imessage-smoke.ts.
 * Free/Pro: only phones added on the Photon Users page can text; no cold outreach (demo is inbound-first).
 * Group spaces are flagged (isGroup); outbound echoes, read receipts and chat events are dropped.
 * Delivery is at-least-once: callers dedupe inbound on providerId (messages.provider_id).
 */
import { Spectrum, SpectrumCloudError } from "spectrum-ts";
import { imessage } from "spectrum-ts/providers/imessage";
import { normalizeUsPhone } from "../util/phone.js";
import type { Channel, InboundMessage } from "./channel.js";

/**
 * The bot has no Space for this number (they never texted in this process) and the provider
 * refused to open one: the plan refused, or the person is not on the Photon Users page.
 * The engine should wait for the person to text first. `cause` holds the provider error.
 * Transient failures (network, auth, rate limit, 5xx) are NOT wrapped: they are rethrown as-is.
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
 * text `{type:"text",text}`; markdown `{type:"markdown",markdown}`; inline reply
 * `{type:"reply",content,target}`; effect `{type:"effect",content,effect}`; photo+caption
 * `{type:"group",items: Message[]}`; photo "attachment", voice memo "voice", tapback "reaction".
 * The stream also carries non-person events stamped direction "inbound": "read" receipts,
 * "typing", "rename", "avatar", "addMember", "removeMember", "leaveSpace", "edit", "unsend",
 * "poll_option" votes. Those must never reach the engine.
 */
export interface InboundContentLike {
  type: string;
  text?: string;
  markdown?: string;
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

/** Person-sent content that may carry text. */
const TEXT_TYPES = new Set(["text", "markdown", "reply", "effect", "group"]);
/** Person-sent content with no text: answered with the "can you type it?" template (design §6a). */
const NON_TEXT_TYPES = new Set(["attachment", "voice", "reaction", "contact", "custom", "richlink", "poll", "app"]);

function isContent(v: unknown): v is InboundContentLike {
  return typeof v === "object" && v !== null && typeof (v as { type?: unknown }).type === "string";
}

/** Texts inside a content value. Empty array = no text (photo, voice memo, tapback...). */
function textsOf(c: InboundContentLike): string[] {
  if (c.type === "text") return typeof c.text === "string" && c.text !== "" ? [c.text] : [];
  if (c.type === "markdown") return typeof c.markdown === "string" && c.markdown !== "" ? [c.markdown] : [];
  if ((c.type === "reply" || c.type === "effect") && isContent(c.content)) return textsOf(c.content);
  if (c.type === "group" && Array.isArray(c.items)) {
    return c.items.flatMap((item: unknown) => {
      const inner = typeof item === "object" && item !== null ? (item as { content?: unknown }).content : undefined;
      return isContent(inner) ? textsOf(inner) : [];
    });
  }
  return [];
}

/**
 * One key per person for the Space cache and for `InboundMessage.from`: E.164 when the handle is a
 * phone number ("+1 (415) 555-0101", "4155550101" -> "+14155550101"), else the raw handle (email).
 * The engine sends to E.164, so both sides must agree (integration review I5).
 */
export function handleKey(id: string): string {
  return normalizeUsPhone(id) ?? id.trim();
}

/**
 * Map one Spectrum [space, message] to our InboundMessage.
 * null = ignore: outbound echo, no sender, or not person-sent content (read receipt, chat event).
 * `from` is E.164 when the sender id is a phone number, else the raw handle (email).
 */
export function toInbound(space: { id: string; type: "dm" | "group" }, msg: InboundMessageLike): InboundMessage | null {
  if (msg.direction !== "inbound") return null;
  const senderId = msg.sender?.id;
  if (!senderId) return null;
  const from = handleKey(senderId);
  const type = msg.content.type;
  if (!TEXT_TYPES.has(type) && !NON_TEXT_TYPES.has(type)) return null;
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

/** gRPC status codes that mean "try again later", not "no Space". */
const TRANSIENT_GRPC = new Set([
  1, // CANCELLED
  4, // DEADLINE_EXCEEDED
  8, // RESOURCE_EXHAUSTED (rate limit)
  13, // INTERNAL
  14, // UNAVAILABLE
  16, // UNAUTHENTICATED (token expired)
]);
const TRANSIENT_ERRNO = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "ENETUNREACH", "EHOSTUNREACH"]);
const TRANSIENT_NAMES = new Set(["ConnectionError", "RateLimitError", "AbortError", "TimeoutError"]);

/**
 * Is this failure on the bot-initiated path a refusal ("no Space for you") or something to retry?
 * Errors from @photon-ai/advanced-imessage carry `retryable` and `grpcCode`; Spectrum cloud
 * errors carry an HTTP `status`. Code bugs (TypeError, RangeError...) are not refusals either.
 * Everything else (NOT_FOUND, PERMISSION_DENIED, FAILED_PRECONDITION, UnsupportedError...) is a refusal.
 * Narrow this once the smoke test shows the real Free-plan refusal error.
 */
export function isRefusal(err: unknown): boolean {
  if (!(err instanceof Error)) return true;
  if (err instanceof TypeError || err instanceof RangeError || err instanceof ReferenceError || err instanceof SyntaxError) return false;
  if (err instanceof SpectrumCloudError) {
    return !(err.status === 401 || err.status === 408 || err.status === 429 || err.status >= 500);
  }
  if (TRANSIENT_NAMES.has(err.name)) return false;
  const e = err as Error & { retryable?: unknown; grpcCode?: unknown; code?: unknown };
  if (e.retryable === true) return false;
  if (typeof e.grpcCode === "number" && TRANSIENT_GRPC.has(e.grpcCode)) return false;
  if (typeof e.code === "string" && (TRANSIENT_ERRNO.has(e.code) || e.code.startsWith("UND_ERR_"))) return false;
  return true;
}

/** What the channel needs from a Space. Real spectrum-ts `Space` satisfies it. */
export interface SpaceLike {
  readonly id: string;
  send(body: string): Promise<{ id: string } | undefined>;
}

/** What the channel needs from a Spectrum app. `create()` builds it; tests pass a fake. */
export interface ChannelApp {
  readonly messages: AsyncIterable<readonly [SpaceLike, InboundMessageLike]>;
  /** Open (or resolve) the 1:1 Space for `to`. Bot-initiated. */
  openSpace(to: string): Promise<SpaceLike>;
  stop(): Promise<void>;
}

/** Core `Space` has no `type`; the iMessage provider adds it (spaceSchema: "dm" | "group"). */
function spaceType(space: SpaceLike): "dm" | "group" {
  return (space as SpaceLike & { type?: unknown }).type === "group" ? "group" : "dm";
}

export class IMessageChannel implements Channel {
  readonly kind = "imessage";
  /** Last DM Space per sender, so replies land in the conversation they started. */
  private readonly spaces = new Map<string, SpaceLike>();

  private constructor(private readonly app: ChannelApp) {}

  /** Connects to Spectrum cloud. Only ONE listener per Photon project: a second one splits the stream. */
  static async create(opts: { projectId: string; projectSecret: string }): Promise<IMessageChannel> {
    if (!opts.projectId || !opts.projectSecret) {
      throw new Error("IMessageChannel.create needs projectId and projectSecret (SPECTRUM_PROJECT_ID / SPECTRUM_PROJECT_SECRET)");
    }
    const app = await Spectrum({ projectId: opts.projectId, projectSecret: opts.projectSecret, providers: [imessage.config()] });
    const im = imessage(app);
    return IMessageChannel.fromApp({
      get messages() {
        return app.messages;
      },
      openSpace: async (to) => im.space.create(await im.user(to)),
      stop: () => app.stop(),
    });
  }

  /** Wrap an already-connected app (or a fake in tests). No network here. */
  static fromApp(app: ChannelApp): IMessageChannel {
    return new IMessageChannel(app);
  }

  async send(to: string, body: string): Promise<{ providerId?: string }> {
    const key = handleKey(to);
    const cached = this.spaces.get(key);
    if (cached) {
      const sent = await cached.send(body);
      return sent?.id ? { providerId: sent.id } : {};
    }
    // Bot-initiated: unverified on Free/Pro (shared-mode space.create is local, so a refusal
    // would surface at send). Refusals become NoSpaceError; transient failures are rethrown.
    try {
      // Free plan: a bot-initiated send can hang instead of failing. Give up after 8 s so the
      // serial queue is never blocked; the person texts first and we reply in their Space.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new NoSpaceError(to, { cause: new Error("bot-initiated send timed out") })), 8_000);
      });
      try {
        const space = await Promise.race([this.app.openSpace(key), timeout]);
        const sent = await Promise.race([space.send(body), timeout]);
        this.spaces.set(key, space);
        return sent?.id ? { providerId: sent.id } : {};
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      if (err instanceof NoSpaceError) throw err;
      if (isRefusal(err)) throw new NoSpaceError(to, { cause: err });
      throw err;
    }
  }

  /** Drop the cached Space for `to`, so the next send() takes the bot-initiated path. Used by the smoke test. */
  forget(to: string): void {
    this.spaces.delete(handleKey(to));
  }

  inbound(): AsyncIterable<InboundMessage> {
    const app = this.app;
    const spaces = this.spaces;
    return {
      async *[Symbol.asyncIterator]() {
        for await (const [space, msg] of app.messages) {
          const m = toInbound({ id: space.id, type: spaceType(space) }, msg);
          if (!m) continue;
          if (!m.isGroup) spaces.set(m.from, space); // m.from is already handleKey(sender.id)
          yield m;
        }
      },
    };
  }

  async stop(): Promise<void> {
    await this.app.stop();
  }
}
