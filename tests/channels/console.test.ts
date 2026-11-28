import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import type { Channel, InboundMessage } from "../../src/channels/channel.js";
import { ConsoleChannel, parseConsoleLine } from "../../src/channels/console.js";
import { debounced, makeChannel } from "../../src/channels/index.js";

async function collect(it: AsyncIterable<InboundMessage>): Promise<InboundMessage[]> {
  const out: InboundMessage[] = [];
  for await (const m of it) out.push(m);
  return out;
}

describe("ConsoleChannel", () => {
  it("parses 'number: body' lines and marks <photo> as non-text", async () => {
    const input = new PassThrough();
    const ch = new ConsoleChannel({ input, output: new PassThrough() });
    input.end("+14155550109: sí\n+14155550109: <photo>\n");
    const msgs = await collect(ch.inbound());
    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toMatchObject({ from: "+14155550109", body: "sí", nonText: false, isGroup: false });
    expect(msgs[1]).toMatchObject({ from: "+14155550109", body: "", nonText: true });
    expect(msgs[0]!.providerId).not.toBe(msgs[1]!.providerId);
  });

  it("skips blank and malformed lines", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const ch = new ConsoleChannel({ input, output });
    input.end("\n   \nno colon here\n+14155550109: hola: qué tal\n");
    const msgs = await collect(ch.inbound());
    expect(msgs.map((m) => m.body)).toEqual(["hola: qué tal"]);
  });

  it("prints outbound lines", async () => {
    const output = new PassThrough();
    let printed = "";
    output.on("data", (c: Buffer) => (printed += c.toString()));
    const ch = new ConsoleChannel({ input: new PassThrough(), output });
    expect(ch.kind).toBe("console");
    await ch.send("+14155550109", "hola");
    expect(printed).toContain("→ +14155550109: hola");
  });

  it("parseConsoleLine reads number, body and non-text markers", () => {
    expect(parseConsoleLine("+14155550109: 24")).toEqual({ from: "+14155550109", body: "24", nonText: false });
    expect(parseConsoleLine("+14155550109: <voice memo>")).toEqual({ from: "+14155550109", body: "", nonText: true });
    expect(parseConsoleLine("hello")).toBeNull();
    expect(parseConsoleLine("+14155550109:")).toBeNull();
  });
});

describe("makeChannel", () => {
  it("console -> ConsoleChannel", async () => {
    const ch = await makeChannel("console");
    expect(ch.kind).toBe("console");
  });

  it("imessage without creds throws (R6), and never connects", async () => {
    await expect(makeChannel("imessage")).rejects.toThrow(/creds|SPECTRUM/i);
    await expect(makeChannel("imessage", { projectId: "", projectSecret: "" })).rejects.toThrow();
  });

  it("debounced() merges a sender's burst and keeps send/kind", async () => {
    const sent: string[] = [];
    const parts: InboundMessage[] = [
      { providerId: "a", from: "+14155550109", body: "sí", receivedAt: new Date() },
      { providerId: "b", from: "+14155550109", body: "$24", receivedAt: new Date() },
    ];
    const inner: Channel = {
      kind: "imessage",
      async send(to, body) {
        sent.push(`${to}|${body}`);
        return { providerId: "x" };
      },
      inbound: () =>
        (async function* () {
          yield* parts;
        })(),
    };
    const ch = debounced(inner, 5);
    expect(ch.kind).toBe("imessage");
    expect(await ch.send("+1", "hi")).toEqual({ providerId: "x" });
    expect(sent).toEqual(["+1|hi"]);
    const msgs = await collect(ch.inbound());
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ body: "sí\n$24", providerId: "a+b" });
  });
});
