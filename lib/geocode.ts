import { readJson } from "@/lib/read-json";
import { requestJson } from "@/lib/request-error";
import { createTtlCache } from "@/lib/ttl-cache";

export const PLACE_SEARCH_FALLBACK = "Unable to load suggestions.";

export type PlaceResult = {
  id?: string;
  label: string;
  lat: number;
  lng: number;
};

type ApiResponse<T> =
  | {
      success: true;
      data: T;
    }
  | {
      success: false;
      message?: string;
    };

// Deleting a letter asks for something that was on screen a moment ago.
const recentSearches = createTtlCache<PlaceResult[]>({ ttlMs: 5 * 60_000, maxEntries: 50 });
const searchKey = (query: string, country?: string) => `${country ?? ""}:${query.trim()}`;

/** The answer to a search made in the last few minutes, if there was one. */
export function getRecentPlaces(query: string, country?: string) {
  return recentSearches.get(searchKey(query, country));
}

export async function searchPlaces(
  query: string,
  country?: string,
  signal?: AbortSignal,
): Promise<PlaceResult[]> {
  const normalizedQuery = query.trim();

  if (normalizedQuery.length < 2) return [];

  const recent = getRecentPlaces(normalizedQuery, country);
  if (recent) return recent;

  const url = new URL("/api/trip-input/autocomplete", window.location.origin);
  url.searchParams.set("query", normalizedQuery);

  // Omitted rather than defaulted here — the endpoint resolves a missing or
  // unrecognised country itself, so the landing page can search without one.
  if (country) {
    url.searchParams.set("country", country);
  }

  // Throws with the server's own message, such as the daily limit being
  // reached. Every failure used to read "Unable to load suggestions."
  const payload = await requestJson<{ data: PlaceResult[] }>(url.toString(), {
    signal,
    fallback: PLACE_SEARCH_FALLBACK,
  });

  recentSearches.set(searchKey(normalizedQuery, country), payload.data);
  return payload.data;
}

export async function reverseGeocode(
  lat: number,
  lng: number
): Promise<string> {
  const url = new URL("/api/trip-input/current-location", window.location.origin);
  url.searchParams.set("lat", String(lat));
  url.searchParams.set("lng", String(lng));

  // The label is a nicety: the coordinates are already known, so any failure
  // here falls back to a plain name rather than stopping the user.
  try {
    const res = await fetch(url.toString());

    if (!res.ok) return "Current location";

    const payload = await readJson<ApiResponse<PlaceResult>>(res);

    return payload.success ? payload.data.label : "Current location";
  } catch {
    return "Current location";
  }
}
