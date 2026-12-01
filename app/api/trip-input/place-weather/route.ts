import { auth } from "@/lib/auth";
import { isCountryCode } from "@/lib/country-config";
import { getServerFeatures, WEATHER_NOT_SET_UP_MESSAGE } from "@/lib/env";
import { reportFailure, withRequestLogging } from "@/lib/error-reporting";
import { createRateLimiter, getRateLimitHeaders } from "@/lib/rate-limit";
import { isInsideServiceArea, isValidLatitude, isValidLongitude } from "@/lib/trip-input";
import { resolveTripTimeZone } from "@/lib/trip-time-zone";
import { fetchWeatherForPoint } from "@/lib/weather";
import type { PlaceWeather } from "@/lib/weather-reading";

const checkRateLimit = createRateLimiter({ windowMs: 60_000, max: 12 });

async function handleGet(req: Request) {
  const session = await auth.api.getSession({ headers: req.headers });
  if (!session) {
    return Response.json({ success: false, message: "Authentication required." }, { status: 401 });
  }

  const { searchParams } = new URL(req.url);
  const lat = searchParams.get("lat");
  const lng = searchParams.get("lng");
  const country = searchParams.get("country");
  if (!lat?.trim() || !lng?.trim() || !isValidLatitude(lat) || !isValidLongitude(lng) || !isCountryCode(country)) {
    return Response.json({ success: false, message: "Invalid weather location." }, { status: 400 });
  }

  const point = { lat: Number(lat), lng: Number(lng) };
  if (!isInsideServiceArea(point, country)) {
    return Response.json({ success: false, message: "This place is outside the service area." }, { status: 400 });
  }

  if (!getServerFeatures(process.env).weather) {
    return Response.json({ success: false, message: WEATHER_NOT_SET_UP_MESSAGE }, { status: 503 });
  }

  const rateLimit = checkRateLimit(session.user.id);
  if (!rateLimit.allowed) {
    return Response.json({ success: false, message: "Too many weather lookups. Please try again shortly." }, {
      status: 429,
      headers: { ...getRateLimitHeaders(rateLimit), "Retry-After": String(rateLimit.retryAfter) },
    });
  }

  try {
    const { conditionDescription, temperatureCelsius, precipitationMmPerHour, windKmh, visibilityMeters, observedAt } =
      await fetchWeatherForPoint(point);
    const data: PlaceWeather = {
      conditionDescription,
      temperatureCelsius,
      precipitationMmPerHour,
      windKmh,
      visibilityMeters,
      observedAt,
      timeZone: resolveTripTimeZone(point, country),
    };
    return Response.json({ success: true, data }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    reportFailure("place-weather", "openweather", error);
    return Response.json({ success: false, message: "Weather data unavailable." }, { status: 502 });
  }
}

export const GET = withRequestLogging("place-weather", "openweather", handleGet);
