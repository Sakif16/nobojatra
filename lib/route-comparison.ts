import type { RouteResult } from "@/lib/routing";
import { calculateDistanceMeters } from "@/lib/trip-input";

/**
 * Comparing the routes for a trip, and describing their tolls. It all uses
 * what a search already returned. Traffic isn't compared: it is only loaded
 * for the selected route, and loading it for each would multiply the calls.
 */

export type RouteSort = "suggested" | "fastest" | "shortest";

export const ROUTE_SORT_OPTIONS: Array<{ value: RouteSort; label: string }> = [
  { value: "suggested", label: "Suggested" },
  { value: "fastest", label: "Fastest" },
  { value: "shortest", label: "Shortest" },
];

type Comparable = Pick<RouteResult, "rank" | "distanceKm" | "durationMin">;

/**
 * A new list in the chosen order. Only the order changes: "Route 2" is still
 * route 2 wherever it is listed. Ties stay in the suggested order.
 */
export function sortRoutes<T extends Comparable>(routes: T[], sort: RouteSort): T[] {
  return [...routes].sort((a, b) => {
    if (sort === "fastest") return a.durationMin - b.durationMin || a.rank - b.rank;
    if (sort === "shortest") return a.distanceKm - b.distanceKm || a.rank - b.rank;
    return a.rank - b.rank;
  });
}

/** How a route differs from the suggested one, such as "2.0 km longer, 1 min more". */
export function describeRouteDifference(route: Comparable, suggested: Comparable): string | null {
  if (route.rank === suggested.rank) return null;

  // Distances have one decimal place, so this only removes rounding noise.
  const km = Math.round((route.distanceKm - suggested.distanceKm) * 10) / 10;
  const minutes = Math.round(route.durationMin - suggested.durationMin);

  if (km === 0 && minutes === 0) return "Same distance and time as suggested";

  return [
    km === 0 ? "Same distance" : `${Math.abs(km).toFixed(1)} km ${km > 0 ? "longer" : "shorter"}`,
    minutes === 0 ? "same time" : `${Math.abs(minutes)} min ${minutes > 0 ? "more" : "less"}`,
  ].join(", ");
}

// ── Tolls ──

type Tolled = Pick<RouteResult, "tollShare">;

/** Whether a route has tolls. Null when the service didn't say. */
export function hasTolls({ tollShare }: Tolled): boolean | null {
  return typeof tollShare === "number" && Number.isFinite(tollShare) ? tollShare > 0 : null;
}

/**
 * "No tolls found", never "No tolls": the map data behind this can be missing
 * some. Null when there is no toll data, so that nothing is claimed.
 */
export function getTollLabel(route: Tolled): "Includes tolls" | "No tolls found" | null {
  const tolls = hasTolls(route);
  return tolls === null ? null : tolls ? "Includes tolls" : "No tolls found";
}

export const TOLL_NOTE =
  "Toll information comes from map data and may be incomplete. It doesn't cover congestion or clean-air charges. Fare estimates may not include tolls, and a driver may take another route.";

/** What to say when tolls were to be avoided and that isn't what happened. */
export function describeTollResult(routes: Tolled[], avoidTolls: boolean): string | null {
  if (!avoidTolls || routes.length === 0) return null;

  const results = routes.map(hasTolls);
  if (results.every((tolls) => tolls === true)) return "We couldn't find a route without tolls.";
  if (results.includes(null)) {
    return "Toll information wasn't available for every route, so some may include tolls.";
  }
  return null;
}

// ── Detours ──

/** A route this many times the straight-line distance is a long way round. */
export const LONG_DETOUR_RATIO = 3;
/** Short trips often wind about, so a small number of extra km isn't a warning. */
export const LONG_DETOUR_EXTRA_KM = 10;

/**
 * Warns when avoiding tolls has sent a route a long way round. Where the only
 * crossings have tolls, the service still answers, with a detour: it takes
 * 527 km to go from Staten Island to Brooklyn, which are 5 km apart. Fares
 * would then be worked out for all of it.
 *
 * It compares the route with the straight line between the trip's places, in
 * order, so it needs no second search for the route with tolls. That also
 * means it can't say how much shorter that route is.
 */
export function describeTollDetour(
  route: Pick<RouteResult, "distanceKm">,
  places: Array<{ lat: number; lng: number }>,
  avoidTolls: boolean,
): string | null {
  if (!avoidTolls || places.length < 2) return null;

  const directKm =
    places.slice(1).reduce((total, place, index) => total + calculateDistanceMeters(places[index], place), 0) / 1000;
  const isLong =
    route.distanceKm >= directKm * LONG_DETOUR_RATIO && route.distanceKm - directKm >= LONG_DETOUR_EXTRA_KM;

  if (!isLong) return null;

  const apart = directKm < 1 ? "less than 1" : `about ${Math.round(directKm)}`;

  return `This route is ${route.distanceKm} km, but the straight-line distance is ${apart} km. Avoiding tolls may be causing a long detour, and fares would be for the whole route. Turn off “Avoid tolls” to compare.`;
}
