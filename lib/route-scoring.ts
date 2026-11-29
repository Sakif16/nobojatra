import "server-only";
import type { FareAdjustment, FareSource } from "@/lib/fare-providers";
import {
  getRiskPenalty,
  rankRides,
  type BestForTag,
  type RankingSummary,
  type RideRank,
  type RiskBasis,
  type TravelPriority,
} from "@/lib/ranking-core";
import { describeProsAndCons } from "@/lib/ranking-text";
import type { CongestionLevel } from "@/lib/traffic-service";

/**
 * Works out each ride's time and risk for a trip, then ranks the rides with
 * the shared rules in lib/ranking-core.
 */
export { getPriorityWeights } from "@/lib/ranking-core";
export type { RiskBasis, TravelPriority } from "@/lib/ranking-core";

// The three risk tiers shown as the card's colour-coded risk badge
export type RiskBand = "low" | "moderate" | "high";
// Shape of one fare option coming IN from the existing fares computation —
// matches the objects already built in app/api/fares/route.ts
export interface ScorableOption {
  provider: string;
  vehicleType: string;
  displayName: string;
  maxPassengers: number;
  comfortScore: number;
  eligible: boolean;
  weatherRestricted: boolean;
  weatherBlocked: boolean;
  restrictionReason: string | null;
  fare: { low: number; mid: number; high: number };
  fareSource: FareSource;
  fareSourceNote: string | null;
  fareAdjustment: FareAdjustment | null;
}
export interface RankedOption extends ScorableOption, RideRank {
  // An estimate, not a reading: the car-route time (with traffic when there is
  // a reading) scaled by a fixed factor for the vehicle class. Nothing measures
  // how long a bike or a CNG actually takes, so the UI labels it as estimated.
  adjustedDurationMin: number;
  riskBand: RiskBand;                        // risk from whichever of weather/traffic was readable
  // Which of them that was. A band built from weather alone says nothing about
  // the roads, and one built from neither is not an assessment at all, so the
  // UI must label it by this, never as a bare "low risk".
  riskBasis: RiskBasis;
  riskPenalty: number;                       // what that risk takes off the score
  // The measure this option clearly leads the others on, or null when it
  // leads none — including when it is the only option, which leads nothing.
  bestFor: BestForTag | null;
  pros: string[];                            // up to 3 short chips
  cons: string[];                            // up to 2 short chips
}

export type RouteRanking = {
  /** Every option that can be ranked, best first. */
  ranked: RankedOption[];
  /** Whether they could be compared, and how. */
  summary: RankingSummary;
};

// Duration multiplier table — how much of the real, car-based TomTom traffic
// duration each vehicle class actually experiences. Two-wheelers filter
// through congestion better than cars, so they get a smaller multiplier at
// the same congestion level; CNG sits in between. This is what lets the
// engine prefer bikes over cars specifically because of traffic, and is the
// only place vehicle type touches the real traffic number.
const DURATION_MULTIPLIERS: Record<"two_wheeler" | "cng" | "car", Record<CongestionLevel, number>> = {
  two_wheeler: { low: 1.0, moderate: 0.95, high: 0.88, severe: 0.8 },
  cng:         { low: 1.0, moderate: 1.0,  high: 1.05, severe: 1.12 },
  car:         { low: 1.0, moderate: 1.05, high: 1.15, severe: 1.3 },
};
// Note: two-wheeler multipliers go BELOW 1.0 at high/severe congestion —
// the TomTom duration is a car-route estimate, so a bike genuinely completes
// the same congested route faster than the reported car time.

function getVehicleClass(vehicleType: string): "two_wheeler" | "cng" | "car" {
  if (vehicleType === "bike" || vehicleType === "moto") return "two_wheeler";
  if (vehicleType === "auto") return "cng";
  return "car"; // go, premier, car, xl all behave like a car in traffic
}

// Input bundle for the ranking function
interface RankInput {
  options: ScorableOption[];        // all vehicles already computed by the fares route
  baseDurationMin: number;          // travel + dwell fallback, in minutes
  baseTravelDurationMin?: number;   // real traffic-inclusive driving/riding time only
  dwellDurationMin?: number;        // fixed wait time across vehicles
  congestionLevel: CongestionLevel | null; // live TomTom reading; null when there is none
  weatherBand: "low" | "moderate" | "severe" | null; // null when weather is unavailable
  priority?: TravelPriority | null; // user's profile priority, defaults to time
}

/** The options in order. See rankRouteOptionsWithSummary for how they were compared. */
export function rankRouteOptions(input: RankInput): RankedOption[] {
  return rankRouteOptionsWithSummary(input).ranked;
}

/**
 * Ranks every eligible option the weather doesn't rule out, best first, and
 * says how they were compared. Options without a usable fare are left out.
 *
 * Every usable option is ranked. The old ranked-options page kept only the
 * top three; as the fares page's "Best overall" sort, every row needs a
 * place in the order.
 */
export function rankRouteOptionsWithSummary({
  options,
  baseDurationMin,
  baseTravelDurationMin,
  dwellDurationMin = 0,
  congestionLevel,
  weatherBand,
  priority,
}: RankInput): RouteRanking {
  // Anything already ruled out, for its seats or by the weather, is never
  // compared, so it can't make another option look better or worse.
  const candidates = options.filter((option) => option.eligible && !option.weatherBlocked);

  const riskBasis: RiskBasis =
    weatherBand && congestionLevel
      ? "weather_and_traffic"
      : weatherBand
        ? "weather"
        : congestionLevel
          ? "traffic"
          : "none";

  const prepared = candidates.map((option) => {
    const vehicleClass = getVehicleClass(option.vehicleType);
    // With no traffic reading there is nothing to scale by: every vehicle
    // keeps the car-route time rather than the "low congestion" row.
    const multiplier = congestionLevel
      ? DURATION_MULTIPLIERS[vehicleClass][congestionLevel]
      : 1;
    const travelDurationMin =
      typeof baseTravelDurationMin === "number" && Number.isFinite(baseTravelDurationMin)
        ? baseTravelDurationMin
        : Math.max(1, baseDurationMin - dwellDurationMin);

    // Risk points build up from two independent sources — weather and real
    // traffic congestion — weighted differently per vehicle class
    // (two-wheelers are more exposed to weather but less exposed to
    // congestion-related delay risk, and vice versa for cars). With neither
    // reading there are none.
    const isTwoWheeler = vehicleClass === "two_wheeler";
    let riskPoints = 0;

    if (weatherBand === "severe") riskPoints += isTwoWheeler ? 3 : 1;
    else if (weatherBand === "moderate") riskPoints += isTwoWheeler ? 1.5 : 0.5;

    if (congestionLevel === "severe") riskPoints += isTwoWheeler ? 0.5 : 1.5;
    else if (congestionLevel === "high") riskPoints += isTwoWheeler ? 0.3 : 1;
    else if (congestionLevel === "moderate") riskPoints += 0.3;

    // Converts the raw risk point total into the 3-tier badge shown in the UI
    const riskBand: RiskBand = riskPoints >= 2.5 ? "high" : riskPoints >= 1 ? "moderate" : "low";

    return {
      ...option,
      adjustedDurationMin: Math.round(travelDurationMin * multiplier + dwellDurationMin),
      riskBand,
      riskBasis,
      riskPenalty: getRiskPenalty(riskPoints),
    };
  });

  const { rides, summary } = rankRides(prepared, {
    priority,
    hasTrafficReading: congestionLevel !== null,
  });

  return {
    ranked: rides.map((ride) => ({
      ...ride,
      ...describeProsAndCons(ride, { hasWeatherReading: weatherBand !== null }),
    })),
    summary,
  };
}
