import { getTripTimeZone } from "@/lib/country-config";
import { formatLocalDateTime } from "@/lib/trip-time";

/**
 * When a planned trip counts as being: its departure if it was scheduled,
 * otherwise when it was searched for, which is when it was to leave.
 *
 * Saved plans are listed, filtered and added up by this one date. They used
 * to go by when the search was made, so a trip searched for on 30 November
 * and leaving on 1 December counted as a November trip.
 */
export type DatedRecord = {
  departureMode?: unknown;
  scheduledAt?: unknown;
  createdAt?: unknown;
  country?: unknown;
  timeZone?: unknown;
};

function toDate(value: unknown): Date | null {
  if (!(value instanceof Date) && typeof value !== "string" && typeof value !== "number") return null;

  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Null when the record has no usable date, rather than guessing one. */
export function getTripDate(record: DatedRecord): Date | null {
  const departure = record.departureMode === "scheduled" ? toDate(record.scheduledAt) : null;

  return departure ?? toDate(record.createdAt);
}

/** The calendar day ("2026-11-30") it is on that date, where the trip starts. */
export function getTripDay(record: DatedRecord): string | null {
  const date = getTripDate(record);

  return date
    ? formatLocalDateTime(date, getTripTimeZone(record.timeZone, record.country)).slice(0, 10)
    : null;
}
