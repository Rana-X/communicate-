import { SpectrumCloudError } from "spectrum-ts";
import { describe, expect, it, vi } from "vitest";
import { IMessageChannel, NoSpaceError, isRefusal, toInbound, type ChannelApp, type InboundMessageLike, type SpaceLike } from "../../src/channels/imessage.js";

const d = new Date("2026-11-27T18:00:00Z");
const dm = { id: "any;-;+14155550109", type: "dm" as const };
const sender = { id: "+14155550109" };

describe("toInbound", () => {
  it("maps a DM text", () => {
    expect(
      toInbound({ id: "s1", type: "dm" }, { id: "g1", direction: "inbound", content: { type: "text", text: "sí" }, sender: { id: "+14155550109" }, timestamp: d }),
    ).toEqual({ providerId: "g1", from: "+14155550109", body: "sí", receivedAt: d, isGroup: false, nonText: false });
  });

  it("marks group chats", () => {
    const m = toInbound({ id: "any;+;chat1", type: "group" }, { id: "g2", direction: "inbound", content: { type: "text", text: "hola" }, sender, timestamp: d });
    expect(m?.isGroup).toBe(true);
    expect(m?.body).toBe("hola");
  });

  it("maps photos and voice memos to nonText", () => {
    for (const type of ["attachment", "voice", "reaction", "contact", "custom", "richlink", "poll", "app"]) {
      const m = toInbound(dm, { id: `g-${type}`, direction: "inbound", content: { type }, sender, timestamp: d });
      expect(m).toEqual({ providerId: `g-${type}`, from: sender.id, body: "", receivedAt: d, isGroup: false, nonText: true });
    }
  });

  it("drops outbound echoes", () => {
    expect(toInbound(dm, { id: "g3", direction: "outbound", content: { type: "text", text: "hi" }, sender, timestamp: d })).toBeNull();
  });

  it("normalizes a phone sender to E.164 and keeps email handles raw", () => {
    const at = (id: string) => toInbound(dm, { id: "g", direction: "inbound", content: { type: "text", text: "x" }, sender: { id }, timestamp: d })?.from;
    expect(at("+1 (415) 555-0101")).toBe("+14155550101");
    expect(at("4155550101")).toBe("+14155550101");
    expect(at("+525512345678")).toBe("+525512345678");
    expect(at("grad@example.com")).toBe("grad@example.com");
    expect(at("4155550101@example.com")).toBe("4155550101@example.com");
  });

  it("drops messages with no sender", () => {
    expect(toInbound(dm, { id: "g4", direction: "inbound", content: { type: "text", text: "hi" }, timestamp: d })).toBeNull();
    expect(toInbound(dm, { id: "g5", direction: "inbound", content: { type: "text", text: "hi" }, sender: { id: "" }, timestamp: d })).toBeNull();
  });

  // Real shapes from @spectrum-ts/imessage 12.16: inline replies and effects wrap the text.
  it("unwraps an inline reply to its text", () => {
    const m = toInbound(dm, { id: "g6", direction: "inbound", content: { type: "reply", content: { type: "text", text: "sí" } }, sender, timestamp: d });
    expect(m).toMatchObject({ body: "sí", nonText: false });
  });

  it("unwraps a text sent with an effect", () => {
    const m = toInbound(dm, { id: "g7", direction: "inbound", content: { type: "effect", content: { type: "text", text: "yay" } }, sender, timestamp: d });
    expect(m).toMatchObject({ body: "yay", nonText: false });
  });

  // A photo with a caption arrives as one message with content.type "group".
  it("keeps the text of a photo+caption bubble", () => {
    const content = { type: "group", items: [{ content: { type: "attachment" } }, { content: { type: "text", text: "en Tartine" } }] };
    expect(toInbound(dm, { id: "g8", direction: "inbound", content, sender, timestamp: d })).toMatchObject({ providerId: "g8", body: "en Tartine", nonText: false });
  });

  it("a group of only photos is nonText", () => {
    const content = { type: "group", items: [{ content: { type: "attachment" } }, { content: { type: "attachment" } }] };
    expect(toInbound(dm, { id: "g9", direction: "inbound", content, sender, timestamp: d })).toMatchObject({ body: "", nonText: true });
  });

  // Review C1: these arrive on the stream with direction "inbound" and the reader/actor as sender.
  it("drops read receipts, typing and chat events", () => {
    for (const type of ["read", "typing", "rename", "avatar", "addMember", "removeMember", "leaveSpace", "edit", "unsend", "poll_option", "streamText", "something-new"]) {
      expect(toInbound(dm, { id: `e-${type}`, direction: "inbound", content: { type }, sender, timestamp: d }), type).toBeNull();
    }
  });

  it("maps markdown to text", () => {
    expect(toInbound(dm, { id: "g10", direction: "inbound", content: { type: "markdown", markdown: "**sí**" }, sender, timestamp: d })).toMatchObject({ body: "**sí**", nonText: false });
  });
});

/** iMessage-shaped error from @photon-ai/advanced-imessage (structural: name, code, grpcCode, retryable). */
function sdkError(name: string, grpcCode: number, retryable: boolean): Error {
  return Object.assign(new Error(name), { name, code: "x", grpcCode, retryable });
}

describe("isRefusal", () => {
  it("treats not-found / permission / precondition as refusal", () => {
    expect(isRefusal(sdkError("NotFoundError", 5, false))).toBe(true);
    expect(isRefusal(sdkError("AuthenticationError", 7, false))).toBe(true); // PERMISSION_DENIED
    expect(isRefusal(sdkError("ValidationError", 9, false))).toBe(true);
    expect(isRefusal(new SpectrumCloudError(403, "forbidden", "plan"))).toBe(true);
    expect(isRefusal(new Error("UnsupportedError: shared mode"))).toBe(true);
  });

  it("treats network, auth expiry, rate limit and 5xx as transient", () => {
    expect(isRefusal(sdkError("ConnectionError", 14, true))).toBe(false);
    expect(isRefusal(sdkError("RateLimitError", 8, true))).toBe(false);
    expect(isRefusal(sdkError("AuthenticationError", 16, false))).toBe(false); // UNAUTHENTICATED
    expect(isRefusal(sdkError("IMessageError", 13, false))).toBe(false);
    expect(isRefusal(new SpectrumCloudError(401, "unauthorized", "x"))).toBe(false);
    expect(isRefusal(new SpectrumCloudError(429, "rate_limited", "x"))).toBe(false);
    expect(isRefusal(new SpectrumCloudError(503, "unavailable", "x"))).toBe(false);
    expect(isRefusal(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(false);
    expect(isRefusal(Object.assign(new Error("socket"), { code: "UND_ERR_SOCKET" }))).toBe(false);
  });

  it("does not hide code bugs as refusals", () => {
    expect(isRefusal(new TypeError("x is undefined"))).toBe(false);
  });
});

/** A fake Spectrum app: push() feeds the inbound stream; openSpace is a spy. No network. */
function fakeApp(open: (to: string) => Promise<SpaceLike> = async (to) => fakeSpace(`opened;-;${to}`)) {
  const items: (readonly [SpaceLike, InboundMessageLike])[] = [];
  let wake: (() => void) | undefined;
  const app = {
    messages: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const next = items.shift();
          if (next) {
            yield next;
            continue;
          }
          await new Promise<void>((r) => (wake = r));
        }
      },
    },
    openSpace: vi.fn(open),
    stop: vi.fn(async () => {}),
    push(s: SpaceLike, m: InboundMessageLike) {
      items.push([s, m]);
      wake?.();
    },
  } satisfies ChannelApp & Record<string, unknown>;
  return app;
}

function fakeSpace(id: string, type: "dm" | "group" = "dm") {
  let n = 0;
  return { id, type, send: vi.fn(async (_body: string) => ({ id: `${id}#out${++n}` })) };
}

function inboundText(id: string, from: string, text: string): InboundMessageLike {
  return { id, direction: "inbound", content: { type: "text", text }, sender: { id: from }, timestamp: d };
}

/** Pull exactly `n` messages from the channel's inbound stream. */
async function take(ch: IMessageChannel, n: number) {
  const out = [];
  for await (const m of ch.inbound()) {
    out.push(m);
    if (out.length === n) break;
  }
  return out;
}

describe("IMessageChannel (fake app, no network)", () => {
  it("replies in the Space the person texted from", async () => {
    const app = fakeApp();
    const ch = IMessageChannel.fromApp(app);
    const space = fakeSpace("any;-;+14155550109");
    app.push(space, inboundText("g1", "+14155550109", "hola"));
    expect(await take(ch, 1)).toMatchObject([{ from: "+14155550109", body: "hola" }]);

    expect(await ch.send("+14155550109", "hi")).toEqual({ providerId: "any;-;+14155550109#out1" });
    expect(space.send).toHaveBeenCalledWith("hi");
    expect(app.openSpace).not.toHaveBeenCalled();
  });

  it("opens and caches a Space when it has none", async () => {
    const app = fakeApp();
    const ch = IMessageChannel.fromApp(app);
    expect(await ch.send("+14155550101", "first")).toEqual({ providerId: "opened;-;+14155550101#out1" });
    expect(await ch.send("+14155550101", "second")).toEqual({ providerId: "opened;-;+14155550101#out2" });
    expect(app.openSpace).toHaveBeenCalledTimes(1);
    expect(app.openSpace).toHaveBeenCalledWith("+14155550101");
  });

  it("throws NoSpaceError with cause when the provider refuses", async () => {
    const refusal = sdkError("NotFoundError", 5, false);
    const ch = IMessageChannel.fromApp(
      fakeApp(async () => {
        throw refusal;
      }),
    );
    const err = await ch.send("+14155550101", "hi").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoSpaceError);
    expect((err as NoSpaceError).to).toBe("+14155550101");
    expect((err as NoSpaceError).cause).toBe(refusal);
  });

  it("throws NoSpaceError when the bot-opened Space refuses the send, and does not cache it", async () => {
    const space = fakeSpace("opened;-;+14155550101");
    space.send.mockRejectedValueOnce(sdkError("AuthenticationError", 7, false));
    const app = fakeApp(async () => space);
    const ch = IMessageChannel.fromApp(app);
    await expect(ch.send("+14155550101", "hi")).rejects.toBeInstanceOf(NoSpaceError);
    await ch.send("+14155550101", "again");
    expect(app.openSpace).toHaveBeenCalledTimes(2);
  });

  it("rethrows transient failures unchanged", async () => {
    const outage = sdkError("ConnectionError", 14, true);
    const ch = IMessageChannel.fromApp(
      fakeApp(async () => {
        throw outage;
      }),
    );
    await expect(ch.send("+14155550101", "hi")).rejects.toBe(outage);
  });

  it("rethrows failures on a cached Space unchanged", async () => {
    const app = fakeApp();
    const ch = IMessageChannel.fromApp(app);
    const space = fakeSpace("any;-;+14155550109");
    const boom = sdkError("NotFoundError", 5, false);
    space.send.mockRejectedValueOnce(boom);
    app.push(space, inboundText("g1", "+14155550109", "hola"));
    await take(ch, 1);
    await expect(ch.send("+14155550109", "hi")).rejects.toBe(boom);
  });

  it("does not cache group Spaces, and skips receipts and echoes", async () => {
    const app = fakeApp();
    const ch = IMessageChannel.fromApp(app);
    const group = fakeSpace("any;+;chat1", "group");
    const dmSpace = fakeSpace("any;-;+14155550109");
    app.push(group, inboundText("g1", "+14155550109", "lol"));
    app.push(dmSpace, { ...inboundText("r1", "+14155550109", ""), content: { type: "read" } });
    app.push(dmSpace, { ...inboundText("o1", "+14155550109", "bot text"), direction: "outbound" });
    app.push(dmSpace, inboundText("g2", "+14155550199", "sí"));
    const got = await take(ch, 2);
    expect(got.map((m) => [m.providerId, m.isGroup])).toEqual([
      ["g1", true],
      ["g2", false],
    ]);
    await ch.send("+14155550109", "hi"); // only a group Space and a receipt were seen for this sender
    expect(group.send).not.toHaveBeenCalled();
    expect(dmSpace.send).not.toHaveBeenCalled();
    expect(app.openSpace).toHaveBeenCalledWith("+14155550109");
  });

  // Integration review I5: the engine sends to E.164; Spectrum's sender.id may be formatted differently.
  for (const raw of ["+1 (415) 555-0101", "4155550101", "1-415-555-0101"]) {
    it(`reuses the Space of inbound "${raw}" for send("+14155550101")`, async () => {
      const app = fakeApp();
      const ch = IMessageChannel.fromApp(app);
      const space = fakeSpace(`any;-;${raw}`);
      app.push(space, inboundText("g1", raw, "hola"));
      expect(await take(ch, 1)).toMatchObject([{ from: "+14155550101" }]);
      await ch.send("+14155550101", "hi");
      expect(space.send).toHaveBeenCalledWith("hi");
      expect(app.openSpace).not.toHaveBeenCalled();
    });
  }

  it("send() to a formatted number hits the E.164 cache and opens with E.164", async () => {
    const app = fakeApp();
    const ch = IMessageChannel.fromApp(app);
    const space = fakeSpace("any;-;+14155550101");
    app.push(space, inboundText("g1", "+14155550101", "hola"));
    await take(ch, 1);
    await ch.send("(415) 555-0101", "hi");
    expect(space.send).toHaveBeenCalledWith("hi");
    await ch.send("415.555.0199", "cold");
    expect(app.openSpace).toHaveBeenCalledWith("+14155550199");
  });

  it("keeps an email handle as-is (never turned into a phone)", async () => {
    const app = fakeApp();
    const ch = IMessageChannel.fromApp(app);
    const space = fakeSpace("any;-;4155550101@example.com");
    app.push(space, inboundText("g1", "4155550101@example.com", "hola"));
    expect(await take(ch, 1)).toMatchObject([{ from: "4155550101@example.com" }]);
    await ch.send("4155550101@example.com", "hi");
    expect(space.send).toHaveBeenCalledWith("hi");
    await ch.send("+14155550101", "other person");
    expect(app.openSpace).toHaveBeenCalledWith("+14155550101");
  });

  it("stop() stops the app", async () => {
    const app = fakeApp();
    await IMessageChannel.fromApp(app).stop();
    expect(app.stop).toHaveBeenCalledTimes(1);
  });
});
