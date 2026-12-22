import { DAY_PARAM, MAX_DAY_OFFSET } from "./view";

/**
 * All Events links use a calendar date in the viewer's zone. Older links may use from for the starting date.
 */
export const DATE_PARAM = "date";
/** Maximum number of days the responsive calendar can show at once. */
export const MAX_DAY_COLUMNS = 5;
/** How many days a dated read covers at a time, in blocks counted from `READ_BLOCK_ORIGIN`. */
export const DATE_READ_BLOCK_DAYS = 14;
const READ_BLOCK_ORIGIN = "1970-01-01";
const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar date as YYYY-MM-DD, or null ("2026-02-30" is not one). */
function calendarDate(value: string | null): string | null {
  if (!value || !DATE_RE.test(value)) return null;
  const at = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== value ? null : value;
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

/** The first visible day in a single-day link, when the calendar offers it. */
function selectedDate(params: URLSearchParams, min: string, max: string): string | null {
  const date = calendarDate(params.get(DATE_PARAM) ?? params.get("from"));
  return date && date >= min && date <= max ? date : null;
}

/**
 * The viewer's starting day: from their today to a year ahead. `calendarBound` accepts a wider window on purpose
 * (from UTC's yesterday, the earliest today of any zone), so the server's read also covers a viewer west of UTC
 * whose today is still UTC's yesterday; on the UTC server such a date reads as the default view until hydration.
 */
export function readStartDate(params: URLSearchParams, today: string): string | null {
  return selectedDate(params, today, addDays(today, MAX_DAY_OFFSET));
}

/** Use the same read key across time zones, allowing for viewers a day behind or ahead of UTC. */
export function calendarBound(params: URLSearchParams, now: number): string | undefined {
  const utcToday = new Date(now).toISOString().slice(0, 10);
  const last = addDays(utcToday, MAX_DAY_OFFSET + 1);
  const start = selectedDate(params, addDays(utcToday, -1), last);
  if (!start) return undefined;
  // Fixed blocks let adjacent pages share a read. Cover the widest row even at the last selectable start.
  const end = addDays(start, MAX_DAY_COLUMNS - 1);
  const block = Math.ceil((daysBetween(READ_BLOCK_ORIGIN, end) + 1) / DATE_READ_BLOCK_DAYS) * DATE_READ_BLOCK_DAYS;
  const blockEnd = addDays(READ_BLOCK_ORIGIN, block - 1);
  // Two days past the last visible date covers its end in every time zone.
  return `${addDays(blockEnd, 2)}T00:00:00.000Z`;
}

/** A pager step in date mode: like a selection, but it stays on the dated read even when it lands on today. */
export function withPagedDate(params: URLSearchParams, date: string, today: string): URLSearchParams {
  const out = withStartDate(params, date, today);
  out.set(DATE_PARAM, date);
  return out;
}

/** A selection replaces a legacy range and pager position, preserving unrelated query parameters. */
export function withStartDate(params: URLSearchParams, date: string, today: string): URLSearchParams {
  const out = new URLSearchParams(params);
  out.delete("from");
  out.delete("to");
  out.delete(DAY_PARAM);
  if (date === today) out.delete(DATE_PARAM);
  else out.set(DATE_PARAM, date);
  return out;
}
