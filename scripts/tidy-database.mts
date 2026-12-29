/**
 * Rewrites old trips in the smaller form new ones are saved in, and drops
 * indexes no query uses.
 *
 *   node --env-file=.env scripts/tidy-database.mts            (dry run)
 *   node --env-file=.env scripts/tidy-database.mts --apply
 *
 * RUN IT ONLY AFTER the version that added lib/route-line is live. Versions
 * before it can't draw a trip in the smaller form, and put the indexes back
 * when they start.
 *
 * Trips: each route's points become one line of text, and the second copy of
 * the chosen route's points goes. A trip is only changed if its text reads back
 * as exactly the same points, and if nothing else changed it meanwhile.
 *
 * Running it twice changes nothing the second time.
 */
import mongoose from "mongoose";

import { encodeRouteLine, readRouteCoords } from "../lib/route-line.ts";

const MONGODB_URI = process.env.MONGODB_URI ?? "";
const APPLY = process.argv.includes("--apply");
const BATCH = 50;

// `coveredBy` is the start of another index that answers the same questions.
const UNUSED_INDEXES = [
  { collection: "triphistories", name: "userId_1", coveredBy: "userId" },
  { collection: "alerts", name: "userId_1", coveredBy: "userId" },
  { collection: "savedtrips", name: "userId_1", coveredBy: "userId" },
  { collection: "assistantconversations", name: "userId_1", coveredBy: "userId" },
  // Left by the removed alert system. Nothing looks alerts up by saved trip.
  { collection: "alerts", name: "savedTripId_1", coveredBy: null },
];

type StoredRoute = { routeId?: string; coords?: [number, number][]; line?: string };

if (!MONGODB_URI) throw new Error("Please define MONGODB_URI in your .env file");
await mongoose.connect(MONGODB_URI, { dbName: process.env.MONGODB_DB ?? "nobojatra" });
const db = mongoose.connection.db;
if (!db) throw new Error("No database connection.");

const trips = db.collection("triphistories");
const isPresent = { $exists: true, $ne: [] };
const old = { $or: [{ "routeOptions.coords": { $exists: true } }, { "selectedRoute.coords": isPresent }] };
const hasPoints = (route: StoredRoute | null | undefined) => Array.isArray(route?.coords);

let changed = 0;
let skipped = 0;
let bytesBefore = 0;
let bytesAfter = 0;
let writes: Parameters<typeof trips.bulkWrite>[0][number][] = [];

async function flush() {
  if (APPLY && writes.length > 0) {
    const result = await trips.bulkWrite(writes, { ordered: false });
    changed += result.modifiedCount;
  }
  writes = [];
}

for await (const trip of trips.find(old).project({ routeOptions: 1, selectedRoute: 1, updatedAt: 1 })) {
  const routes = (trip.routeOptions ?? []) as StoredRoute[];
  const selected = trip.selectedRoute as StoredRoute | null | undefined;
  const set: Record<string, string> = {};
  const unset: Record<string, ""> = {};
  let safe = !selected || routes.some((route) => route.routeId === selected.routeId);

  routes.forEach((route, index) => {
    if (!hasPoints(route)) return;
    const coords = route.coords ?? [];
    const line = encodeRouteLine(coords);
    safe &&= JSON.stringify(readRouteCoords({ line })) === JSON.stringify(coords);
    if (route.line === undefined) set[`routeOptions.${index}.line`] = line;
    unset[`routeOptions.${index}.coords`] = "";
    bytesBefore += JSON.stringify(coords).length;
    bytesAfter += line.length;
  });
  if (selected && hasPoints(selected)) {
    unset["selectedRoute.coords"] = "";
    bytesBefore += JSON.stringify(selected.coords).length;
  }

  if (!safe) {
    skipped += 1;
    console.log(`LEFT ALONE  trip ${String(trip._id)}`);
    continue;
  }
  if (Object.keys(unset).length === 0) continue;
  if (!APPLY) changed += 1;
  writes.push({
    updateOne: {
      filter: { _id: trip._id, updatedAt: trip.updatedAt },
      update: { ...(Object.keys(set).length > 0 ? { $set: set } : {}), $unset: unset },
    },
  });
  if (writes.length === BATCH) await flush();
}
await flush();

console.log(`${APPLY ? "Rewrote" : "Would rewrite"} ${changed} trips; left alone ${skipped}. As text: ${Math.round(bytesBefore / 1024)} KB -> ${Math.round(bytesAfter / 1024)} KB.`);

for (const { collection, name, coveredBy } of UNUSED_INDEXES) {
  const indexes = await db.collection(collection).indexes().catch(() => []);
  if (!indexes.some((index) => index.name === name)) continue;
  if (coveredBy && !indexes.some((index) => index.name !== name && Object.keys(index.key)[0] === coveredBy)) {
    console.log(`Kept index ${name} on ${collection}: no other index covers it yet.`);
    continue;
  }
  if (APPLY) await db.collection(collection).dropIndex(name);
  console.log(`${APPLY ? "Dropped" : "Would drop"} index ${name} on ${collection}.`);
}

if (!APPLY) console.log("\nNothing was written. Run it again with --apply to write.");
await mongoose.disconnect();
