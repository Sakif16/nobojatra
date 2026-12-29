import { auth } from "@/lib/auth";
import { resolveCountry } from "@/lib/country-config";
import { reportFailure, withRequestLogging } from "@/lib/error-reporting";
import { fetchPlaceSuggestions, PlaceSuggestionError, type PlaceSuggestion } from "@/lib/place-suggestions";
import { createRateLimiter, getRateLimitHeaders } from "@/lib/rate-limit";
import { createSharedRequests } from "@/lib/shared-requests";
import { createTtlCache } from "@/lib/ttl-cache";
import { MIN_AUTOCOMPLETE_QUERY_LENGTH } from "@/lib/trip-input";
import { NextRequest, NextResponse } from "next/server";

// Suggestions while typing, only offered to signed-in users — every screen
// that searches for a place already requires a session. The limit is per
// account rather than per IP: an address can be claimed in a header, an
// account cannot. lib/place-suggestions adds the server-wide ceiling and the
// daily budget on top. The assistant looks a whole name up once instead, with
// lib/place-search.
const checkUserRateLimit = createRateLimiter({ windowMs: 60_000, max: 30 });

// Typing "Dhanmondi" and deleting a letter asks for "Dhanmond" twice, and
// popular places are searched by everyone. Results change slowly, so repeats
// within ten minutes are answered from here and never reach the provider.
const placeCache = createTtlCache<PlaceSuggestion[]>({
  ttlMs: 10 * 60_000,
  maxEntries: 500,
});

// Two people typing the same thing at once share one search, and a search is
// dropped once everyone waiting for it has typed something else.
const shareSearch = createSharedRequests<PlaceSuggestion[]>();

const MAX_QUERY_LENGTH = 120;

async function handleGet(req: NextRequest) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) {
    return NextResponse.json(
      { success: false, message: "Authentication required." },
      { status: 401 },
    );
  }

  const { searchParams } = new URL(req.url);
  const query = searchParams.get("query")?.trim();
  // Sent by the form rather than read from the profile: it only filters
  // suggestions, and /api/trip-input/routes validates the chosen place against
  // the profile's country regardless.
  const country = resolveCountry(searchParams.get("country"));

  if (!query || query.length < MIN_AUTOCOMPLETE_QUERY_LENGTH) {
    return NextResponse.json({ success: true, data: [] });
  }

  if (query.length > MAX_QUERY_LENGTH) {
    return NextResponse.json(
      { success: false, message: "That search is too long." },
      { status: 400 },
    );
  }

  const cacheKey = `${country}:${query.toLowerCase()}`;
  const cached = placeCache.get(cacheKey);

  if (cached) {
    return NextResponse.json(
      { success: true, data: cached },
      { headers: { "X-Place-Cache": "HIT" } },
    );
  }

  const rateLimit = checkUserRateLimit(session.user.id);

  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        success: false,
        message: "Too many place searches. Please wait a moment and try again.",
      },
      {
        status: 429,
        headers: {
          ...getRateLimitHeaders(rateLimit),
          "Retry-After": String(rateLimit.retryAfter),
        },
      },
    );
  }

  try {
    const data = await shareSearch(cacheKey, async (signal) => {
      const found = await fetchPlaceSuggestions(query, country, signal);
      placeCache.set(cacheKey, found);
      return found;
    }, req.signal);

    return NextResponse.json(
      { success: true, data },
      { headers: { ...getRateLimitHeaders(rateLimit), "X-Place-Cache": "MISS" } },
    );
  } catch (error) {
    // Nobody is waiting for this answer any more, so nothing failed.
    if (req.signal.aborted) return new NextResponse(null, { status: 499 });

    reportFailure("place_suggestions", "heigit", error);

    if (error instanceof PlaceSuggestionError) {
      return NextResponse.json(
        { success: false, message: error.userMessage },
        {
          status: error.statusCode,
          headers: error.retryAfter ? { "Retry-After": String(error.retryAfter) } : undefined,
        },
      );
    }

    return NextResponse.json(
      { success: false, message: "Unable to fetch place suggestions." },
      { status: 500 },
    );
  }
}

export const GET = withRequestLogging("place-suggestions", "heigit", handleGet);
