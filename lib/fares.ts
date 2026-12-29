import "server-only";

import { estimateFaresForRates } from "@/lib/fare-providers";
import {
  getFareAdjustmentContext,
  getFareTripTraffic,
  getFareTripWeather,
  getLocationLabel,
  getFareTripContext,
  loadStoredTrip,
  normalizeRouteLegs,
  toMapPoint,
  type MapPoint,
} from "@/lib/fare-trip-context";
import { getActiveVehicleRates } from "@/lib/vehicle-rates";
import { getWeatherVehicleRestriction } from "@/lib/weather";
import {
  rankRouteOptionsWithSummary,
  type ScorableOption,
  type TravelPriority,
} from "@/lib/route-scoring";
import connectMongoDB from "@/lib/mongodb";
import UserProfile from "@/models/UserProfile";
import { Types } from "mongoose";
import { refuse, type ServiceResult } from "@/lib/service-result";

type FareRequest = {
  tripHistoryId?: unknown;
  routeId?: unknown;
  /** False when the caller already has the route's line. */
  withLine?: unknown;
};

const TRAVEL_PRIORITIES = new Set<TravelPriority>(["time", "cost", "comfort"]);

function toTravelPriority(value: unknown): TravelPriority {
  return typeof value === "string" && TRAVEL_PRIORITIES.has(value as TravelPriority)
    ? (value as TravelPriority)
    : "time";
}

/**
 * What pricing reads that is the same for every route of a trip. Pass one set
 * to several `getFares` calls and the trip and the profile are read once.
 */
export function createFareReads(userId: string) {
  const reading = new Map<string, Promise<unknown>>();
  function once<T>(key: string, read: () => Promise<T>) {
    let answer = reading.get(key) as Promise<T> | undefined;
    if (!answer) {
      answer = read();
      reading.set(key, answer);
      // A failed read is tried again by whoever asks next.
      answer.catch(() => reading.delete(key));
    }
    return answer;
  }

  return {
    trip: (id: string) => once(`trip:${id}`, () => loadStoredTrip(userId, id)),
    profile: () => once("profile", async () => {
      await connectMongoDB();
      return (await UserProfile.findOne({ userId })
        .select("defaultTravelPriority")
        .lean()) as { defaultTravelPriority?: unknown } | null;
    }),
  };
}

/** Prices every ride for one route of a trip this user owns. */
export async function getFares(
  userId: string,
  body: FareRequest,
  reads = createFareReads(userId),
): Promise<ServiceResult> {
  const tripHistoryId =
    typeof body.tripHistoryId === "string" ? body.tripHistoryId.trim() : "";
  const routeId = typeof body.routeId === "string" ? body.routeId.trim() : "";

  if (!Types.ObjectId.isValid(tripHistoryId) || !routeId) {
    return refuse(400, "A valid tripHistoryId and routeId are required.");
  }

  const [stored, profile] = await Promise.all([reads.trip(tripHistoryId), reads.profile()]);
  const loaded = getFareTripContext(stored, routeId);
  if (!loaded.ok) {
    return refuse(loaded.status, loaded.message);
  }

  const context = loaded.context;
  const {
    trip,
    selectedRoute,
    country,
    distanceKm,
    durationMin,
    passengers,
    dwellDurationMin,
    travelDurationMin,
    routeCoords,
    routeMidpoint,
  } = context;
  // Nothing here needs the weather and traffic until the prices are adjusted,
  // so the rates and the live quotes are fetched while those load.
  const conditionsLoading = Promise.all([getFareTripWeather(context), getFareTripTraffic(context)]);
  const pricing = async () => {
    const rates = (await getActiveVehicleRates()).filter((rate) => rate.country === country);
    // One shared calculator prices every rate. Live provider lookups run
    // concurrently under a bound and each one is isolated, so a Pathao outage
    // degrades those two cards to a rate-card estimate instead of taking down
    // the Uber and CNG results with it.
    const fareEstimates = await estimateFaresForRates(rates, {
      distanceKm,
      durationMin,
      adjustmentContext: conditionsLoading.then(([{ weather }, { traffic }]) =>
        getFareAdjustmentContext(context, weather, traffic),
      ),
    });
    return { rates, fareEstimates };
  };
  const [
    [{ weather, weatherUnavailable }, { traffic, trafficUnavailable }],
    { rates, fareEstimates },
  ] = await Promise.all([conditionsLoading, pricing()]);
  const results = [];

  for (const [index, rate] of rates.entries()) {
    const eligible = passengers <= rate.maxPassengers;
    const fareEstimate = fareEstimates[index];

    const weatherRestriction = weather
      ? getWeatherVehicleRestriction(
          {
            provider: rate.provider,
            vehicleType: rate.vehicleType,
          },
          weather,
        )
      : {
          weatherRestricted: false,
          weatherBlocked: false,
          restrictionReason: null,
        };

    results.push({
      provider: rate.provider,
      vehicleType: rate.vehicleType,
      displayName: rate.displayName,
      maxPassengers: rate.maxPassengers,
      comfortScore: rate.comfortScore,
      eligible,
      weatherRestricted: weatherRestriction.weatherRestricted,
      weatherBlocked: weatherRestriction.weatherBlocked,
      restrictionReason: weatherRestriction.restrictionReason,
      fare: fareEstimate.fare,
      // Provenance travels with the estimate so the client can tell a live
      // quote apart from a fallback one.
      fareSource: fareEstimate.fareSource,
      fareSourceNote: fareEstimate.fareSourceNote,
      fareAdjustment: fareEstimate.fareAdjustment,
    });
  }

  results.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    return a.fare.low - b.fare.low;
  });

  // The "Best overall" order. It used to be a page of its own
  // (/ranked-options) that priced the same options again; now it is worked
  // out here from the same estimates and sent with them. The profile's
  // travel priority sets the weights, and the scoring uses the live traffic
  // time where there is one. Options that cannot be used are not ranked.
  const scoringPriority = toTravelPriority(profile?.defaultTravelPriority);
  const { ranked, summary: rankingSummary } = rankRouteOptionsWithSummary({
    options: results satisfies ScorableOption[],
    baseDurationMin: traffic
      ? traffic.totals.durationInTrafficSec / 60 + dwellDurationMin
      : durationMin,
    baseTravelDurationMin: traffic
      ? traffic.totals.durationInTrafficSec / 60
      : travelDurationMin,
    dwellDurationMin,
    congestionLevel: traffic?.totals.congestionLevel ?? null,
    weatherBand: weather?.severityBand ?? null,
    priority: scoringPriority,
  });
  // When nothing tells the options apart there is no order to give them, so
  // nothing can be called the best.
  const rankingByKey = new Map(
    (rankingSummary.comparable ? ranked : []).map((option, index) => [
      `${option.provider}-${option.vehicleType}`,
      {
        rank: index + 1,
        score: option.score,
        adjustedDurationMin: option.adjustedDurationMin,
        riskBand: option.riskBand,
        riskBasis: option.riskBasis,
        riskPenalty: option.riskPenalty,
        closeCall: option.closeCall,
        leads: option.leads,
        dearest: option.dearest,
        bestFor: option.bestFor,
        pros: option.pros,
        cons: option.cons,
      },
    ]),
  );
  const rankedResults = results.map((result) => ({
    ...result,
    ranking: rankingByKey.get(`${result.provider}-${result.vehicleType}`) ?? null,
  }));

  return { status: 200, body: {
    success: true,
    // The country this trip was planned in — drives which currency the fare
    // panel renders and which service area it names.
    country,
    trip: {
      tripHistoryId,
      routeId,
      originLabel: getLocationLabel(trip.origin),
      destinationLabel: getLocationLabel(trip.destination),
      distanceKm,
      travelDurationMin,
      dwellDurationMin,
      durationMin,
      passengers,
      routeMidpoint,
      // Left out when it isn't known, which is not the same as no tolls.
      ...(typeof selectedRoute.tollShare === "number" ? { tollShare: selectedRoute.tollShare } : {}),
    },
    // Waypoints and geometry so the fares page can redraw the selected route
    // without re-running the routing request.
    map: {
      origin: toMapPoint(trip.origin),
      destination: toMapPoint(trip.destination),
      traffic,
      stops: (Array.isArray(trip.stops) ? trip.stops : [])
        .map(toMapPoint)
        .filter((stop): stop is MapPoint => stop !== null),
      route: {
        id: routeId,
        // Left out for someone who has the line already.
        ...(body.withLine === false ? {} : { coords: routeCoords }),
        legs: normalizeRouteLegs(selectedRoute.legs),
        distanceKm,
        travelDurationMin,
        dwellDurationMin,
        durationMin,
      },
    },
    weather,
    weatherUnavailable,
    timeZone: context.timeZone,
    congestion: traffic
      ? {
          congestionIndexPercent: traffic.totals.congestionIndexPercent,
          congestionLevel: traffic.totals.congestionLevel,
          isPeakHour: traffic.isPeakHour,
          durationInTrafficMin: Math.round(traffic.totals.durationInTrafficSec / 60),
          baselineDurationMin: Math.round(traffic.totals.baselineDurationSec / 60),
        }
      : null,
    trafficUnavailable,
    results: rankedResults,
    scoringPriority,
    rankingSummary,
  } };
}
