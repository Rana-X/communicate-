import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboundMessage } from "../../src/channels/channel.js";
import { debounceInbound } from "../../src/channels/debounce.js";

/** A pushable async iterable: push() yields a message, end() finishes the stream. */
function queue() {
  const items: InboundMessage[] = [];
  let done = false;
  let wake: (() => void) | undefined;
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  return {
    push(m: InboundMessage) {
      items.push(m);
      notify();
    },
    end() {
      done = true;
      notify();
    },
    async *[Symbol.asyncIterator](): AsyncGenerator<InboundMessage> {
      for (;;) {
        const next = items.shift();
        if (next) {
          yield next;
          continue;
        }
        if (done) return;
        await new Promise<void>((r) => (wake = r));
      }
    },
  };
}

/** Collects everything the debounced stream emits. */
function collect(source: AsyncIterable<InboundMessage>) {
  const out: InboundMessage[] = [];
  const finished = (async () => {
    for await (const m of source) out.push(m);
  })();
  return { out, finished };
}

const t0 = new Date("2026-11-27T18:00:00Z").getTime();
function msg(id: string, from: string, body: string, atSec: number, nonText = false): InboundMessage {
  return { providerId: id, from, body, receivedAt: new Date(t0 + atSec * 1000), isGroup: false, nonText };
}

const QUIET = 25_000;

describe("debounceInbound", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("merges three bubbles within 25s into one message", async () => {
    const q = queue();
    const { out } = collect(debounceInbound(q, QUIET));
    q.push(msg("a", "+1415", "sí", 0));
    await vi.advanceTimersByTimeAsync(5_000);
    q.push(msg("b", "+1415", "en Tartine", 5));
    await vi.advanceTimersByTimeAsync(4_000);
    q.push(msg("c", "+1415", "$24", 9));
    await vi.advanceTimersByTimeAsync(24_000); // t = 33s: 24s since last bubble
    expect(out).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000); // t = 34s
    expect(out).toEqual([
      { providerId: "a+b+c", from: "+1415", body: "sí\nen Tartine\n$24", receivedAt: new Date(t0 + 9_000), isGroup: false, nonText: false },
    ]);
  });

  it("keeps senders separate", async () => {
    const q = queue();
    const { out } = collect(debounceInbound(q, QUIET));
    q.push(msg("a", "+1415", "sí", 0));
    await vi.advanceTimersByTimeAsync(10_000);
    q.push(msg("x", "+1628", "no", 10));
    await vi.advanceTimersByTimeAsync(15_000); // t = 25s: first sender is quiet
    expect(out.map((m) => m.providerId)).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(10_000); // t = 35s: second sender is quiet
    expect(out.map((m) => [m.providerId, m.from, m.body])).toEqual([
      ["a", "+1415", "sí"],
      ["x", "+1628", "no"],
    ]);
  });

  it("a photo plus text is text", async () => {
    const q = queue();
    const { out } = collect(debounceInbound(q, QUIET));
    q.push(msg("p", "+1415", "", 0, true));
    await vi.advanceTimersByTimeAsync(2_000);
    q.push(msg("t", "+1415", "mi nuevo trabajo", 2));
    await vi.advanceTimersByTimeAsync(QUIET);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ providerId: "p+t", body: "mi nuevo trabajo", nonText: false });
  });

  it("only photos stay nonText", async () => {
    const q = queue();
    const { out } = collect(debounceInbound(q, QUIET));
    q.push(msg("p1", "+1415", "", 0, true));
    q.push(msg("p2", "+1415", "", 1, true));
    await vi.advanceTimersByTimeAsync(QUIET + 1_000);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ providerId: "p1+p2", body: "", nonText: true });
  });

  it("flushes pending messages when the source ends", async () => {
    const q = queue();
    const { out, finished } = collect(debounceInbound(q, QUIET));
    q.push(msg("a", "+1415", "sí", 0));
    await vi.advanceTimersByTimeAsync(1_000);
    q.end();
    await vi.advanceTimersByTimeAsync(0);
    await finished;
    expect(out.map((m) => m.body)).toEqual(["sí"]);
  });

  it("flushes a non-stop texter after the max hold", async () => {
    const q = queue();
    const { out } = collect(debounceInbound(q, QUIET, 60_000));
    for (let s = 0; s <= 70; s += 10) {
      q.push(msg(`m${s}`, "+1415", `b${s}`, s));
      await vi.advanceTimersByTimeAsync(10_000);
    }
    // Parts at 0..50s flushed at 60s; 60s and 70s are a new hold.
    expect(out.map((m) => m.providerId)).toEqual(["m0+m10+m20+m30+m40+m50"]);
    await vi.advanceTimersByTimeAsync(QUIET);
    expect(out.map((m) => m.providerId)).toEqual(["m0+m10+m20+m30+m40+m50", "m60+m70"]);
  });

  it("stops the source when the consumer stops early", async () => {
    const q = queue();
    let returned = false;
    const source: AsyncIterable<InboundMessage> = {
      [Symbol.asyncIterator]() {
        const it = q[Symbol.asyncIterator]();
        return {
          next: () => it.next(),
          return: async () => {
            returned = true;
            q.end();
            return { done: true as const, value: undefined };
          },
        };
      },
    };
    q.push(msg("a", "+1415", "sí", 0));
    const first = (async () => {
      for await (const m of debounceInbound(source, 1_000)) return m.providerId;
      return undefined;
    })();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await first).toBe("a");
    await vi.advanceTimersByTimeAsync(0);
    expect(returned).toBe(true);
  });

  it("passes a source error on after flushing held messages", async () => {
    const boom = new Error("stream died");
    async function* failing(): AsyncGenerator<InboundMessage> {
      yield msg("a", "+1415", "sí", 0);
      throw boom;
    }
    const out: InboundMessage[] = [];
    const run = (async () => {
      for await (const m of debounceInbound(failing(), QUIET)) out.push(m);
    })();
    const settled = run.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(await settled).toBe(boom);
    expect(out.map((m) => m.providerId)).toEqual(["a"]);
  });

  // Groups are ignored downstream; a DM must not be merged into (and dropped with) a group text.
  it("keeps a sender's group texts apart from their DMs", async () => {
    const q = queue();
    const { out } = collect(debounceInbound(q, QUIET));
    q.push({ ...msg("g", "+1415", "lol", 0), isGroup: true });
    q.push(msg("a", "+1415", "sí", 1));
    await vi.advanceTimersByTimeAsync(QUIET + 1_000);
    expect(out.map((m) => [m.providerId, m.isGroup])).toEqual([
      ["g", true],
      ["a", false],
    ]);
  });
});
