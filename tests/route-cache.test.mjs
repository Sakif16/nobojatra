import assert from "node:assert/strict";
import test from "node:test";

import { load } from "./support/load.mjs";

const stored = [];
/** The real cache, with a note of what it was given to keep and for how long. */
const cacheModule = () => {
  const real = load("lib/ttl-cache.ts");
  return {
    ...real,
    createLoadingCache: (options) => {
      const cache = real.createLoadingCache(options);
      return {
        load: (key, fetchValue, now) => cache.load(key, async () => {
          const value = await fetchValue();
          stored.push({ value, keptFor: options.keepFor(value) });
          return value;
        }, now),
      };
    },
  };
};

test("cached routes keep each user's labels and rate-limit cache hits", async () => {
  let userId = "user-A";
  let providerCalls = 0;
  const saved = [];
  const { POST } = load(
    "app/api/trip-input/routes/route.ts",
    {
      "@/lib/ttl-cache": cacheModule(),
      "@/lib/route-service": {
        RouteServiceError: class RouteServiceError extends Error {},
        fetchRouteSuggestions: async (origin, destination, stops) => {
          providerCalls += 1;
          const points = [origin, ...stops, destination];
          return [{
            id: "route-0",
            rank: 1,
            coords: points.map(({ lat, lng }) => [lat, lng]),
            distanceKm: 5,
            durationMin: 15,
            legs: points.slice(0, -1).map((point, index) => ({
              startIndex: index,
              endIndex: index + 1,
              color: "#000",
              distanceKm: 2.5,
              durationMin: 7,
              fromLabel: point.label,
              toLabel: points[index + 1].label,
            })),
          }];
        },
      },
      "@/lib/auth": { auth: { api: { getSession: async () => ({ user: { id: userId } }) } } },
      "@/lib/user-country": { getUserCountry: async () => "BD" },
      "@/lib/trip-time-zone": { resolveTripTimeZone: () => "Asia/Dhaka" },
      "@/lib/trip-history": {
        createTripHistoryRecord: async (input) => {
          saved.push(structuredClone(input));
          return `history-${saved.length}`;
        },
      },
      "next/server": {
        NextResponse: { json: (body, init = {}) => ({
          body,
          status: init.status ?? 200,
          headers: new Headers(init.headers),
        }) },
      },
    },
  );

  const trip = (prefix) => ({
    origin: { lat: 23.77, lng: 90.41, label: `${prefix} origin` },
    stops: [{ lat: 23.78, lng: 90.42, label: `${prefix} stop`, dwellMinutes: 5 }],
    destination: { lat: 23.8, lng: 90.45, label: `${prefix} destination` },
    passengerCount: 1,
    departureMode: "now",
  });
  const request = (body) => ({
    headers: new Headers({ "x-forwarded-for": "203.0.113.5" }),
    json: async () => body,
  });

  const first = await POST(request(trip("Private A")));
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("X-Route-Cache"), "MISS");
  assert.equal(first.body.data.routes[0].legs[0].fromLabel, "Private A origin");
  assert.equal(JSON.stringify(stored).includes("Private A"), false);
  assert.equal(Object.hasOwn(stored[0].value[0].legs[0], "fromLabel"), false);

  userId = "user-B";
  const second = await POST(request(trip("Private B")));
  assert.equal(second.status, 200);
  assert.equal(second.headers.get("X-Route-Cache"), "HIT");
  // The limit is per account, so user B's first search is not charged for
  // user A's, even from the same address.
  assert.equal(second.headers.get("X-RateLimit-Remaining"), "19");
  assert.deepEqual(
    second.body.data.routes[0].legs.map(({ fromLabel, toLabel }) => [fromLabel, toLabel]),
    [["Private B origin", "Private B stop"], ["Private B stop", "Private B destination"]],
  );
  assert.deepEqual(saved[1].routes, second.body.data.routes);
  assert.equal(saved[1].trip.timeZone, "Asia/Dhaka");
  assert.equal(providerCalls, 1);

  for (let count = 0; count < 19; count += 1) {
    const hit = await POST(request(trip("Private B")));
    assert.equal(hit.status, 200);
    assert.equal(hit.headers.get("X-Route-Cache"), "HIT");
  }

  const limited = await POST(request(trip("Private B")));
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("X-RateLimit-Remaining"), "0");
  assert.equal(providerCalls, 1);
  assert.equal(saved.length, 21);

  // User B being limited does not limit user A.
  userId = "user-A";
  const other = await POST(request(trip("Private A")));
  assert.equal(other.status, 200);
  assert.equal(other.headers.get("X-RateLimit-Remaining"), "18");
});

test("the same search made twice at once is one request, and a lone route is kept for less time", async () => {
  let calls = 0;
  let found = 2;
  let failing = false;
  const saved = [];
  stored.length = 0;
  const { POST } = load("app/api/trip-input/routes/route.ts", {
    "@/lib/ttl-cache": cacheModule(),
    "@/lib/route-service": {
      RouteServiceError: class RouteServiceError extends Error {},
      fetchRouteSuggestions: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (failing) throw new Error("offline");
        return Array.from({ length: found }, (_, index) => ({ id: `route-${index}`, coords: [], legs: [] }));
      },
    },
    "@/lib/auth": { auth: { api: { getSession: async ({ headers }) => ({ user: { id: headers.get("user") } }) } } },
    "@/lib/user-country": { getUserCountry: async () => "BD" },
    "@/lib/trip-time-zone": { resolveTripTimeZone: () => "Asia/Dhaka" },
    "@/lib/trip-history": { createTripHistoryRecord: async ({ userId }) => `trip-${saved.push(userId)}` },
    "next/server": { NextResponse: Response },
  });
  const search = (user, lat = 23.8) => POST(new Request("http://localhost/api", {
    method: "POST",
    headers: { user },
    body: JSON.stringify({
      origin: { lat: 23.77, lng: 90.41, label: "A" }, destination: { lat, lng: 90.45, label: "B" },
      stops: [], passengerCount: 1, departureMode: "now",
    }),
  }));

  const both = await Promise.all([search("one"), search("two")]);
  assert.deepEqual(both.map((response) => response.status), [200, 200]);
  assert.equal(calls, 1);
  // Each still gets a trip of their own.
  assert.deepEqual(saved.sort(), ["one", "two"]);

  // One route can mean the alternatives timed out, so they are tried again soon.
  found = 1;
  await search("one", 23.81);
  assert.deepEqual(stored.map(({ keptFor }) => keptFor / 60_000), [15, 2]);

  // A failure is not remembered.
  const warn = console.warn;
  console.warn = () => {};
  try {
    failing = true;
    assert.equal((await search("one", 23.82)).status, 502);
    failing = false;
    assert.equal((await search("one", 23.82)).status, 200);
  } finally {
    console.warn = warn;
  }
});
