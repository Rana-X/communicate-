/**
 * Local date / hour in a person's timezone, and the send window (default 9am-8pm local).
 * Intl does the timezone math, so DST is handled by the platform's tz database.
 *
 * The window applies to bot-initiated sends only (new check-ins, nudges). tick enforces it;
 * replies to a person's own text go immediately (Ruling R12). See docs/design.md §6a.
 */

const dateFmts = new Map<string, Intl.DateTimeFormat>();
const hourFmts = new Map<string, Intl.DateTimeFormat>();

function cached(cache: Map<string, Intl.DateTimeFormat>, tz: string, make: () => Intl.DateTimeFormat) {
  let f = cache.get(tz);
  if (!f) {
    f = make();
    cache.set(tz, f);
  }
  return f;
}

/** 'YYYY-MM-DD' of `now` in `tz`. */
export function localDate(now: Date, tz: string): string {
  const fmt = cached(
    dateFmts,
    tz,
    () => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }),
  );
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Hour of `now` in `tz`, 0-23. */
export function localHour(now: Date, tz: string): number {
  const fmt = cached(
    hourFmts,
    tz,
    () => new Intl.DateTimeFormat("en-CA", { timeZone: tz, hour: "numeric", hourCycle: "h23" }),
  );
  const hour = fmt.formatToParts(now).find((p) => p.type === "hour")?.value;
  return Number(hour) % 24;
}

/** True when start <= local hour < end. */
export function inSendWindow(now: Date, tz: string, w: { start: number; end: number }): boolean {
  const h = localHour(now, tz);
  return w.start <= h && h < w.end;
}
