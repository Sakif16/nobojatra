import { isConfigured } from "@/lib/env";
import { auth } from "@/lib/auth";
import { withRequestLogging } from "@/lib/error-reporting";
import { parseTileCoordinates } from "@/lib/map-tiles";
import {
  budgetReachedMessage,
  createBatchedBudget,
  ProviderBudgetError,
} from "@/lib/provider-budget";
import { createRateLimiter, getRateLimitHeaders } from "@/lib/rate-limit";
import { createLoadingCache } from "@/lib/ttl-cache";
import { NextResponse } from "next/server";

/**
 * Proxies TomTom's traffic-flow raster tiles through the server so the
 * TomTom key never has to be shipped to the browser (a NEXT_PUBLIC_ env var
 * would be readable by anyone from the page's JS bundle). This route lives
 * at its own dynamic path — /api/traffic/live has no z/x/y segments, so a
 * GET handler with that params shape doesn't belong there and previously
 * broke the production build's type-check.
 */
// A map view asks for a screenful of tiles at once and more on every pan, so
// the allowance is wide — but it is per account, and it ends.
const checkUserRateLimit = createRateLimiter({ windowMs: 60_000, max: 600 });

// One view asks for dozens of tiles, so who is asking is checked once and
// remembered for a moment. Only for tiles, which are the same for everyone.
// Someone who isn't signed in is never remembered.
const SESSION_MS = 30_000;
const sessions = createLoadingCache<{ userId: string } | null>({
  ttlMs: SESSION_MS,
  maxEntries: 1_000,
  keepFor: (session) => (session ? SESSION_MS : 0),
});

type Tile = { image: ArrayBuffer; type: string; expiresAt: number };

// Everyone looking at the same place shares its tiles, for as long as TomTom's
// own Cache-Control header allows. A tile is up to 100 KB.
const tiles = createLoadingCache<Tile>({
  ttlMs: 60_000,
  maxEntries: 150,
  keepFor: (tile) => Math.max(0, tile.expiresAt - Date.now()),
});

const spendTile = createBatchedBudget("tomtom_tiles");

/** How long TomTom says an answer may be kept by a cache that others share. */
function getSharedLifetimeMs(header: string | null) {
  if (!header || /\b(?:private|no-store|no-cache)\b/i.test(header)) return 0;
  const seconds = /\b(?:s-maxage|max-age)=(\d+)/i.exec(header)?.[1];
  return Number(seconds ?? 0) * 1000;
}

/** A tile that couldn't be had, with the answer to send for it. */
class TileError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function fetchTile(z: number, x: number, y: number, apiKey: string | undefined): Promise<Tile> {
  try {
    await spendTile();
  } catch (error) {
    if (!(error instanceof ProviderBudgetError)) throw error;
    throw new TileError(budgetReachedMessage("traffic map tiles"), 429);
  }

  // 256 matches Leaflet's default grid. A 512 tile covers the same area, so
  // Leaflet would squeeze it into a 256 slot: 2.5x the bytes, half-width lines.
  const tileUrl = `https://api.tomtom.com/maps/orbis/traffic/tile/flow/${z}/${x}/${y}.png?apiVersion=1&key=${apiKey}&style=light&tileSize=256`;
  const askedAt = Date.now();

  let response: Response;
  try {
    response = await fetch(tileUrl, { signal: AbortSignal.timeout(8000) });
  } catch (error) {
    console.error("TomTom tile fetch failed:", error);
    throw new TileError("Unable to reach the traffic tile service.", 502);
  }

  if (!response.ok) {
    // Logged server-side only — the body can include upstream error detail
    // that shouldn't be exposed to callers, but we still need to see it here.
    const details = await response.text().catch(() => "");
    console.error(
      `TomTom tile request returned ${response.status} for z=${z} x=${x} y=${y}:`,
      details.slice(0, 300)
    );
    throw new TileError("Traffic tile service returned an error.", 502);
  }

  return {
    image: await response.arrayBuffer(),
    type: response.headers.get("content-type") ?? "image/png",
    expiresAt: askedAt + getSharedLifetimeMs(response.headers.get("cache-control")),
  };
}

async function handleGet(
  req: Request,
  { params }: { params: Promise<{ z: string; x: string; y: string }> }
) {
  // The map that shows these tiles is only reachable signed in. Without this
  // check the route is an open, key-hiding proxy to a metered API.
  const session = await sessions.load(req.headers.get("cookie") ?? "", async () => {
    const found = await auth.api.getSession({ headers: req.headers });
    return found && { userId: found.user.id };
  });
  if (!session) {
    return NextResponse.json(
      { success: false, message: "Authentication required." },
      { status: 401 }
    );
  }

  const apiKey = process.env.TOMTOM_API_KEY;
  if (!isConfigured(apiKey)) {
    return NextResponse.json(
      { success: false, message: "Traffic tiles are not configured." },
      { status: 500 }
    );
  }

  const rawTile = await params;
  const tile = parseTileCoordinates(rawTile.z, rawTile.x, rawTile.y);
  if (!tile) {
    return NextResponse.json(
      { success: false, message: "Invalid tile coordinates." },
      { status: 400 }
    );
  }
  const { z, x, y } = tile;

  const rateLimit = checkUserRateLimit(session.userId);
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { success: false, message: "Too many map tile requests. Please wait a moment." },
      {
        status: 429,
        headers: {
          ...getRateLimitHeaders(rateLimit),
          "Retry-After": String(rateLimit.retryAfter),
        },
      }
    );
  }

  let found: Tile;
  try {
    found = await tiles.load(`${z}/${x}/${y}`, () => fetchTile(z, x, y, apiKey));
  } catch (error) {
    if (!(error instanceof TileError)) throw error;
    return NextResponse.json({ success: false, message: error.message }, { status: error.status });
  }

  return new Response(found.image, {
    status: 200,
    headers: {
      "Content-Type": found.type,
      // Traffic flow tiles are near-real-time; cache briefly, not indefinitely.
      // Private: the response is only for the signed-in user who asked for it,
      // so a shared cache must not serve it to someone who is not.
      "Cache-Control": `private, max-age=${Math.max(0, Math.round((found.expiresAt - Date.now()) / 1000))}, stale-while-revalidate=120`,
    },
  });
}

export const GET = withRequestLogging("traffic-tile", "tomtom", handleGet, { onlySlow: true });
