/**
 * Inbound debounce: people text in bursts ("sí" / "en Tartine" / "$24"). Hold each sender's
 * bubbles until `quietMs` passes with nothing new from them, then emit ONE merged message.
 *   body       text bodies joined with "\n" (non-text parts dropped)
 *   providerId part ids joined with "+"
 *   nonText    true only if every part was non-text
 *   receivedAt the last part's
 * A sender's group texts and DMs are kept apart, so a DM is never dropped along with a group.
 * When the source ends, anything still held is flushed at once.
 * Use with INBOUND_DEBOUNCE_SECONDS * 1000 (src/fsm/states.ts).
 */
import type { InboundMessage } from "./channel.js";

interface Pending {
  parts: InboundMessage[];
  timer: ReturnType<typeof setTimeout>;
}

function merge(parts: readonly InboundMessage[]): InboundMessage {
  const last = parts[parts.length - 1];
  if (!last) throw new Error("merge() needs at least one message");
  const texts = parts.filter((p) => !p.nonText && p.body !== "").map((p) => p.body);
  return {
    providerId: parts.map((p) => p.providerId).join("+"),
    from: last.from,
    body: texts.join("\n"),
    receivedAt: last.receivedAt,
    isGroup: last.isGroup ?? false,
    nonText: parts.every((p) => p.nonText === true),
  };
}

export function debounceInbound(source: AsyncIterable<InboundMessage>, quietMs: number): AsyncIterable<InboundMessage> {
  return {
    async *[Symbol.asyncIterator]() {
      const pending = new Map<string, Pending>();
      const ready: InboundMessage[] = [];
      let sourceDone = false;
      let sourceError: unknown;
      let failed = false;
      let wake: (() => void) | undefined;
      const notify = () => {
        wake?.();
        wake = undefined;
      };

      const flush = (key: string) => {
        const p = pending.get(key);
        if (!p) return;
        clearTimeout(p.timer);
        pending.delete(key);
        ready.push(merge(p.parts));
        notify();
      };

      const it = source[Symbol.asyncIterator]();
      let stopped = false;
      const pump = (async () => {
        try {
          for (;;) {
            const r = await it.next();
            if (r.done || stopped) break;
            const m = r.value;
            const key = `${m.isGroup ? "group" : "dm"}:${m.from}`;
            const p = pending.get(key);
            if (p) clearTimeout(p.timer);
            const parts = p ? [...p.parts, m] : [m];
            pending.set(key, { parts, timer: setTimeout(() => flush(key), quietMs) });
          }
        } catch (err) {
          sourceError = err;
          failed = true;
        } finally {
          for (const key of [...pending.keys()]) flush(key);
          sourceDone = true;
          notify();
        }
      })();

      try {
        for (;;) {
          const next = ready.shift();
          if (next) {
            yield next;
            continue;
          }
          if (sourceDone) break;
          await new Promise<void>((r) => (wake = r));
        }
        await pump;
        if (failed) throw sourceError;
      } finally {
        // Consumer stopped early (break/return): stop the source too, without waiting on it.
        if (!sourceDone) {
          stopped = true;
          void Promise.resolve(it.return?.()).catch(() => {});
        }
        for (const p of pending.values()) clearTimeout(p.timer);
        pending.clear();
      }
    },
  };
}
