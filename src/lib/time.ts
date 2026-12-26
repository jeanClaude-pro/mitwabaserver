import { z } from 'zod';

/** Business-timezone date handling. Every range is [start, end): start inclusive, end exclusive, in UTC. */
export interface DateRange {
  start: Date;
  end: Date;
}

export const isoDay = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(s);
  }, 'Invalid calendar date');

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function offsetMs(at: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(at);
  const g = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return Date.UTC(g('year'), g('month') - 1, g('day'), g('hour'), g('minute'), g('second')) - Math.floor(at.getTime() / 1000) * 1000;
}

export function dayStart(day: string, tz: string): Date {
  const utc = Date.parse(`${day}T00:00:00Z`);
  let guess = utc - offsetMs(new Date(utc), tz);
  guess = utc - offsetMs(new Date(guess), tz);
  return new Date(guess);
}

export function dayOf(at: Date, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

export const PERIODS = ['today', 'week', 'month', 'year', 'custom'] as const;
export type Period = (typeof PERIODS)[number];

export interface ResolvedPeriod {
  from: string;
  to: string;
  days: number;
  range: DateRange;
  previous: DateRange & { from: string; to: string };
  bucket: 'day' | 'week' | 'month';
}

/** Turns a named period or explicit days into one range, plus the equivalent range just before it. */
export function resolvePeriod(tz: string, period: Period, from?: string, to?: string, now = new Date()): ResolvedPeriod {
  const today = dayOf(now, tz);
  let f = today;
  let t = today;
  if (period === 'week') f = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
  else if (period === 'month') f = `${today.slice(0, 7)}-01`;
  else if (period === 'year') f = `${today.slice(0, 4)}-01-01`;
  else if (period === 'custom') {
    f = from ?? addDays(to ?? today, -29);
    t = to ?? today;
  }
  const days = daysBetween(f, t);
  const pf = addDays(f, -days);
  const pt = addDays(f, -1);
  return {
    from: f, to: t, days,
    range: { start: dayStart(f, tz), end: dayStart(addDays(t, 1), tz) },
    previous: { from: pf, to: pt, start: dayStart(pf, tz), end: dayStart(f, tz) },
    bucket: days <= 45 ? 'day' : days <= 190 ? 'week' : 'month',
  };
}
