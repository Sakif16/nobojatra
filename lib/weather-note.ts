import { formatTripDateTime } from "@/lib/trip-time";

/**
 * The weather note added to a reminder, or null if nothing stands out.
 *
 * It only ever reports rain or snow, wind and visibility, so no note doesn't
 * mean good weather. The levels are the top two that lib/weather scores.
 */

export type WeatherNoteReading = {
  kind: "current" | "forecast";
  temperatureCelsius: number;
  precipitationMmPerHour: number;
  windKmh: number;
  visibilityMeters: number | null;
  /** When a current reading was taken. */
  observedAt: string;
};

/** Readings add snow to rain, so near freezing it could be either. */
const SNOW_POSSIBLE_CELSIUS = 3;

function getConditions(reading: WeatherNoteReading) {
  const { precipitationMmPerHour: rain, windKmh: wind, visibilityMeters: visibility } = reading;
  const falling = reading.temperatureCelsius <= SNOW_POSSIBLE_CELSIUS ? "rain or snow" : "rain";
  const conditions: string[] = [];

  if (rain > 7.5) conditions.push(`heavy ${falling}`);
  else if (rain > 2) conditions.push(falling);

  if (wind > 45) conditions.push("very strong wind");
  else if (wind > 30) conditions.push("strong wind");

  if (visibility !== null && visibility < 1000) conditions.push("very low visibility");
  else if (visibility !== null && visibility < 2000) conditions.push("low visibility");

  return conditions;
}

export function buildWeatherNote(reading: WeatherNoteReading, timeZone: string): string | null {
  const conditions = getConditions(reading);
  if (conditions.length === 0) return null;

  const list = new Intl.ListFormat("en-GB", { type: "conjunction" }).format(conditions);

  // Close to leaving, the reading is of the weather now. It isn't a forecast,
  // and "now" goes out of date, so it says when it was taken.
  return reading.kind === "forecast"
    ? `Forecast around your departure: ${list}. It can change.`
    : `Near your start at ${formatTripDateTime(reading.observedAt, timeZone, { weekday: false, year: false })}: ${list}.`;
}
