import { formatTripDateTime } from "@/lib/trip-time";
import type { NormalizedWeather } from "@/lib/weather";

export type PlaceWeather = Pick<
  NormalizedWeather,
  "conditionDescription" | "temperatureCelsius" | "precipitationMmPerHour" | "windKmh" | "visibilityMeters" | "observedAt"
> & { timeZone: string };

/**
 * How a weather reading is described on screen. Kept apart from ./weather,
 * which is server-only, so every card words it the same way.
 */
type WeatherReadingKind = "current" | "forecast";

type Reading = {
  kind?: WeatherReadingKind | null;
  forecastFor?: string | null;
};

/**
 * Says which of the two a reading is. A plan saved before the kind was
 * recorded was always a current reading.
 */
export function getWeatherReadingLabel(reading: Reading, timeZone: string) {
  if (reading.kind === "forecast" && reading.forecastFor) {
    return `Forecast for ${formatTripDateTime(reading.forecastFor, timeZone, { year: false })}`;
  }

  return "Current conditions";
}
