import { getLocalDateKey, localDateTimeToInstant } from "@/lib/trip-time";

/**
 * When reminders run. The screen uses this to show the next one before it is
 * saved, and the server uses it to decide, so the two can't disagree.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** Longer than any clock change skips. */
const MAX_SKIPPED_MINUTES = 180;

export const LEAD_MINUTES = [15, 30, 60, 120] as const;
export type LeadMinutes = (typeof LEAD_MINUTES)[number];
export const DEFAULT_LEAD_MINUTES: LeadMinutes = 30;

export const MAX_ACTIVE_REMINDERS = 20;

/** Sent in the browser when reminders may have changed. */
export const REMINDERS_REFRESH_EVENT = "reminders:refresh";

export const REMINDER_KINDS = ["scheduled", "saved"] as const;
export type ReminderKind = (typeof REMINDER_KINDS)[number];

export type WeeklyChoice = {
  /** 0 is Sunday. */
  days: number[];
  /** "08:30" */
  time: string;
};
export type WeeklyDeparture = WeeklyChoice & { timeZone: string };

export type ReminderView = {
  id: string;
  kind: ReminderKind;
  targetId: string;
  leadMinutes: LeadMinutes;
  weekly: WeeklyDeparture | null;
  /** Whether to add a weather note. */
  weatherNote: boolean;
  enabled: boolean;
  nextDepartureAt: string | null;
  nextRunAt: string | null;
  completedAt: string | null;
  /** Sent back with an edit, so one made from an old copy is refused. */
  revision: number;
};

export function isLeadMinutes(value: unknown): value is LeadMinutes {
  return LEAD_MINUTES.includes(value as LeadMinutes);
}

export function isReminderKind(value: unknown): value is ReminderKind {
  return REMINDER_KINDS.includes(value as ReminderKind);
}

export function parseWeeklyChoice(
  days: unknown,
  time: unknown,
): { ok: true; value: WeeklyChoice } | { ok: false; message: string } {
  if (
    !Array.isArray(days) ||
    days.length === 0 ||
    days.length > 7 ||
    !days.every((day) => Number.isInteger(day) && day >= 0 && day <= 6)
  ) {
    return { ok: false, message: "Choose at least one day." };
  }

  return typeof time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(time)
    ? { ok: true, value: { days: [...new Set<number>(days)].sort(), time } }
    : { ok: false, message: "Choose a time." };
}

/**
 * The instant of a local time. If the clocks skip it, this is the first minute
 * after the gap. If it happens twice, it's the first.
 */
function resolveLocalTime(local: string, timeZone: string) {
  const wall = Date.parse(`${local}:00Z`);

  for (let minutes = 0; minutes <= MAX_SKIPPED_MINUTES; minutes += 1) {
    const result = localDateTimeToInstant(
      new Date(wall + minutes * MINUTE_MS).toISOString().slice(0, 16),
      timeZone,
    );

    if (result.ok) return result.instant;
    if (result.reason === "invalid") return null;
  }

  return null;
}

/** The first weekly departure after an instant. */
export function getNextWeeklyDeparture({ days, time, timeZone }: WeeklyDeparture, after: Date) {
  const today = Date.parse(`${getLocalDateKey(after, timeZone)}T00:00:00Z`);

  // Through the same day next week, in case today's has gone.
  for (let ahead = 0; ahead <= 7; ahead += 1) {
    const date = new Date(today + ahead * DAY_MS);
    if (!days.includes(date.getUTCDay())) continue;

    const departure = resolveLocalTime(`${date.toISOString().slice(0, 10)}T${time}`, timeZone);
    if (departure && departure > after) return departure;
  }

  return null;
}

export function getRunAt(departureAt: Date, leadMinutes: number) {
  return new Date(departureAt.getTime() - leadMinutes * MINUTE_MS);
}

/** The first weekly departure whose reminder hasn't already been missed. */
export function getNextWeeklyReminder(weekly: WeeklyDeparture, leadMinutes: number, now: Date) {
  return getNextWeeklyDeparture(weekly, new Date(now.getTime() + leadMinutes * MINUTE_MS));
}

/** The lead times that aren't too late for a departure. */
export function getUsableLeads(departureAt: Date, now: Date) {
  return LEAD_MINUTES.filter((minutes) => getRunAt(departureAt, minutes) > now);
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** "30 minutes", "1 hour", "1 hour 45 minutes" */
export function formatMinutes(total: number) {
  const hours = Math.floor(total / 60);
  const minutes = total % 60;

  return [hours > 0 ? plural(hours, "hour") : "", minutes > 0 || hours === 0 ? plural(minutes, "minute") : ""]
    .filter(Boolean)
    .join(" ");
}

/** The time left, rounded up, so it never says there are 0 minutes to go. */
export function formatTimeLeft(departureAt: Date, now: Date) {
  return formatMinutes(Math.max(1, Math.ceil((departureAt.getTime() - now.getTime()) / MINUTE_MS)));
}
