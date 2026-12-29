import "server-only";

import { reportFailure } from "@/lib/error-reporting";
import { COUNTRY_CONFIG } from "@/lib/country-config";
import { createTripConfirmedAlert } from "@/lib/alerts";
import { estimateFaresForRates } from "@/lib/fare-providers";
import {
  getFareAdjustmentContext,
  getFareTripTraffic,
  getFareTripWeather,
  getLocationLabel,
  loadFareTripContext,
} from "@/lib/fare-trip-context";
import { getActiveVehicleRates } from "@/lib/vehicle-rates";
import { getWeatherVehicleRestriction } from "@/lib/weather";
import { saveVehicleSelection } from "@/lib/trip-history";
import { Types } from "mongoose";
import { refuse, type ServiceResult } from "@/lib/service-result";
import { after } from "next/server";

type PlanSelection = {
  tripHistoryId?: unknown;
  routeId?: unknown;
  provider?: unknown;
  vehicleType?: unknown;
};

/** Saves a ride for one route of a trip this user owns, priced again as it is saved. */
export async function savePlan(userId: string, body: PlanSelection): Promise<ServiceResult> {
  const tripHistoryId = typeof body.tripHistoryId === "string" ? body.tripHistoryId.trim() : "";
  const routeId = typeof body.routeId === "string" ? body.routeId.trim() : "";
  const provider = typeof body.provider === "string" ? body.provider.trim() : "";
  const vehicleType = typeof body.vehicleType === "string" ? body.vehicleType.trim() : "";

  if (!Types.ObjectId.isValid(tripHistoryId) || !routeId || !provider || !vehicleType) {
    return refuse(400, "tripHistoryId, routeId, provider, and vehicleType are required.");
  }

  const loaded = await loadFareTripContext(userId, tripHistoryId, routeId);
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
  } = context;

  const rate = (await getActiveVehicleRates()).find((candidate) =>
    candidate.country === country && candidate.provider === provider && candidate.vehicleType === vehicleType);
  if (!rate) {
    return refuse(404, "That vehicle is not available.");
  }

  if (passengers > rate.maxPassengers) {
    return refuse(422, `This vehicle only seats ${rate.maxPassengers} passenger(s).`);
  }

  const [{ weather, weatherUnavailable }, { traffic: trafficResult, trafficUnavailable }] =
    await Promise.all([getFareTripWeather(context), getFareTripTraffic(context)]);

  if (weather) {
    const restriction = getWeatherVehicleRestriction({ provider, vehicleType }, weather);
    if (restriction.weatherBlocked) {
      return refuse(422, restriction.restrictionReason ?? "This vehicle is blocked by current weather.");
    }
  }

  const traffic = trafficResult
    ? {
        congestionIndexPercent: trafficResult.totals.congestionIndexPercent,
        congestionLevel: trafficResult.totals.congestionLevel,
        isPeakHour: trafficResult.isPeakHour,
        durationInTrafficMin:
          Math.round(trafficResult.totals.durationInTrafficSec / 60) + dwellDurationMin,
        baselineDurationMin:
          Math.round(trafficResult.totals.baselineDurationSec / 60) + dwellDurationMin,
      }
    : null;

  const [fareEstimate] = await estimateFaresForRates([rate], {
    distanceKm,
    durationMin,
    adjustmentContext: getFareAdjustmentContext(context, weather, trafficResult),
  });
  const estimatedDurationMin = traffic
    ? traffic.durationInTrafficMin
    : travelDurationMin + dwellDurationMin;

  const saved = await saveVehicleSelection({
    userId: userId,
    tripHistoryId,
    route: selectedRoute,
    vehicle: {
      vehicleRateId: rate._id ? String(rate._id) : null,
      provider: rate.provider,
      vehicleType: rate.vehicleType,
      displayName: rate.displayName,
      maxPassengers: rate.maxPassengers,
      estimatedFareLow: fareEstimate.fare.low,
      estimatedFareHigh: fareEstimate.fare.high,
      estimatedDurationMin,
      currency: COUNTRY_CONFIG[country].currency,
      fareSource: fareEstimate.fareSource,
      fareSourceNote: fareEstimate.fareSourceNote,
    },
    snapshot: {
      weather: weather
        ? {
            source: weather.source,
            kind: weather.kind,
            forecastFor: weather.forecastFor,
            temperatureCelsius: weather.temperatureCelsius,
            precipitationMmPerHour: weather.precipitationMmPerHour,
            windKmh: weather.windKmh,
            visibilityMeters: weather.visibilityMeters,
            severityScore: weather.severityScore,
            severityBand: weather.severityBand,
          }
        : null,
      weatherUnavailable,
      traffic,
      trafficUnavailable,
    },
  });

  if (!saved) {
    return refuse(404, "Could not save this plan.");
  }

  // The plan is saved, so the answer doesn't wait for its notification. The
  // bell looks for it a moment later (NotificationBell).
  after(async () => {
    try {
      await createTripConfirmedAlert({
        userId: userId,
        tripHistoryId: saved.id,
        originLabel: getLocationLabel(trip.origin, "your origin"),
        destinationLabel: getLocationLabel(trip.destination, "your destination"),
        vehicleLabel: rate.displayName,
        fareLow: fareEstimate.fare.low,
        fareHigh: fareEstimate.fare.high,
        currency: COUNTRY_CONFIG[country].currency,
      });
    } catch (error) {
      reportFailure("save_plan_notification", "mongodb", error);
    }
  });

  return { status: 200, body: { success: true, tripHistoryId: saved.id } };
}
