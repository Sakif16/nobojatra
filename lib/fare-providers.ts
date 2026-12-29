import { reportFailure } from "@/lib/error-reporting";
// lib/fare-providers.ts
// The single fare calculator for every vehicle the app prices. /api/fares
// and /api/trip-input/select both call it, so the fare a plan is saved with
// is the one the fares page showed.
//
// Fallback policy (deliberate, applies to every external provider here):
// a provider failure NEVER fails the request and NEVER drops the option.
// When Pathao cannot be reached, is misconfigured, or answers with something
// unusable, that vehicle falls back to its seeded rate card and the estimate
// is returned with fareSource: "rate_card" plus a human-readable reason. The
// caller passes both fields through to the client, so a degraded estimate is
// visible rather than silently indistinguishable from a live one.
import "server-only";
import { isConfigured } from "@/lib/env";

import { ProviderBudgetError, spendProviderBudget } from "@/lib/provider-budget";
import { createLoadingCache } from "@/lib/ttl-cache";
import { wakeService } from "@/lib/wake-service";

const PATHAO_TIMEOUT_MS = 6_000;
/**
 * How long a quote is reused. Saving a plan prices it again, and this makes
 * that the price the fares page just showed, without asking Pathao twice.
 */
const PATHAO_QUOTE_TTL_MS = 5 * 60 * 1000;
const pathaoQuotes = createLoadingCache<number>({ ttlMs: PATHAO_QUOTE_TTL_MS, maxEntries: 500 });
/** Upper bound on simultaneous outbound provider requests per fare request. */
const PROVIDER_CONCURRENCY = 4;
/** ±10% spread applied around every mid-point fare. */
const FARE_BAND = 0.1;

type FareBand = {
  low: number;
  mid: number;
  high: number;
};

/**
 * "pathao_api" — a live upstream quote.
 * "rate_card"  — computed locally from the seeded VehicleRate document.
 */
export type FareSource = "pathao_api" | "rate_card";

/** The subset of a VehicleRate document fare maths needs. */
type FareRateCard = {
  provider: string;
  vehicleType: string;
  baseFare: number;
  perKmRate: number;
  perMinRate: number;
  minimumFare: number;
};

type FareTripMetrics = {
  distanceKm: number;
  durationMin: number;
  /** May still be loading: live quotes don't depend on it, so they start first. */
  adjustmentContext?: FareAdjustmentContext | null | Promise<FareAdjustmentContext | null>;
};

type WeatherFareContext = {
  severityScore?: number | null;
  severityBand?: "low" | "moderate" | "severe" | null;
};

type TrafficFareContext = {
  congestionLevel?: "low" | "moderate" | "high" | "severe" | null;
  isPeakHour?: boolean | null;
};

type FareAdjustmentContext = {
  weather?: WeatherFareContext | null;
  traffic?: TrafficFareContext | null;
};

export type FareAdjustment = {
  multiplier: number;
  weatherMultiplier: number;
  trafficMultiplier: number;
  peakHourMultiplier: number;
  notes: string[];
};

type FareEstimate = {
  fare: FareBand;
  fareSource: FareSource;
  /** Why the live provider was not used. `null` whenever fareSource is live. */
  fareSourceNote: string | null;
  /** Condition-based fare uplift applied after the provider/rate-card midpoint. */
  fareAdjustment: FareAdjustment | null;
};

type PathaoVehicle = "bike" | "car" | "cng";
type VehicleClass = "two_wheeler" | "cng" | "car";
type WeatherBand = NonNullable<WeatherFareContext["severityBand"]>;
type CongestionLevel = NonNullable<TrafficFareContext["congestionLevel"]>;

type PathaoEstimateResponse = {
  estimatedFare?: unknown;
  currency?: unknown;
};

class FareProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FareProviderError";
  }
}

function applyFareBand(mid: number): FareBand {
  return {
    low: Math.round(mid * (1 - FARE_BAND)),
    mid: Math.round(mid),
    high: Math.round(mid * (1 + FARE_BAND)),
  };
}

function roundMultiplier(value: number) {
  return Math.round(value * 100) / 100;
}

function getVehicleClass(rate: Pick<FareRateCard, "provider" | "vehicleType">): VehicleClass {
  if (rate.vehicleType === "bike" || rate.vehicleType === "moto") return "two_wheeler";
  if (rate.provider === "cng" || rate.vehicleType === "auto") return "cng";
  return "car";
}

const WEATHER_FARE_MULTIPLIERS: Record<VehicleClass, Record<WeatherBand, number>> = {
  two_wheeler: { low: 1, moderate: 1.12, severe: 1.25 },
  cng: { low: 1, moderate: 1.04, severe: 1.12 },
  car: { low: 1, moderate: 1.05, severe: 1.12 },
};

const EXTREME_WEATHER_MULTIPLIERS: Record<VehicleClass, number> = {
  two_wheeler: 1.3,
  cng: 1.18,
  car: 1.16,
};

const TRAFFIC_FARE_MULTIPLIERS: Record<VehicleClass, Record<CongestionLevel, number>> = {
  two_wheeler: { low: 1, moderate: 1.03, high: 1.06, severe: 1.1 },
  cng: { low: 1, moderate: 1.06, high: 1.12, severe: 1.2 },
  car: { low: 1, moderate: 1.08, high: 1.18, severe: 1.3 },
};

const PEAK_HOUR_FARE_MULTIPLIER = 1.03;
const MAX_CONDITION_FARE_MULTIPLIER = 1.6;

function isFinitePositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** The local formula: base + distance + time, floored at the minimum fare. */
function calculateRateCardMid(
  rate: FareRateCard,
  { distanceKm, durationMin }: FareTripMetrics,
) {
  const mid =
    rate.baseFare + distanceKm * rate.perKmRate + durationMin * rate.perMinRate;

  return Math.max(mid, rate.minimumFare);
}

function percentLabel(multiplier: number) {
  return `+${Math.round((multiplier - 1) * 100)}%`;
}

function getWeatherFareMultiplier(
  vehicleClass: VehicleClass,
  weather: WeatherFareContext | null | undefined,
) {
  const band = weather?.severityBand;
  if (!band || !(band in WEATHER_FARE_MULTIPLIERS[vehicleClass])) {
    return { multiplier: 1, note: null };
  }

  const normalMultiplier = WEATHER_FARE_MULTIPLIERS[vehicleClass][band];
  const multiplier =
    typeof weather.severityScore === "number" && weather.severityScore >= 9
      ? Math.max(normalMultiplier, EXTREME_WEATHER_MULTIPLIERS[vehicleClass])
      : normalMultiplier;

  return {
    multiplier,
    note: multiplier > 1 ? `${band} weather demand ${percentLabel(multiplier)}` : null,
  };
}

function getTrafficFareMultiplier(
  vehicleClass: VehicleClass,
  traffic: TrafficFareContext | null | undefined,
) {
  const level = traffic?.congestionLevel;
  if (!level || !(level in TRAFFIC_FARE_MULTIPLIERS[vehicleClass])) {
    return { multiplier: 1, note: null };
  }

  const multiplier = TRAFFIC_FARE_MULTIPLIERS[vehicleClass][level];

  return {
    multiplier,
    note: multiplier > 1 ? `${level} traffic demand ${percentLabel(multiplier)}` : null,
  };
}

export function getFareAdjustment(
  rate: FareRateCard,
  context: FareAdjustmentContext | null | undefined,
): FareAdjustment | null {
  const vehicleClass = getVehicleClass(rate);
  const weather = getWeatherFareMultiplier(vehicleClass, context?.weather);
  const traffic = getTrafficFareMultiplier(vehicleClass, context?.traffic);
  const peakHourMultiplier = context?.traffic?.isPeakHour ? PEAK_HOUR_FARE_MULTIPLIER : 1;
  const notes = [weather.note, traffic.note].filter((note): note is string => Boolean(note));

  if (peakHourMultiplier > 1) {
    notes.push(`peak-hour demand ${percentLabel(peakHourMultiplier)}`);
  }

  const uncappedMultiplier =
    weather.multiplier * traffic.multiplier * peakHourMultiplier;
  const multiplier = roundMultiplier(
    Math.min(Math.max(uncappedMultiplier, 1), MAX_CONDITION_FARE_MULTIPLIER),
  );

  if (multiplier < roundMultiplier(uncappedMultiplier)) {
    notes.push(`condition adjustment capped at ${percentLabel(MAX_CONDITION_FARE_MULTIPLIER)}`);
  }

  if (multiplier <= 1 && notes.length === 0) return null;

  return {
    multiplier,
    weatherMultiplier: roundMultiplier(weather.multiplier),
    trafficMultiplier: roundMultiplier(traffic.multiplier),
    peakHourMultiplier,
    notes,
  };
}

function applyFareAdjustment(mid: number, adjustment: FareAdjustment | null) {
  return applyFareBand(mid * (adjustment?.multiplier ?? 1));
}

/**
 * Pathao prices two of the vehicle classes this app sells. `cng` rows belong
 * to the standalone `cng` provider and are priced from the rate card, so only
 * bike maps to a two-wheeler quote; everything else Pathao operates is a car.
 */
function toPathaoVehicle(vehicleType: string): PathaoVehicle {
  return vehicleType === "bike" ? "bike" : "car";
}

function getPathaoBaseUrl() {
  const value = process.env.PATHAO_FARE_API;
  return isConfigured(value) ? value?.trim().replace(/\/$/, "") : undefined;
}

/** Starts the Pathao service if it is asleep, so it is ready when fares are asked for. */
export function wakePathao() {
  const baseUrl = getPathaoBaseUrl();
  if (baseUrl) wakeService(baseUrl);
}

/**
 * One live Pathao quote, or the one given for the same trip in the last few
 * minutes. Throws FareProviderError on every failure mode — missing config,
 * network error, timeout, non-2xx, malformed JSON, or a body without a usable
 * fare — so callers have a single thing to catch. Failures are not kept.
 */
export async function fetchPathaoFare(
  vehicle: PathaoVehicle,
  { distanceKm, durationMin }: FareTripMetrics,
): Promise<number> {
  const baseUrl = getPathaoBaseUrl();

  if (!baseUrl) {
    throw new FareProviderError("PATHAO_FARE_API is not set.");
  }

  if (!isFinitePositiveNumber(distanceKm) || !isFinitePositiveNumber(durationMin)) {
    throw new FareProviderError("Pathao request needs a positive distance and duration.");
  }

  const url = new URL(`${baseUrl}/estimate`);
  url.searchParams.set("vehicle", vehicle);
  url.searchParams.set("city", "dhaka");
  url.searchParams.set("distance_km", distanceKm.toFixed(3));
  url.searchParams.set("duration_min", durationMin.toFixed(3));

  // Everything the quote depends on is in the address.
  return pathaoQuotes.load(url.href, () => requestPathaoFare(url));
}

async function requestPathaoFare(url: URL): Promise<number> {
  // A spent budget is handled like any other provider failure: the caller
  // falls back to the rate card and says so.
  try {
    await spendProviderBudget("pathao");
  } catch (error) {
    if (!(error instanceof ProviderBudgetError)) throw error;

    throw new FareProviderError(error.message);
  }

  let response: Response;

  try {
    response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(PATHAO_TIMEOUT_MS),
      cache: "no-store",
    });
  } catch (error) {
    throw new FareProviderError(
      error instanceof Error
        ? `Pathao request failed: ${error.message}`
        : "Pathao request failed.",
    );
  }

  if (!response.ok) {
    throw new FareProviderError(`Pathao returned ${response.status}.`);
  }

  let payload: PathaoEstimateResponse;

  try {
    payload = (await response.json()) as PathaoEstimateResponse;
  } catch {
    throw new FareProviderError("Pathao response was not valid JSON.");
  }

  if (!isFinitePositiveNumber(payload.estimatedFare)) {
    throw new FareProviderError("Pathao response is missing estimatedFare.");
  }

  // Fares render as BDT throughout the app; a quote in anything else would be
  // wrong rather than merely unavailable, so treat it as a provider failure.
  if (typeof payload.currency === "string" && payload.currency.toUpperCase() !== "BDT") {
    throw new FareProviderError(`Pathao quoted an unsupported currency (${payload.currency}).`);
  }

  return payload.estimatedFare;
}

/** Runs `task` over `items` with at most `limit` in flight, preserving order. */
async function mapWithConcurrency<TItem, TResult>(
  items: TItem[],
  limit: number,
  task: (item: TItem, index: number) => Promise<TResult>,
): Promise<TResult[]> {
  const results = new Array<TResult>(items.length);
  let nextIndex = 0;

  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await task(items[index], index);
    }
  });

  await Promise.all(workers);

  return results;
}

type LiveQuote = { mid: number } | { error: unknown };

/** Pathao's own price for this rate. Null for services with no live price. */
async function getLiveQuote(rate: FareRateCard, trip: FareTripMetrics): Promise<LiveQuote | null> {
  if (rate.provider !== "pathao") return null;

  try {
    return { mid: await fetchPathaoFare(toPathaoVehicle(rate.vehicleType), trip) };
  } catch (error) {
    reportFailure("fare", "pathao", error);
    return { error };
  }
}

function estimateOneFare(
  rate: FareRateCard,
  trip: FareTripMetrics,
  adjustmentContext: FareAdjustmentContext | null | undefined,
  quote: LiveQuote | null,
): FareEstimate {
  const adjustment = getFareAdjustment(rate, adjustmentContext);

  if (quote && "mid" in quote) {
    return {
      fare: applyFareAdjustment(quote.mid, adjustment),
      fareSource: "pathao_api",
      fareSourceNote: null,
      fareAdjustment: adjustment,
    };
  }

  return {
    fare: applyFareAdjustment(calculateRateCardMid(rate, trip), adjustment),
    fareSource: "rate_card",
    fareSourceNote: quote
      ? "Pathao estimates were unavailable; showing a rate-card estimate."
      : null,
    fareAdjustment: adjustment,
  };
}

/**
 * Prices every rate for one trip. Results are index-aligned with `rates`, each
 * provider is isolated from the others, and the live lookups run concurrently
 * under a fixed bound instead of one-at-a-time.
 */
export async function estimateFaresForRates(
  rates: FareRateCard[],
  trip: FareTripMetrics,
): Promise<FareEstimate[]> {
  const [quotes, adjustmentContext] = await Promise.all([
    mapWithConcurrency(rates, PROVIDER_CONCURRENCY, (rate) => getLiveQuote(rate, trip)),
    trip.adjustmentContext,
  ]);

  return rates.map((rate, index) => estimateOneFare(rate, trip, adjustmentContext, quotes[index]));
}
