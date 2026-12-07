import { formatFare, type CountryCode } from "@/lib/country-config";
import { getFareSourceLabel } from "@/lib/fare-source";
import { CLEAR_GAP } from "@/lib/ranking-core";
import { hasTolls, sortRoutes } from "@/lib/route-comparison";
import type { ComparedRide, RidePreference, TripComparison, TripDecision, TripRouteSummary } from "@/lib/assistant/types";

export const TRIP_DECISIONS: TripDecision[] = ["overview", "budget", "comfort", "fastest", "shortest", "priority"];

export type FareOption = {
  provider: string;
  vehicleType: string;
  displayName: string;
  maxPassengers: number;
  comfortScore: number;
  eligible: boolean;
  weatherBlocked?: boolean;
  restrictionReason?: string | null;
  fare: { low: number; mid: number; high: number };
  fareSource?: string;
  ranking?: { rank: number; closeCall?: boolean; adjustedDurationMin?: number } | null;
};

export type FaresBody = {
  success?: boolean;
  message?: string;
  country?: CountryCode;
  results?: FareOption[];
  weather?: { severityBand?: string; kind?: string } | null;
  trafficUnavailable?: boolean;
  trip?: { dwellDurationMin?: number; tollShare?: number };
  map?: { traffic?: { totals?: { durationInTrafficSec?: number } } | null };
};

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

function timeWithTraffic(fares: FaresBody | null) {
  const seconds = fares?.map?.traffic?.totals?.durationInTrafficSec;
  const dwell = fares?.trip?.dwellDurationMin ?? 0;
  return positive(seconds) && Number.isFinite(dwell) && dwell >= 0 ? Math.ceil(seconds / 60 + dwell) : null;
}

export function usableFare(option: FareOption) {
  const { low, mid, high } = option.fare;
  return option.eligible && !option.weatherBlocked && positive(low) && positive(mid) && positive(high) && low <= mid && mid <= high;
}

export function compareTripRoutes(
  routes: TripRouteSummary[],
  fares: (FaresBody | null)[],
  country: CountryCode,
  decision: TripDecision,
  profilePriority: string,
) {
  const trafficTimes = fares.map(timeWithTraffic);
  // Use one timing basis across the alternatives so an unchecked route
  // doesn't look faster simply because its delays are missing.
  const hasComparableTraffic = routes.every((_, index) => trafficTimes[index] != null);
  const options = routes.map((route, index) => ({
    ...route,
    routeNumber: index + 1,
    durationMin: hasComparableTraffic ? trafficTimes[index]! : route.durationMin,
    tolls: hasTolls({ tollShare: fares[index]?.trip?.tollShare }),
    fares: fares[index],
  }));
  const fastest = sortRoutes(options, "fastest")[0];
  const shortest = sortRoutes(options, "shortest")[0];

  const candidates = options.flatMap(({ routeNumber, fares }) => {
    if (!Array.isArray(fares?.results) || (fares.country && fares.country !== country)) return [];
    return fares.results.filter(usableFare).map((ride) => ({ routeNumber, ride }));
  });
  candidates.sort((a, b) => a.ride.fare.mid - b.ride.fare.mid);
  const toRide = ({ routeNumber, ride }: (typeof candidates)[number]): ComparedRide => ({
    routeNumber,
    name: ride.displayName,
    fareText: formatFare(ride.fare.low, ride.fare.high, country),
    fareMid: ride.fare.mid,
    sourceLabel: getFareSourceLabel(ride.fareSource),
    comfortScore: ride.comfortScore,
    estimatedMinutes: hasComparableTraffic && positive(ride.ranking?.adjustedDurationMin) ? ride.ranking.adjustedDurationMin : null,
  });
  const budget = candidates[0];
  const comfortOptions = candidates.filter(({ ride }) => positive(ride.comfortScore));
  const highestComfort = Math.max(...comfortOptions.map(({ ride }) => ride.comfortScore));
  const comfortable = comfortOptions.filter(({ ride }) => ride.comfortScore === highestComfort);
  const comparedRides = candidates.map(toRide);
  const vehicleTimes = comparedRides.map((ride) => ride.estimatedMinutes);
  const quickest = vehicleTimes.every((time) => time != null) && new Set(vehicleTimes).size > 1
    ? comparedRides.reduce((fast, ride) => ride.estimatedMinutes! < fast.estimatedMinutes! ? ride : fast)
    : null;

  const priority = decision === "priority"
    ? profilePriority === "cost" ? "budget" : profilePriority === "comfort" ? "comfort" : "fastest"
    : null;
  const comparison: TripComparison = {
    decision,
    priority,
    pricedRoutes: options.filter((route) => route.fares !== null).length,
    timeBasis: hasComparableTraffic ? "with_traffic" : "route_estimates",
    routes: options.map(({ routeNumber, durationMin, distanceKm, tolls, fares }) => {
      const lowest = comparedRides.find((ride) => ride.routeNumber === routeNumber);
      return {
        routeNumber, minutes: durationMin, km: distanceKm, includesTolls: tolls, faresChecked: fares !== null,
        lowestFare: lowest ?? null,
      };
    }),
    fastest: {
      routeNumbers: options.filter((route) => route.durationMin === fastest.durationMin).map((route) => route.routeNumber),
      minutes: fastest.durationMin,
    },
    shortest: {
      routeNumbers: options.filter((route) => route.distanceKm === shortest.distanceKm).map((route) => route.routeNumber),
      km: shortest.distanceKm,
    },
    budget: budget ? toRide(budget) : null,
    closeBudgetOptions: budget ? candidates.slice(1).filter(({ ride }) =>
      ride.fare.low <= budget.ride.fare.high || (ride.fare.mid - budget.ride.fare.mid) / budget.ride.fare.mid < CLEAR_GAP,
    ).slice(0, 3).map(toRide) : [],
    comfort: comfortable[0] ? toRide(comfortable[0]) : null,
    comfortTied: comfortable.length > 1,
    fastestRide: quickest && vehicleTimes.filter((time) => time === quickest.estimatedMinutes).length === 1 ? quickest : null,
  };
  const focus = priority ?? decision;
  const preferredRoutes: Partial<Record<TripDecision, number>> = {
    budget: comparison.budget?.routeNumber,
    comfort: comparison.comfort?.routeNumber,
    fastest: fastest.routeNumber,
    shortest: shortest.routeNumber,
  };
  const rideSort: RidePreference | undefined = focus === "budget" ? "cheapest" : focus === "comfort" ? "comfort" : undefined;

  return { comparison, preferredRouteNumber: preferredRoutes[focus], rideSort };
}
