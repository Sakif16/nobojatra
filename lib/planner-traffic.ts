import { fetchTripTraffic, getTrafficSamplePoints, TRAFFIC_TTL_MS, type RouteResult, type TripTrafficResult } from "@/lib/routing";
import { createTtlCache } from "@/lib/ttl-cache";

/** Keeps readings and pending requests scoped to one set of planner results. */
export function createPlannerTrafficCache(
  routes: RouteResult[],
  departure: { departureMode: "now" | "scheduled"; scheduledAt: string | null },
) {
  const controller = new AbortController();
  const cache = createTtlCache<TripTrafficResult>({ ttlMs: TRAFFIC_TTL_MS, maxEntries: routes.length });
  const pending = new Map<string, Promise<TripTrafficResult>>();
  let preloadStarted = false;

  async function request(route: RouteResult) {
    controller.signal.throwIfAborted();
    const [origin, ...remaining] = getTrafficSamplePoints(route.coords);
    const destination = remaining.pop();
    if (!origin || !destination) throw new Error("Live traffic is unavailable for this route.");

    const reading = await fetchTripTraffic(origin, destination, remaining, { ...departure, signal: controller.signal });
    controller.signal.throwIfAborted();
    // A server cache hit retains the original reading's expiry.
    const receivedAt = Date.now();
    cache.set(route.id, reading, Math.min(reading.checkedAt ?? receivedAt, receivedAt));
    return reading;
  }

  function load(route: RouteResult): Promise<TripTrafficResult> {
    const reading = cache.get(route.id);
    if (reading) return Promise.resolve(reading);

    const inFlight = pending.get(route.id);
    if (inFlight) return inFlight;

    const lookup = request(route).finally(() => pending.delete(route.id));
    pending.set(route.id, lookup);
    return lookup;
  }

  async function preload() {
    if (preloadStarted) return;
    preloadStarted = true;

    // Start after the selected route succeeds and check alternatives one at a
    // time. Stop after a failure so a busy provider gets no more speculative calls.
    try {
      for (const route of routes) {
        await load(route);
      }
    } catch {
      // Selecting a route explicitly can retry it.
    }
  }

  return { getCached: cache.get, load, preload, abort: () => controller.abort() };
}
