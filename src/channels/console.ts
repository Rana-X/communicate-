/**
 * Console channel: read stdin, print outbound. For building the FSM (and the demo) without a phone.
 *
 *   input line   "+14155550109: sí"        -> text from +14155550109
 *                "+14155550109: <photo>"   -> non-text (photo / voice memo / tapback), body ""
 *   output line  "→ +14155550109: <body>"
 *
 * Blank or malformed lines are skipped.
 */
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { Channel, InboundMessage } from "./channel.js";

/** "<photo>", "<voice memo>", "<tapback>" ... */
const NON_TEXT = /^<[a-z][a-z ]*>$/i;

/** "number: body" -> parts, or null for a blank / malformed line. Only the first ":" splits. */
export function parseConsoleLine(line: string): { from: string; body: string; nonText: boolean } | null {
  const i = line.indexOf(":");
  if (i <= 0) return null;
  const from = line.slice(0, i).trim();
  const body = line.slice(i + 1).trim();
  if (!from || !body) return null;
  if (NON_TEXT.test(body)) return { from, body: "", nonText: true };
  return { from, body, nonText: false };
}

export class ConsoleChannel implements Channel {
  readonly kind = "console";
  private readonly input: Readable;
  private readonly output: Writable;

  constructor(io: { input?: Readable; output?: Writable } = {}) {
    this.input = io.input ?? process.stdin;
    this.output = io.output ?? process.stdout;
  }

  async send(to: string, body: string): Promise<{ providerId?: string }> {
    this.output.write(`→ ${to}: ${body}\n`);
    return { providerId: `console-${randomUUID()}` };
  }

  inbound(): AsyncIterable<InboundMessage> {
    const input = this.input;
    return {
      async *[Symbol.asyncIterator]() {
        const rl = createInterface({ input, crlfDelay: Infinity, terminal: false });
        try {
          for await (const line of rl) {
            const parsed = parseConsoleLine(line);
            if (!parsed) continue;
            yield {
              providerId: `console-${randomUUID()}`,
              from: parsed.from,
              body: parsed.body,
              receivedAt: new Date(),
              isGroup: false,
              nonText: parsed.nonText,
            };
          }
        } finally {
          rl.close();
        }
      },
    };
  }
}
