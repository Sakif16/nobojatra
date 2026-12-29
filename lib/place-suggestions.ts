import "server-only";

import { getCountryConfig, type CountryCode } from "@/lib/country-config";
import { budgetReachedMessage, ProviderBudgetError, spendProviderBudget } from "@/lib/provider-budget";
import { createRateLimiter } from "@/lib/rate-limit";
import { isInsideServiceArea, MAX_AUTOCOMPLETE_RESULTS } from "@/lib/trip-input";

/**
 * Suggestions while someone types a place, from HeiGIT's Pelias geocoder. It
 * is made for autocomplete, which the public Nominatim server forbids, and it
 * takes the same key as route search (with its own allowance).
 *
 * Each search asks twice: once for areas only and once for everything. Asked
 * for everything, "Dhanmondi" brings back a lake and several schools but not
 * Dhanmondi itself.
 */
const PELIAS_AUTOCOMPLETE_URL = "https://api.heigit.org/pelias/v1/autocomplete";
const TIMEOUT_MS = 5_000;
const CALLS_PER_SEARCH = 2;
const MAX_AREAS = 3;

// The plan allows 100 calls a minute for the whole server. Two calls a search
// keeps this under it.
const checkServerRateLimit = createRateLimiter({ windowMs: 60_000, max: 45 });

export type PlaceSuggestion = { id: string; label: string; lat: number; lng: number };

type PeliasFeature = {
  geometry?: { coordinates?: unknown };
  properties?: {
    gid?: unknown;
    name?: unknown;
    label?: unknown;
    region?: unknown;
    region_a?: unknown;
  };
};

export class PlaceSuggestionError extends Error {
  statusCode: number;
  userMessage: string;
  retryAfter: number | null;

  constructor(message: string, statusCode: number, userMessage: string, retryAfter: number | null = null) {
    super(message);
    this.name = "PlaceSuggestionError";
    this.statusCode = statusCode;
    this.userMessage = userMessage;
    this.retryAfter = retryAfter;
  }
}

/** Case, Latin accents ("Agrābād") and punctuation don't matter; Bangla vowel signs do. */
function nameKey(value: string) {
  return value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/['’`.\-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function toSuggestion(feature: PeliasFeature, country: CountryCode) {
  const { gid, name, label, region, region_a: regionCode } = feature.properties ?? {};
  const coordinates = feature.geometry?.coordinates;
  const [lng, lat] = Array.isArray(coordinates) ? coordinates : [];

  if (typeof label !== "string" || !label.trim() || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (!isInsideServiceArea({ lat, lng }, country)) return null;

  return {
    id: typeof gid === "string" ? gid : `${lat},${lng}`,
    // State codes are everyday usage in the US. Nobody in Bangladesh writes
    // "SY" for Sylhet.
    label:
      country === "BD" && typeof region === "string" && typeof regionCode === "string"
        ? label.replace(`, ${regionCode},`, () => `, ${region},`)
        : label,
    lat,
    lng,
    name: typeof name === "string" ? name : label,
  };
}

/** Areas whose name starts with what was typed come first, then everything else. */
function mergeSuggestions(
  query: string,
  areas: PeliasFeature[],
  places: PeliasFeature[],
  country: CountryCode,
): PlaceSuggestion[] {
  const typed = nameKey(query);
  const read = (features: PeliasFeature[]) => features.flatMap((feature) => toSuggestion(feature, country) ?? []);
  const found = read(areas);
  const matches = (place: { name: string }) => nameKey(place.name).startsWith(typed);
  const seen = new Set<string>();

  return [...found.filter(matches), ...read(places), ...found.filter((area) => !matches(area))]
    .filter(({ label }) => !seen.has(label) && seen.add(label))
    .slice(0, MAX_AUTOCOMPLETE_RESULTS)
    .map(({ id, label, lat, lng }) => ({ id, label, lat, lng }));
}

async function requestFeatures(apiKey: string, params: Record<string, string>, signal: AbortSignal): Promise<PeliasFeature[]> {
  const url = new URL(PELIAS_AUTOCOMPLETE_URL);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);

  let response: Response;

  try {
    response = await fetch(url, {
      headers: { Accept: "application/json", Authorization: apiKey },
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
  } catch (error) {
    throw new PlaceSuggestionError(
      error instanceof Error ? error.message : "Place suggestions request failed.",
      502,
      "The place search service did not respond. Please try again.",
    );
  }

  if (!response.ok) {
    throw new PlaceSuggestionError(
      `Place suggestions returned ${response.status}.`,
      response.status === 429 ? 429 : 502,
      response.status === 429
        ? "Place search is busy right now. Please wait a moment and try again."
        : "Place search is temporarily unavailable.",
    );
  }

  try {
    const body = (await response.json()) as { features?: unknown } | null;
    if (Array.isArray(body?.features)) return body.features as PeliasFeature[];
  } catch {
    // Reported below, like any other answer without a list of places.
  }

  throw new PlaceSuggestionError(
    "Place suggestions response was not a list of places.",
    502,
    "Place search is temporarily unavailable.",
  );
}

export async function fetchPlaceSuggestions(
  query: string,
  country: CountryCode,
  signal: AbortSignal,
): Promise<PlaceSuggestion[]> {
  const apiKey = process.env.ORS_API_KEY;

  if (!apiKey) {
    throw new PlaceSuggestionError("Missing ORS_API_KEY.", 500, "Place search is not set up on this server.");
  }

  const ceiling = checkServerRateLimit("heigit_geocoding");

  if (!ceiling.allowed) {
    throw new PlaceSuggestionError(
      "Server-wide place suggestions ceiling reached.",
      429,
      "Place search is busy right now. Please wait a moment and try again.",
      ceiling.retryAfter,
    );
  }

  signal.throwIfAborted();

  try {
    await spendProviderBudget("heigit_geocoding", CALLS_PER_SEARCH);
  } catch (error) {
    if (!(error instanceof ProviderBudgetError)) throw error;

    throw new PlaceSuggestionError(error.message, 429, budgetReachedMessage("place search"));
  }

  const { nominatimCountryCode, suggestionFocus } = getCountryConfig(country);
  const params = {
    text: query,
    // The same ISO code Nominatim takes, in capitals.
    "boundary.country": nominatimCountryCode.toUpperCase(),
    ...(suggestionFocus
      ? { "focus.point.lat": String(suggestionFocus.lat), "focus.point.lon": String(suggestionFocus.lng) }
      : {}),
  };
  const [areas, places] = await Promise.all([
    requestFeatures(apiKey, { ...params, layers: "coarse", size: String(MAX_AREAS) }, signal),
    requestFeatures(apiKey, { ...params, size: String(MAX_AUTOCOMPLETE_RESULTS) }, signal),
  ]);

  return mergeSuggestions(query, areas, places, country);
}
