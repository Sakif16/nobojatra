import assert from "node:assert/strict";
import test from "node:test";

import { load } from "./support/load.mjs";

const point = { lat: 40.731, lng: -73.859 };
const reading = {
  conditionDescription: "light rain",
  temperatureCelsius: 8.4,
  precipitationMmPerHour: 0.5,
  windKmh: 18,
  visibilityMeters: 7000,
  observedAt: "2026-12-01T12:00:00.000Z",
};

function setup({ signedIn = true, configured = true } = {}) {
  const lookups = [];
  const { GET } = load("app/api/trip-input/place-weather/route.ts", {
    "@/lib/auth": { auth: { api: { getSession: async () => signedIn ? { user: { id: "weather-user" } } : null } } },
    "@/lib/env": { ...load("lib/env.ts"), getServerFeatures: () => ({ weather: configured }) },
    "@/lib/weather": { fetchWeatherForPoint: async (coordinates) => {
      lookups.push(coordinates);
      return { ...reading, severityScore: 2, cachedAt: reading.observedAt };
    } },
  });
  const get = (query = `lat=${point.lat}&lng=${point.lng}&country=US`) =>
    GET(new Request(`http://localhost/api/trip-input/place-weather?${query}`));
  return { get, lookups };
}

test("map weather uses the requested pin and returns a local observation time", async () => {
  const { get, lookups } = setup();
  const response = await get();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await response.json(), { success: true, data: { ...reading, timeZone: "America/New_York" } });
  assert.deepEqual(lookups, [point]);
});

test("map weather skips the provider for signed-out, invalid and unconfigured requests", async () => {
  const signedOut = setup({ signedIn: false });
  assert.equal((await signedOut.get()).status, 401);
  assert.deepEqual(signedOut.lookups, []);

  const unconfigured = setup({ configured: false });
  assert.equal((await unconfigured.get()).status, 503);
  assert.deepEqual(unconfigured.lookups, []);

  const invalid = setup();
  for (const query of ["lng=-73&country=US", "lat=+&lng=-73&country=US", "lat=40&lng=-73&country=BD", "lat=40&lng=-73&country=??"]) {
    assert.equal((await invalid.get(query)).status, 400, query);
  }
  assert.deepEqual(invalid.lookups, []);
});
