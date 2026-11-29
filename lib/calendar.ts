import { formatLocalDateTime, getLocalClock, getLocalDateKey, getOffsetMs, localDateTimeToInstant } from "@/lib/trip-time";

/**
 * Calendar files (.ics, RFC 5545) for trips. The person's own calendar app
 * does the reminding, so it works while this app is closed.
 *
 * A one-off trip is an instant, so it is written in UTC. A weekly trip can't
 * be: 08:30 in London is a different UTC time in summer, and a fixed one would
 * be an hour out for half the year. It is written in local time, with the
 * zone's clock changes alongside.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export const ALARM_MINUTES = 30;
export const CALENDAR_CONTENT_TYPE = "text/calendar";
export const CALENDAR_FILE_NAME = "nobojatra-trip.ics";

/** In the order `getLocalClock` counts them: 0 is Sunday. */
export const CALENDAR_DAYS = [
  { code: "SU", label: "Sunday" },
  { code: "MO", label: "Monday" },
  { code: "TU", label: "Tuesday" },
  { code: "WE", label: "Wednesday" },
  { code: "TH", label: "Thursday" },
  { code: "FR", label: "Friday" },
  { code: "SA", label: "Saturday" },
] as const;

export type CalendarDay = (typeof CALENDAR_DAYS)[number]["code"];

export type WeeklyTimes = {
  days: CalendarDay[];
  /** "08:30", on a clock where the trip starts. */
  time: string;
};

type CalendarTrip = {
  /** The same every time for one trip, so adding it again can update it. */
  uid: string;
  summary: string;
  /** Where the trip starts. */
  location: string;
  description: string[];
  /** Opens the trip in the app. Null if the app's address isn't known. */
  link: string | null;
};

// ── Text ──

/** Escapes a text value. Control characters aren't allowed in one, so they go. */
export function escapeText(value: string) {
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/[,;\\]/g, "\\$&")
    .replace(/\n/g, "\\n");
}

const MAX_LINE_BYTES = 75;
const encoder = new TextEncoder();
const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });

/**
 * Wraps a line at 75 bytes of UTF-8, as the format requires. A Bangla letter
 * is three bytes and often several code points, so lines are only broken
 * between whole characters. One too long for any line is broken between its
 * code points, which never splits a byte sequence.
 */
export function foldLine(line: string) {
  const lines: string[] = [];
  let current = "";
  let bytes = 0;

  const add = (text: string, size: number) => {
    if (bytes + size > MAX_LINE_BYTES) {
      lines.push(current);
      // A continuation starts with a space, which counts towards its length.
      current = " ";
      bytes = 1;
    }
    current += text;
    bytes += size;
  };

  for (const { segment } of segmenter.segment(line)) {
    const size = encoder.encode(segment).length;

    if (size < MAX_LINE_BYTES) add(segment, size);
    else for (const point of segment) add(point, encoder.encode(point).length);
  }

  return [...lines, current].join("\r\n");
}

/** 20261201T030000Z */
function formatUtc(instant: Date) {
  return `${instant.toISOString().slice(0, 19).replace(/[-:]/g, "")}Z`;
}

/** "2026-12-01T09:00" as 20261201T090000 */
function formatLocal(local: string) {
  return `${local.replace(/[-:]/g, "")}00`;
}

// ── Time zones ──

type ClockChange = {
  month: number;
  /** Which Sunday of the month. -1 is the last. */
  sunday: 1 | 2 | -1;
  /** On the clock just before it changes. */
  hour: number;
};

/** Every way the clocks change in the countries the app covers. */
const CLOCK_RULES: Array<{ forward: ClockChange; back: ClockChange }> = [
  // United States
  { forward: { month: 3, sunday: 2, hour: 2 }, back: { month: 11, sunday: 1, hour: 2 } },
  // United Kingdom
  { forward: { month: 3, sunday: -1, hour: 1 }, back: { month: 10, sunday: -1, hour: 2 } },
];

/** How many years ahead a zone's rule must be right for. */
const YEARS_CHECKED = 10;

function getChangeDay(year: number, { month, sunday }: ClockChange) {
  if (sunday === -1) {
    const last = new Date(Date.UTC(year, month, 0));
    return last.getUTCDate() - last.getUTCDay();
  }

  const first = new Date(Date.UTC(year, month - 1, 1));
  return 1 + ((7 - first.getUTCDay()) % 7) + (sunday - 1) * 7;
}

/** The clock reading when it changes, as if it were UTC. */
function getChangeWallMs(year: number, change: ClockChange) {
  return Date.UTC(year, change.month - 1, getChangeDay(year, change), change.hour);
}

/** "+0530", "-0500" */
function formatOffset(offsetMs: number) {
  const minutes = Math.abs(offsetMs) / MINUTE_MS;
  const pad = (value: number) => String(value).padStart(2, "0");

  return `${offsetMs < 0 ? "-" : "+"}${pad(Math.floor(minutes / 60))}${pad(minutes % 60)}`;
}

/**
 * A zone's definition, or null if it can't be written correctly.
 *
 * Nothing here says which zone follows which rule. Each rule is compared with
 * this server's own time zone data for the years ahead, and is used only if
 * it agrees with every clock change. If a country changes its rules, this
 * stops matching instead of producing events at the wrong time.
 */
export function buildTimeZone(timeZone: string, now: Date): string[] | null {
  const firstYear = now.getUTCFullYear();
  const years = Array.from({ length: YEARS_CHECKED + 1 }, (_, index) => firstYear + index);
  const offsetAt = (ms: number) => getOffsetMs(new Date(ms), timeZone);
  const standard = offsetAt(Date.UTC(firstYear, 0, 15));
  const summer = offsetAt(Date.UTC(firstYear, 6, 15));

  const matches = (isSummer: (ms: number) => boolean) =>
    years.every((year) =>
      Array.from({ length: 12 }, (_, month) => Date.UTC(year, month, 15)).every(
        (ms) => offsetAt(ms) === (isSummer(ms) ? summer : standard),
      ));

  // The year before, so the definition is already in force for any event.
  const observance = (name: "STANDARD" | "DAYLIGHT", from: number, to: number, change: ClockChange | null) => [
    `BEGIN:${name}`,
    `DTSTART:${formatLocal(
      new Date(change ? getChangeWallMs(firstYear - 1, change) : Date.UTC(firstYear - 1, 0, 1)).toISOString().slice(0, 16),
    )}`,
    ...(change ? [`RRULE:FREQ=YEARLY;BYMONTH=${change.month};BYDAY=${change.sunday}SU`] : []),
    `TZOFFSETFROM:${formatOffset(from)}`,
    `TZOFFSETTO:${formatOffset(to)}`,
    `END:${name}`,
  ];
  const define = (observances: string[]) => [
    "BEGIN:VTIMEZONE",
    `TZID:${timeZone}`,
    ...observances,
    "END:VTIMEZONE",
  ];

  if (standard === summer) {
    return matches(() => false) ? define(observance("STANDARD", standard, standard, null)) : null;
  }

  const rule = CLOCK_RULES.find(({ forward, back }) => {
    const changes = years.map((year) => ({
      forward: getChangeWallMs(year, forward) - standard,
      back: getChangeWallMs(year, back) - summer,
    }));

    return (
      changes.every((change) =>
        offsetAt(change.forward - MINUTE_MS) === standard &&
        offsetAt(change.forward) === summer &&
        offsetAt(change.back - MINUTE_MS) === summer &&
        offsetAt(change.back) === standard) &&
      matches((ms) => changes.some((change) => ms >= change.forward && ms < change.back))
    );
  });

  return rule
    ? define([
        ...observance("STANDARD", summer, standard, rule.back),
        ...observance("DAYLIGHT", standard, summer, rule.forward),
      ])
    : null;
}

// ── Weekly times ──

/** Reads `days=MO,WE&time=08:30`, or says what is wrong with it. */
export function parseWeeklyTimes(
  days: string | null,
  time: string | null,
): { ok: true; value: WeeklyTimes } | { ok: false; message: string } {
  const chosen = new Set((days ?? "").split(",").filter(Boolean));
  const known = CALENDAR_DAYS.filter(({ code }) => chosen.has(code)).map(({ code }) => code);

  if (known.length === 0 || known.length !== chosen.size) {
    return { ok: false, message: "Choose at least one day." };
  }

  return time && /^([01]\d|2[0-3]):[0-5]\d$/.test(time)
    ? { ok: true, value: { days: known, time } }
    : { ok: false, message: "Choose a time." };
}

/**
 * The first chosen day and time after now ("2026-12-01T08:30"), where the trip
 * starts. An event's start has to be one of its own repeats, or some calendars
 * add it as an extra one.
 */
export function getFirstWeeklyStart({ days, time }: WeeklyTimes, timeZone: string, now: Date) {
  const today = Date.parse(`${getLocalDateKey(now, timeZone)}T00:00:00Z`);

  // Two weeks, because the clocks can skip the only time in one of them.
  for (let ahead = 0; ahead <= 14; ahead += 1) {
    const local = `${new Date(today + ahead * DAY_MS).toISOString().slice(0, 10)}T${time}`;
    const start = localDateTimeToInstant(local, timeZone);

    if (
      start.ok &&
      start.instant > now &&
      days.includes(CALENDAR_DAYS[getLocalClock(start.instant, timeZone).weekdayIndex].code)
    ) {
      return formatLocalDateTime(start.instant, timeZone);
    }
  }

  return null;
}

// ── Files ──

/** Goes up each time, so a calendar can tell the newer of two copies. */
function getSequence(now: Date) {
  return Math.max(0, Math.floor((now.getTime() - Date.UTC(2026, 0, 1)) / 1000));
}

function buildFile(trip: CalendarTrip, timing: string[], timeZone: string[], now: Date) {
  const description = [...trip.description, ...(trip.link ? [`Open in NoboJatra: ${trip.link}`] : [])];

  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//NoboJatra//Trips//EN",
    "CALSCALE:GREGORIAN",
    ...timeZone,
    "BEGIN:VEVENT",
    `UID:${trip.uid}`,
    `DTSTAMP:${formatUtc(now)}`,
    `SEQUENCE:${getSequence(now)}`,
    ...timing,
    `SUMMARY:${escapeText(trip.summary)}`,
    `LOCATION:${escapeText(trip.location)}`,
    `DESCRIPTION:${escapeText(description.join("\n"))}`,
    ...(trip.link ? [`URL:${trip.link}`] : []),
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    `DESCRIPTION:${escapeText(trip.summary)}`,
    `TRIGGER:-PT${ALARM_MINUTES}M`,
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ].map((line) => `${foldLine(line)}\r\n`).join("");
}

/** A place's own name, without the address a search result adds. */
const shortName = (label: string) => label.split(",")[0].trim() || label;

const NOT_A_BOOKING = "This is a plan, not a booking.";

/** A trip at one time. It has an end only if there is a travel estimate. */
export function buildScheduledTripFile(
  trip: {
    id: string;
    originLabel: string;
    destinationLabel: string;
    vehicleName: string | null;
    departureAt: Date;
    arrivalAt: Date | null;
  },
  link: string | null,
  now: Date,
) {
  const { departureAt, arrivalAt } = trip;

  return buildFile(
    {
      uid: `scheduled-${trip.id}@nobojatra`,
      summary: `${shortName(trip.originLabel)} → ${shortName(trip.destinationLabel)}`,
      location: trip.originLabel,
      description: [
        `From: ${trip.originLabel}`,
        `To: ${trip.destinationLabel}`,
        ...(trip.vehicleName ? [`Ride: ${trip.vehicleName}`] : []),
        ...(arrivalAt ? ["The end time is an estimate."] : []),
        NOT_A_BOOKING,
      ],
      link,
    },
    [
      `DTSTART:${formatUtc(departureAt)}`,
      ...(arrivalAt && arrivalAt > departureAt ? [`DTEND:${formatUtc(arrivalAt)}`] : []),
    ],
    [],
    now,
  );
}

/**
 * A saved trip, repeated each week. It has no end time, because a saved trip
 * has no travel estimate. Null if its zone can't be written correctly.
 */
export function buildWeeklyTripFile(
  trip: { id: string; name: string; originLabel: string; destinationLabel: string; timeZone: string },
  times: WeeklyTimes,
  link: string | null,
  now: Date,
) {
  const zone = buildTimeZone(trip.timeZone, now);
  const start = getFirstWeeklyStart(times, trip.timeZone, now);

  if (!zone || !start) return null;

  return buildFile(
    {
      uid: `saved-${trip.id}@nobojatra`,
      summary: trip.name,
      location: trip.originLabel,
      description: [`From: ${trip.originLabel}`, `To: ${trip.destinationLabel}`, NOT_A_BOOKING],
      link,
    },
    [
      `DTSTART;TZID=${trip.timeZone}:${formatLocal(start)}`,
      `RRULE:FREQ=WEEKLY;BYDAY=${times.days.join(",")}`,
    ],
    zone,
    now,
  );
}
