import "server-only";

import type { CountryCode } from "@/lib/country-config";
import type { VehicleRateDocument } from "@/lib/fare-trip-context";
import connectMongoDB from "@/lib/mongodb";
import { createLoadingCache } from "@/lib/ttl-cache";
import VehicleRate from "@/models/VehicleRate";

type ActiveVehicleRate = VehicleRateDocument & { _id?: unknown; country: CountryCode };

// The rates only change when they are reseeded, and there are a few dozen at
// most. A reseed shows up within five minutes, or at once after a restart.
const RATES_TTL_MS = 5 * 60 * 1000;
const ratesCache = createLoadingCache<ActiveVehicleRate[]>({ ttlMs: RATES_TTL_MS, maxEntries: 1 });

/** Every active rate, in all countries. Shared between requests: don't change them. */
export function getActiveVehicleRates(): Promise<readonly ActiveVehicleRate[]> {
  return ratesCache.load("active", async () => {
    await connectMongoDB();
    return (await VehicleRate.find({ isActive: true }).lean()) as unknown as ActiveVehicleRate[];
  });
}
