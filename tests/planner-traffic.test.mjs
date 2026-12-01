import assert from "node:assert/strict";
import test from "node:test";

import { load } from "./support/load.mjs";

const routes = [1, 2, 3].map((index) => ({
  id: `route-${index}`,
  coords: [[0, 0], [index, 1], [2, 2]],
}));
const departure = { departureMode: "scheduled", scheduledAt: "2026-12-03T12:00:00.000Z" };

function setup() {
  const requests = [];
  const { createPlannerTrafficCache } = load("lib/planner-traffic.ts", {
    "@/lib/routing": {
      ...load("lib/routing.ts"),
      fetchTripTraffic: (origin, destination, stops, options) => new Promise((resolve, reject) => {
        requests.push({ origin, destination, stops, options, resolve, reject });
      }),
    },
  });
  return { cache: createPlannerTrafficCache(routes, departure), requests };
}

test("route selection joins a preload and reuses its completed reading until expiration", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const { cache, requests } = setup();
  const [first, second, third] = routes;
  const primary = cache.load(first);
  requests[0].resolve({ route: first.id });
  await primary;

  const warmed = cache.preload();
  // The preload loop encounters the cached first route before reaching the second.
  await Promise.resolve();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].stops, [{ lat: 2, lng: 1 }]);
  assert.equal(requests[1].options.scheduledAt, departure.scheduledAt);

  const selected = cache.load(second);
  assert.equal(requests.length, 2);
  t.mock.timers.tick(1_000);
  const reading = { route: second.id, checkedAt: 0 };
  requests[1].resolve(reading);
  assert.equal(await selected, reading);
  assert.equal(cache.getCached(second.id), reading);

  assert.equal(requests.length, 3);
  requests[2].resolve({ route: third.id });
  await warmed;
  assert.equal(await cache.load(second), reading);
  assert.equal(requests.length, 3);

  t.mock.timers.tick(119_000);
  assert.equal(cache.getCached(second.id), undefined);
  const refreshed = cache.load(second);
  assert.equal(requests.length, 4);
  requests[3].resolve({ route: second.id });
  await refreshed;
});

test("a failed preload stops further background lookups and can be retried on selection", async () => {
  const { cache, requests } = setup();
  const [first, second] = routes;
  const primary = cache.load(first);
  requests[0].resolve({ route: first.id });
  await primary;

  const warmed = cache.preload();
  await Promise.resolve();
  requests[1].reject(new Error("Traffic lookup is busy"));
  await warmed;
  await cache.preload();
  assert.equal(requests.length, 2);
  assert.equal(cache.getCached(second.id), undefined);

  const selected = cache.load(second);
  assert.equal(requests.length, 3);
  const reading = { route: second.id };
  requests[2].resolve(reading);
  assert.equal(await selected, reading);
});

test("discarding a search aborts its preload and ignores a late reading", async () => {
  const { cache, requests } = setup();
  const [first, second] = routes;
  const primary = cache.load(first);
  requests[0].resolve({ route: first.id });
  await primary;

  const warmed = cache.preload();
  await Promise.resolve();
  cache.abort();
  assert.equal(requests[1].options.signal.aborted, true);
  requests[1].resolve({ route: second.id });
  await warmed;
  assert.equal(cache.getCached(second.id), undefined);
  assert.equal(requests.length, 2);
});
