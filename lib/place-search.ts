import "server-only";

import type { SearchResult } from "@/lib/assistant/places";
import { getCountryConfig, type CountryCode } from "@/lib/country-config";
import { fetchNominatimJson, getNominatimConfig, NominatimError } from "@/lib/nominatim";
import { createRateLimiter } from "@/lib/rate-limit";
import {
  getNominatimServiceAreaViewbox,
  MAX_AUTOCOMPLETE_RESULTS,
  MIN_AUTOCOMPLETE_QUERY_LENGTH,
} from "@/lib/trip-input";
import { createTtlCache } from "@/lib/ttl-cache";

// Looks up a whole place name once, for the assistant. Never call this as
// someone types: it asks Nominatim, whose public server forbids autocomplete.
// The search box uses /api/trip-input/autocomplete.
//
// The limit is per account. lib/nominatim adds the server-wide spacing and
// the daily budget on top.
const checkUserRateLimit = createRateLimiter({ windowMs: 60_000, max: 30 });

// Popular places are looked up by everyone. Results change slowly, so repeats
// within ten minutes are answered from here and never reach Nominatim.
const placeCache = createTtlCache<SearchResult[]>({ ttlMs: 10 * 60_000, maxEntries: 500 });

// A trip's places are looked up together, and may name the same one twice.
const lookups = new Map<string, Promise<SearchResult[]>>();

const MAX_QUERY_LENGTH = 120;

type NominatimSearchResult = {
  display_name: string;
  lat: string;
  lon: string;
  type?: string;
  importance?: number;
};

type PlaceSearchResult = { ok: true; results: SearchResult[] } | { ok: false; message: string };

async function askNominatim(query: string, country: CountryCode) {
  const url = new URL("/search", getNominatimConfig().baseUrl);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("q", query);
  url.searchParams.set("addressdetails", "1");
  url.searchParams.set("limit", String(MAX_AUTOCOMPLETE_RESULTS));

  // countrycodes does the country-level filtering for every market. A country
  // whose service area is smaller than the country itself additionally pins a
  // viewbox, so results outside it do not come back and then fail validation.
  const { nominatimCountryCode, useBoundedViewbox } = getCountryConfig(country);
  url.searchParams.set("countrycodes", nominatimCountryCode);
  if (useBoundedViewbox) {
    url.searchParams.set("viewbox", getNominatimServiceAreaViewbox(country));
    url.searchParams.set("bounded", "1");
  }

  const results = await fetchNominatimJson<NominatimSearchResult[]>(url, "place search");
  return (Array.isArray(results) ? results : []).flatMap((result): SearchResult[] => {
    const lat = Number(result.lat);
    const lng = Number(result.lon);
    return typeof result.display_name === "string" && Number.isFinite(lat) && Number.isFinite(lng)
      ? [{ label: result.display_name, lat, lng, type: result.type, importance: Number(result.importance) || 0 }]
      : [];
  });
}

export async function findPlaces(userId: string, text: string, country: CountryCode): Promise<PlaceSearchResult> {
  const query = text.trim();
  if (query.length < MIN_AUTOCOMPLETE_QUERY_LENGTH) return { ok: true, results: [] };
  if (query.length > MAX_QUERY_LENGTH) return { ok: false, message: "That search is too long." };

  const key = `${country}:${query.toLowerCase()}`;
  const cached = placeCache.get(key);
  if (cached) return { ok: true, results: cached };

  if (!checkUserRateLimit(userId).allowed) {
    return { ok: false, message: "Too many place searches. Please wait a moment and try again." };
  }

  try {
    let lookup = lookups.get(key);
    if (!lookup) {
      lookup = askNominatim(query, country).finally(() => lookups.delete(key));
      lookups.set(key, lookup);
    }
    const results = await lookup;
    placeCache.set(key, results);
    return { ok: true, results };
  } catch (error) {
    if (error instanceof NominatimError) {
      console.warn("Nominatim place search failed:", error.message);
      return { ok: false, message: error.userMessage };
    }
    console.error("Nominatim place search failed:", error);
    return { ok: false, message: "Unable to look up this place." };
  }
}
