/**
 * Time source. Code that needs "now" takes a Clock so tests (and the demo) can move time.
 * Calendar math on local dates ('YYYY-MM-DD') is done in UTC so no host timezone leaks in.
 */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** A clock that only moves when told to. */
export class FakeClock implements Clock {
  private ms: number;

  constructor(iso: string) {
    this.ms = parseInstant(iso);
  }

  now(): Date {
    return new Date(this.ms);
  }

  set(iso: string): void {
    this.ms = parseInstant(iso);
  }

  advanceHours(h: number): void {
    this.ms += h * HOUR_MS;
  }

  advanceDays(d: number): void {
    this.ms += d * DAY_MS;
  }
}

/** Starts at `target`, then runs at the speed of `base` (real time by default). */
export function offsetClock(target: Date, base: Clock = systemClock): Clock {
  const offset = target.getTime() - base.now().getTime();
  return { now: () => new Date(base.now().getTime() + offset) };
}

/** 'YYYY-MM-DD' + n calendar days (n may be negative). */
export function addDays(date: string, n: number): string {
  const { y, m, d } = parseDate(date);
  return formatDate(new Date(Date.UTC(y, m - 1, d) + n * DAY_MS));
}

/** 'YYYY-MM-DD' + n calendar months, day clamped to the target month's end (Jan 31 + 1 = Feb 28). */
export function addMonths(date: string, n: number): string {
  const { y, m, d } = parseDate(date);
  const total = m - 1 + n;
  const ty = y + Math.floor(total / 12);
  const tm = ((total % 12) + 12) % 12; // 0-based
  const lastDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return formatDate(new Date(Date.UTC(ty, tm, Math.min(d, lastDay))));
}

function parseInstant(iso: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`Invalid ISO instant: ${iso}`);
  return ms;
}

function parseDate(date: string): { y: number; m: number; d: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error(`Invalid date (want YYYY-MM-DD): ${date}`);
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    throw new Error(`Invalid date (want YYYY-MM-DD): ${date}`);
  }
  return { y, m, d };
}

function formatDate(dt: Date): string {
  return dt.toISOString().slice(0, 10);
}
