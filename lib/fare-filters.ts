import { FARE_SORT_OPTIONS, type FareSort } from "@/lib/fare-sorting";
import type { TravelPriority } from "@/lib/ranking-core";

/**
 * Filtering the fares page, and keeping its choices in the address.
 *
 * Everything here works on fares the page already has, so changing a filter
 * never asks the server for anything. The address holds only these choices:
 * never a place.
 */

export type FareFilters = {
  /** Show only these providers. Empty means all of them. */
  providers: string[];
  /** Compared with the top of each estimate, so the whole range fits. */
  maxFare: number | null;
  /** Only rides with a comfort rating of at least HIGH_COMFORT. */
  highComfort: boolean;
  /** Leave out rides with a weather caution. */
  hideCautions: boolean;
};

export type FareView = {
  sort: FareSort;
  /** Chosen for this trip only. Null uses the Profile setting. */
  priority: TravelPriority | null;
  filters: FareFilters;
};

export type FilterableRide = {
  provider: string;
  comfortScore: number;
  weatherRestricted?: boolean;
  fare: { high: number };
};

/** The filters worth offering for these rides, and what each can be set to. */
export type FilterChoices = {
  providers: string[];
  fareLimits: number[];
  highComfort: boolean;
  hideCautions: boolean;
};

export const HIGH_COMFORT = 4;
export const DEFAULT_SORT: FareSort = "fare";

export const NO_FILTERS: FareFilters = {
  providers: [],
  maxFare: null,
  highComfort: false,
  hideCautions: false,
};

const MAX_PROVIDERS = 10;
const MAX_FARE_LIMIT = 1_000_000;
const PRIORITIES: TravelPriority[] = ["time", "cost", "comfort"];

const PARAMS = ["sort", "priority", "provider", "maxFare", "comfort", "caution"] as const;

// ── The address ──

/** Reads the choices from the address. Anything unknown is ignored. */
export function readFareView(params: Pick<URLSearchParams, "get">): FareView {
  const sort = params.get("sort");
  const priority = params.get("priority");
  const maxFare = params.get("maxFare") ?? "";
  const providers = (params.get("provider") ?? "").split(",").filter((name) => /^[a-z]{1,20}$/.test(name));

  return {
    sort: FARE_SORT_OPTIONS.find(({ value }) => value === sort)?.value ?? DEFAULT_SORT,
    priority: PRIORITIES.find((value) => value === priority) ?? null,
    filters: {
      providers: [...new Set(providers)].slice(0, MAX_PROVIDERS).sort(),
      maxFare: /^[1-9]\d{0,6}$/.test(maxFare) && Number(maxFare) <= MAX_FARE_LIMIT ? Number(maxFare) : null,
      highComfort: params.get("comfort") === String(HIGH_COMFORT),
      hideCautions: params.get("caution") === "hide",
    },
  };
}

/**
 * The address's query with these choices in it. Defaults are left out, and
 * everything that isn't a choice, such as the trip, is kept as it is.
 */
export function writeFareView(search: string, { sort, priority, filters }: FareView): string {
  const params = new URLSearchParams(search);
  for (const name of PARAMS) params.delete(name);

  if (sort !== DEFAULT_SORT) params.set("sort", sort);
  if (priority) params.set("priority", priority);
  if (filters.providers.length > 0) params.set("provider", [...filters.providers].sort().join(","));
  if (filters.maxFare !== null) params.set("maxFare", String(filters.maxFare));
  if (filters.highComfort) params.set("comfort", String(HIGH_COMFORT));
  if (filters.hideCautions) params.set("caution", "hide");

  return params.toString();
}

// ── What each filter keeps ──

const withinFare = (limit: number) => (ride: FilterableRide) => ride.fare.high <= limit;
const isComfortable = (ride: FilterableRide) => ride.comfortScore >= HIGH_COMFORT;
const hasNoCaution = (ride: FilterableRide) => !ride.weatherRestricted;

/** Round limits that each keep a different, smaller set of these rides. */
function getFareLimits(rides: FilterableRide[]): number[] {
  const tops = [...new Set(rides.map((ride) => ride.fare.high))]
    .filter((top) => Number.isFinite(top) && top > 0)
    .sort((a, b) => a - b);
  const highest = tops.at(-1);
  if (tops.length < 2 || highest === undefined) return [];

  // Steps of 10 for fares in the hundreds, 100 in the thousands, and so on.
  const step = Math.max(1, 10 ** (Math.floor(Math.log10(highest)) - 1));
  const limits: number[] = [];
  let kept = 0;

  for (const top of tops) {
    const limit = Math.ceil(top / step) * step;
    const count = rides.filter(withinFare(limit)).length;

    if (count > kept && count < rides.length) {
      limits.push(limit);
      kept = count;
    }
  }

  return limits;
}

/**
 * Which filters could change the list. One that would keep every ride, or
 * none of them, is not worth offering.
 */
export function getFilterChoices(rides: FilterableRide[], hasWeatherReading: boolean): FilterChoices {
  const splits = (keeps: (ride: FilterableRide) => boolean) => rides.some(keeps) && !rides.every(keeps);
  const providers = [...new Set(rides.map((ride) => ride.provider))].sort();

  return {
    providers: providers.length > 1 ? providers : [],
    fareLimits: getFareLimits(rides),
    highComfort: splits(isComfortable),
    hideCautions: hasWeatherReading && splits(hasNoCaution),
  };
}

/**
 * The chosen filters that have any effect on these rides. An address can hold
 * one that doesn't, such as a provider from another country, or weather
 * cautions when the weather is unknown. It must not count as a filter that is
 * on, because there would be nothing to see or switch off.
 */
export function getActiveFilters(
  rides: FilterableRide[],
  filters: FareFilters,
  hasWeatherReading: boolean,
): FareFilters {
  const known = new Set(rides.map((ride) => ride.provider));
  const providers = filters.providers.filter((provider) => known.has(provider));
  const { maxFare } = filters;

  return {
    // Choosing every provider is the same as choosing none.
    providers: providers.length < known.size ? providers : [],
    maxFare: maxFare !== null && !rides.every(withinFare(maxFare)) ? maxFare : null,
    highComfort: filters.highComfort && !rides.every(isComfortable),
    hideCautions: filters.hideCautions && hasWeatherReading && !rides.every(hasNoCaution),
  };
}

/** Counts each kind of filter once, however many providers are chosen. */
export function countFilters(filters: FareFilters): number {
  return [filters.providers.length > 0, filters.maxFare !== null, filters.highComfort, filters.hideCautions]
    .filter(Boolean).length;
}

/** The rides that pass every filter. Pass the result of getActiveFilters. */
export function filterRides<T extends FilterableRide>(rides: T[], active: FareFilters): T[] {
  return rides.filter(
    (ride) =>
      (active.providers.length === 0 || active.providers.includes(ride.provider)) &&
      (active.maxFare === null || withinFare(active.maxFare)(ride)) &&
      (!active.highComfort || isComfortable(ride)) &&
      (!active.hideCautions || hasNoCaution(ride)),
  );
}
