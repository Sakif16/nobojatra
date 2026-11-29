import type { CountryCode } from "@/lib/country-config";
import { getLocalClock, getLocalDateKey } from "@/lib/trip-time";

/**
 * The monthly summary of saved plans: calculations only, with nothing
 * server-only, so they can be tested on their own.
 *
 * It describes plans, not journeys. The app doesn't know whether a trip
 * happened, and every fare is an estimate. A missing value is left out and
 * counted as missing, never as zero, and amounts in different currencies are
 * never added together.
 */

/** Months that can be viewed, counting this one. */
export const SUMMARY_MONTHS = 6;

/** The most plans read. Above this, there are no totals rather than partial ones. */
export const MAX_SUMMARY_PLANS = 1_000;

/** Below this many plans last month, one plan would be a swing of over a third. */
export const MIN_PLANS_FOR_PERCENT = 3;

export const MAX_TOP_PAIRS = 3;

export type PlanPlace = { label: string; lat: number; lng: number };

/** One saved plan. Null means that the record has no usable value. */
export type PlanRow = {
  /** The trip date, as an ISO instant. See lib/trip-date. */
  date: string;
  /** The zone where the trip starts, already checked. */
  timeZone: string;
  country: CountryCode;
  distanceKm: number | null;
  /** Travel and waits together. */
  durationMin: number | null;
  fare: { low: number; high: number } | null;
  vehicle: { provider: string; vehicleType: string; label: string } | null;
  origin: PlanPlace | null;
  destination: PlanPlace | null;
};

/** A total, and how many plans it came from. */
export type Coverage = { total: number; count: number };

export type CurrencyFares = {
  /** Decides the currency. */
  country: CountryCode;
  plans: number;
  /** How many of those plans have a fare. The amounts below cover only these. */
  priced: number;
  low: number;
  high: number;
  /** The average of each plan's midpoint. Null when none has a fare. */
  averageMid: number | null;
};

export type TimeOfDay = "night" | "morning" | "afternoon" | "evening";

export type MonthlySummary = {
  month: string;
  plans: number;
  distance: Coverage;
  duration: Coverage;
  fares: CurrencyFares[];
  rides: Array<{ provider: string; vehicleType: string; label: string; count: number; percent: number }>;
  /** Plans whose ride isn't recorded, which the rides above leave out. */
  unknownRides: number;
  topPairs: Array<{ origin: string; destination: string; count: number }>;
  /** Null when no single weekday or time stands out. 0 is Sunday. */
  busiestWeekday: { weekday: number; count: number } | null;
  busiestTime: { time: TimeOfDay; count: number } | null;
  /** Every month that can be viewed, oldest first. */
  months: Array<{ month: string; plans: number; fares: CurrencyFares[] }>;
  comparison: {
    previousMonth: string;
    /** Compares days 1 to this in both months. Null compares both in full. */
    throughDay: number | null;
    current: { plans: number; distance: Coverage };
    previous: { plans: number; distance: Coverage };
    /** Null when there is too little to compare as a percentage. */
    plansPercent: number | null;
    distancePercent: number | null;
  };
};

// ── Months ──

/** A month ("2026-11") moved by a number of months. */
export function shiftMonth(month: string, by: number): string {
  const [year, number] = month.split("-").map(Number);
  return new Date(Date.UTC(year, number - 1 + by, 1)).toISOString().slice(0, 7);
}

export function getDaysInMonth(month: string): number {
  const [year, number] = month.split("-").map(Number);
  // Day 0 of the next month is the last day of this one.
  return new Date(Date.UTC(year, number, 0)).getUTCDate();
}

/** The months that can be viewed, newest first. `timeZone` decides what today is. */
export function getSummaryMonths(now: Date, timeZone: string): string[] {
  const current = getLocalDateKey(now, timeZone).slice(0, 7);
  return Array.from({ length: SUMMARY_MONTHS }, (_, index) => shiftMonth(current, -index));
}

/** The days to read: every month that can be viewed, and the one before to compare with. */
export function getSummaryPeriod(now: Date, timeZone: string): { from: string; to: string } {
  const months = getSummaryMonths(now, timeZone);
  const current = months[0];

  return {
    from: `${shiftMonth(months[months.length - 1], -1)}-01`,
    to: `${current}-${String(getDaysInMonth(current)).padStart(2, "0")}`,
  };
}

// ── Totals ──

/** Distances have one decimal place. This removes what adding them brings in. */
const round = (value: number) => Math.round(value * 10) / 10;

function cover(values: Array<number | null>): Coverage {
  const known = values.filter((value): value is number => value !== null);
  return { total: round(known.reduce((sum, value) => sum + value, 0)), count: known.length };
}

function addFares(rows: PlanRow[]): CurrencyFares[] {
  const countries = [...new Set(rows.map((row) => row.country))];

  return countries
    .map((country) => {
      const inCountry = rows.filter((row) => row.country === country);
      const fares = inCountry.flatMap((row) => (row.fare ? [row.fare] : []));
      const sum = (pick: (fare: { low: number; high: number }) => number) =>
        fares.reduce((total, fare) => total + pick(fare), 0);

      return {
        country,
        plans: inCountry.length,
        priced: fares.length,
        low: sum((fare) => fare.low),
        high: sum((fare) => fare.high),
        averageMid: fares.length > 0 ? Math.round(sum((fare) => (fare.low + fare.high) / 2) / fares.length) : null,
      };
    })
    .sort((a, b) => b.plans - a.plans || (a.country < b.country ? -1 : 1));
}

function countBy<T>(rows: T[], getKey: (row: T) => string | null): Array<{ key: string; rows: T[] }> {
  const groups = new Map<string, T[]>();

  for (const row of rows) {
    const key = getKey(row);
    if (key === null) continue;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }

  // Most first. Ties go by key, so the order doesn't depend on the rows'.
  return [...groups]
    .map(([key, grouped]) => ({ key, rows: grouped }))
    .sort((a, b) => b.rows.length - a.rows.length || (a.key < b.key ? -1 : 1));
}

/** About 11 metres, so small differences in a pin don't split one place in two. */
const placeKey = ({ lat, lng }: PlanPlace) => `${lat.toFixed(4)},${lng.toFixed(4)}`;

function getTimeOfDay(minuteOfDay: number): TimeOfDay {
  const hour = Math.floor(minuteOfDay / 60);
  if (hour < 5 || hour >= 21) return "night";
  if (hour < 12) return "morning";
  return hour < 17 ? "afternoon" : "evening";
}

/** The group that stands out: at least two plans, and more than any other. */
function getBusiest<T>(groups: Array<{ key: string; rows: T[] }>) {
  const [first, second] = groups;
  return first && first.rows.length >= 2 && first.rows.length > (second?.rows.length ?? 0) ? first : null;
}

function getPercent(current: number, previous: number): number {
  return Math.round(((current - previous) / previous) * 100);
}

type LocalRow = PlanRow & { month: string; day: number };

function compareMonths(rows: LocalRow[], month: string, today: string): MonthlySummary["comparison"] {
  const previousMonth = shiftMonth(month, -1);
  // Part of a month is compared with the same part of the last one, as far as
  // the shorter of the two goes.
  const throughDay =
    month === today.slice(0, 7)
      ? Math.min(Number(today.slice(8)), getDaysInMonth(previousMonth))
      : null;
  const total = (key: string) => {
    const included = rows.filter((row) => row.month === key && (throughDay === null || row.day <= throughDay));
    return { plans: included.length, distance: cover(included.map((row) => row.distanceKm)) };
  };
  const current = total(month);
  const previous = total(previousMonth);
  const enough = previous.plans >= MIN_PLANS_FOR_PERCENT;
  // A missing distance in either month would look like a change.
  const allDistances = [current, previous].every(({ plans, distance }) => distance.count === plans);

  return {
    previousMonth,
    throughDay,
    current,
    previous,
    plansPercent: enough ? getPercent(current.plans, previous.plans) : null,
    distancePercent:
      enough && allDistances && previous.distance.total > 0
        ? getPercent(current.distance.total, previous.distance.total)
        : null,
  };
}

/**
 * Summarises one month of saved plans. `rows` should cover getSummaryPeriod.
 * Each is filed under its own month where the trip starts; `timeZone` only
 * decides what today is, for comparing part of this month.
 */
export function buildMonthlySummary(
  rows: PlanRow[],
  month: string,
  now: Date,
  timeZone: string,
): MonthlySummary {
  const today = getLocalDateKey(now, timeZone);
  const local: LocalRow[] = rows.map((row) => {
    const day = getLocalDateKey(row.date, row.timeZone);
    return { ...row, month: day.slice(0, 7), day: Number(day.slice(8)) };
  });
  const current = local.filter((row) => row.month === month);

  const rides = countBy(current, ({ vehicle }) =>
    vehicle ? JSON.stringify([vehicle.provider, vehicle.vehicleType, vehicle.label]) : null,
  );
  const known = rides.reduce((sum, group) => sum + group.rows.length, 0);

  const pairs = countBy(current, ({ origin, destination }) =>
    origin && destination ? `${placeKey(origin)}>${placeKey(destination)}` : null,
  );
  const weekday = getBusiest(countBy(current, (row) => String(getLocalClock(row.date, row.timeZone).weekdayIndex)));
  const time = getBusiest(
    countBy(current, (row) => getTimeOfDay(getLocalClock(row.date, row.timeZone).minuteOfDay)),
  );

  return {
    month,
    plans: current.length,
    distance: cover(current.map((row) => row.distanceKm)),
    duration: cover(current.map((row) => row.durationMin)),
    fares: addFares(current),
    rides: rides.map(({ key, rows: grouped }) => {
      const [provider, vehicleType, label] = JSON.parse(key) as [string, string, string];
      return {
        provider,
        vehicleType,
        label,
        count: grouped.length,
        percent: Math.round((grouped.length / known) * 100),
      };
    }),
    unknownRides: current.length - known,
    topPairs: pairs
      .filter((pair) => pair.rows.length >= 2)
      .slice(0, MAX_TOP_PAIRS)
      .map((pair) => ({
        origin: pair.rows[0].origin?.label ?? "",
        destination: pair.rows[0].destination?.label ?? "",
        count: pair.rows.length,
      })),
    busiestWeekday: weekday ? { weekday: Number(weekday.key), count: weekday.rows.length } : null,
    busiestTime: time ? { time: time.key as TimeOfDay, count: time.rows.length } : null,
    months: getSummaryMonths(now, timeZone)
      .reverse()
      .map((key) => {
        const inMonth = local.filter((row) => row.month === key);
        return { month: key, plans: inMonth.length, fares: addFares(inMonth) };
      }),
    comparison: compareMonths(local, month, today),
  };
}
