import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { load, requirePackage, root } from "./support/load.mjs";

const tripId = "507f1f77bcf86cd799439011";
const document = {
  country: "UK", timeZone: "Europe/London", passengerCount: 2,
  origin: { label: "A", lat: 51.5, lng: -0.12 },
  destination: { label: "B", lat: 51.52, lng: -0.1 },
  stops: [{ label: "Stop", lat: 51.51, lng: -0.11, dwellMinutes: 10 }],
  departureMode: "scheduled", scheduledAt: new Date("2026-10-02T09:00:00Z"),
  routeOptions: [1, 2].map((rank) => ({ routeId: `route-${rank}`, rank, distanceKm: rank + 3, durationMin: 20,
    coords: [[51.5, -0.12], [51.52, -0.1]], legs: [] })),
};

function setup(owner = "owner", stored = document) {
  const queries = [];
  const restore = load("lib/planner-restore.ts", {
    mongoose: requirePackage("mongoose"),
    "@/lib/mongodb": async () => {},
    "@/models/TripHistory": { findOne: (query) => {
      queries.push(query);
      const result = { select: () => result, lean: async () => query.userId === owner && query._id === tripId ? stored : null };
      return result;
    } },
    "@/lib/fare-trip-context": {
      normalizeRouteCoords: (coords) => coords,
      normalizeRouteLegs: (legs) => legs,
    },
  });
  return { restore, queries };
}

test("restores the requested alternative and trip details without creating a search", async () => {
  const { restore, queries } = setup();
  const trip = await restore.getPlannerTrip("owner", tripId, "route-2");
  assert.deepEqual(queries, [{ _id: tripId, userId: "owner" }]);
  assert.equal(trip.selectedRouteId, "route-2");
  assert.equal(trip.routes.length, 2);
  assert.equal(trip.values.stops[0].dwellMinutes, 10);
  assert.equal(trip.values.passengerCount, 2);
  assert.equal(trip.values.scheduledLocal, "2026-10-02T10:00");
  assert.equal(trip.scheduledAt, "2026-10-02T09:00:00.000Z");
});

test("rejects another user's trip, invalid IDs and routes outside the trip", async () => {
  const { restore, queries } = setup();
  assert.equal(await restore.getPlannerTrip("other", tripId, "route-1"), null);
  assert.equal(await restore.getPlannerTrip("owner", tripId, "missing"), null);
  assert.equal(await restore.getPlannerTrip("owner", "invalid", "route-1"), null);
  assert.equal(queries.length, 2);
});

test("a trip with no route still fills in the planner form", async () => {
  const { restore, queries } = setup("owner", { ...document, routeOptions: [] });
  assert.equal(await restore.getPlannerTrip("owner", tripId, "route-1"), null);

  const trip = await restore.getPlannerTripValues("owner", tripId);
  assert.deepEqual(queries.at(-1), { _id: tripId, userId: "owner" });
  assert.deepEqual(trip, {
    country: "UK",
    values: {
      origin: document.origin,
      destination: document.destination,
      stops: document.stops,
      passengerCount: 2,
      // Records from before the choice existed didn't avoid tolls.
      avoidTolls: false,
      departureMode: "scheduled",
      scheduledLocal: "2026-10-02T10:00",
    },
  });
});

test("form details are refused for another user, an invalid ID or an unusable place", async () => {
  const { restore, queries } = setup();
  assert.equal(await restore.getPlannerTripValues("other", tripId), null);
  assert.equal(await restore.getPlannerTripValues("owner", "invalid"), null);
  assert.equal(queries.length, 1);

  for (const broken of [
    { origin: "Dhanmondi" },
    { destination: { label: "B" } },
    { stops: [...document.stops, { label: "No coordinates" }] },
  ]) {
    const { restore: withBroken } = setup("owner", { ...document, ...broken });
    assert.equal(await withBroken.getPlannerTripValues("owner", tripId), null);
  }
});

test("Plan again on a scheduled trip with no route opens the planner with that trip", () => {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

  assert.match(
    read("components/ScheduledTripsList.tsx"),
    /href: `\/\?tripHistoryId=\$\{trip\.id\}`,\s+label: "Plan again"/,
  );

  const page = read("app/(main)/page.tsx");
  assert.match(page, /tripHistoryId && !routeId \? getPlannerTripValues\(session\.user\.id, tripHistoryId\)/);
  // Only in the trip's own country, and an unusable link says so.
  assert.match(page, /storedTrip\?\.country === country\s+\? storedTrip\.values/);
  assert.match(page, /restoreError=\{Boolean\(tripHistoryId \|\| routeId\) && tripFromLink\?\.country !== country\}/);
});

test("a new plan from Scheduled trips defaults to Schedule while restored trips use their saved mode", () => {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  const scheduled = read("components/ScheduledTripsList.tsx");
  assert.match(scheduled, /const SCHEDULE_PLANNER_HREF = "\/\?departureMode=scheduled"/);
  assert.match(scheduled, /back=\{\{ href: SCHEDULE_PLANNER_HREF, label: "Back to planner" \}\}/);
  assert.match(scheduled, /<Link href=\{SCHEDULE_PLANNER_HREF\}[^\n]+>Plan a trip<\/Link>/);
  assert.match(
    read("app/(main)/page.tsx"),
    /defaultDepartureMode=\{params\.departureMode === "scheduled" \? "scheduled" : "now"\}/,
  );
  assert.match(
    read("components/map/RouteFinderForm.tsx"),
    /\(initialValues\?\.departureMode \?\? defaultDepartureMode\) === "scheduled" \? "schedule" : "now"/,
  );
});
