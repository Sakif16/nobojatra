import type { RouteResult } from "@/lib/routing";

/**
 * The line of the route whose fares were just opened from the planner, so the
 * fares page doesn't ask for it again. Kept in the browser until the page is
 * reloaded; without it, the server sends the line as usual.
 */
let known: { tripHistoryId: string; routeId: string; coords: RouteResult["coords"] } | null = null;

export function rememberRouteLine(tripHistoryId: string, route: Pick<RouteResult, "id" | "coords">) {
  known = { tripHistoryId, routeId: route.id, coords: route.coords };
}

export function getKnownRouteLine(tripHistoryId: string, routeId: string) {
  return known?.tripHistoryId === tripHistoryId && known.routeId === routeId ? known.coords : null;
}
