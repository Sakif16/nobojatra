import assert from "node:assert/strict";
import test from "node:test";

import { load } from "./support/load.mjs";

const { getTrafficSamplePoints, TRAFFIC_TTL_MS } = load("lib/routing.ts");
const departure = { mode: "now" };
const providerReply = () => Response.json({ routes: [{ summary: {
  lengthInMeters: 2000, travelTimeInSeconds: 360, noTrafficTravelTimeInSeconds: 240,
} }] });

function stubProvider(t, respond = providerReply) {
  const key = process.env.TOMTOM_API_KEY;
  process.env.TOMTOM_API_KEY = "test-key";
  t.after(() => {
    if (key === undefined) delete process.env.TOMTOM_API_KEY;
    else process.env.TOMTOM_API_KEY = key;
  });
  return t.mock.method(globalThis, "fetch", respond);
}

test("planner and fares reuse the same sampled reading for the map and fare adjustment", async (t) => {
  const provider = stubProvider(t);
  const tripHistoryId = "6b0f12ecfec516a9f34c61b7";
  const routeId = "route-1";
  const coords = Array.from({ length: 14 }, (_, index) => [40.71 + index / 1000, -74]);
  const points = getTrafficSamplePoints(coords);
  const userId = "traffic-owner";
  const mocks = {
    "next/server": { NextResponse: Response },
    "mongoose": { Types: { ObjectId: { isValid: (id) => id === tripHistoryId } } },
    "@/lib/auth": { auth: { api: { getSession: async () => ({ user: { id: userId } }) } } },
    "@/lib/user-country": { getUserCountry: async () => "US" },
    "@/lib/mongodb": async () => {},
    "@/lib/weather": {
      ...load("lib/weather.ts"),
      fetchWeatherForDeparture: async () => ({ kind: "current", severityBand: "low", severityScore: 0 }),
    },
    "@/models/TripHistory": { findOne: (query) => {
      assert.deepEqual(query, { _id: tripHistoryId, userId });
      return { lean: async () => ({
        country: "US", passengerCount: 2, departureMode: "now",
        routeOptions: [{ routeId, coords, distanceKm: 22, durationMin: 40 }],
      }) };
    } },
    "@/models/UserProfile": { findOne: () => ({ select: () => ({ lean: async () => null }) }) },
    "@/models/VehicleRate": { find: () => ({ lean: async () => [{
      provider: "uber", vehicleType: "x", displayName: "UberX", baseFare: 4, perKmRate: 1, perMinRate: 0.2,
      minimumFare: 8, maxPassengers: 4, comfortScore: 4,
    }] }) },
  };
  const plannerPost = load("app/api/traffic/live/route.ts", mocks).POST;
  const farePost = load("app/api/fares/route.ts", mocks).POST;
  const post = (handler, body) => handler(new Request("http://localhost/api", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));

  const plannerResponse = await post(plannerPost, { origin: points[0], destination: points.at(-1), stops: points.slice(1, -1) });
  const { data: reading } = await plannerResponse.json();
  assert.equal(plannerResponse.status, 200);
  assert.equal(provider.mock.callCount(), points.length - 1);

  const fareResponse = await post(farePost, { tripHistoryId, routeId });
  const fare = await fareResponse.json();
  assert.equal(fareResponse.status, 200);
  assert.equal(fare.map.route.id, routeId);
  assert.deepEqual(fare.map.traffic, reading);
  assert.equal(fare.trafficUnavailable, false);
  assert.equal(fare.congestion.congestionLevel, reading.totals.congestionLevel);
  assert.ok(fare.results[0].fareAdjustment.trafficMultiplier > 1);
  assert.equal(provider.mock.callCount(), points.length - 1);
});

test("traffic joins pending lookups and expires by geometry, country and departure", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-02T12:00:00Z") });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const provider = stubProvider(t, async () => {
    await gate;
    return providerReply();
  });
  // Load two copies to model separately compiled route handlers.
  const planner = load("lib/traffic-service.ts");
  const fares = load("lib/traffic-service.ts");
  const points = [{ lat: 51.51, lng: -0.12 }, { lat: 51.52, lng: -0.13 }];
  const first = planner.getTrafficForTrip(points, departure, "UK");
  const second = fares.getTrafficForTrip(points, departure, "UK");
  release();
  assert.equal(await first, await second);
  assert.equal(provider.mock.callCount(), 1);

  await fares.getTrafficForTrip(points.toReversed(), departure, "UK");
  await fares.getTrafficForTrip(points, departure, "US");
  const scheduled = { mode: "scheduled", scheduledAt: "2026-12-02T15:00:00Z" };
  await fares.getTrafficForTrip(points, scheduled, "UK");
  await fares.getTrafficForTrip(points, { ...scheduled, scheduledAt: "2026-12-02T10:00:00-05:00" }, "UK");
  assert.equal(provider.mock.callCount(), 4);

  t.mock.timers.tick(TRAFFIC_TTL_MS);
  const renewed = await fares.getTrafficForTrip(points, departure, "UK");
  assert.equal(provider.mock.callCount(), 5);
  assert.notEqual(renewed.checkedAt, (await first).checkedAt);
});

test("a failed traffic lookup can be retried", async (t) => {
  let trafficAvailable = false;
  const provider = stubProvider(t, () => trafficAvailable ? providerReply() : new Response(null, { status: 429 }));
  t.mock.method(console, "error", () => {});
  const { getTrafficForTrip } = load("lib/traffic-service.ts");
  const points = [{ lat: 40.75, lng: -73.94 }, { lat: 40.76, lng: -73.98 }];
  await assert.rejects(getTrafficForTrip(points, departure, "US"), { statusCode: 429 });
  trafficAvailable = true;
  assert.equal((await getTrafficForTrip(points, departure, "US")).legs.length, 1);
  assert.equal(provider.mock.callCount(), 2);
});
