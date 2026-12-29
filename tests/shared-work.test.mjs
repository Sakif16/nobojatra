import assert from "node:assert/strict";
import test from "node:test";

import { createUsageStore, load } from "./support/load.mjs";

const settle = () => new Promise((resolve) => setImmediate(resolve));

// ── Route lines ──

test("a stored route line reads back exactly, and trips saved as a list of points still do", () => {
  const { encodeRouteLine, readRouteCoords } = load("lib/route-line.ts");
  const coords = [[23.746123, 90.374201], [23.7461, 90.3742], [-33.868821, 151.209296], [51.507351, -0.127758], [0, 0], [-89.999999, -179.999999], [89.999999, 179.999999]];

  const line = encodeRouteLine(coords);
  assert.deepEqual(readRouteCoords({ line }), coords);
  assert.ok(line.length < JSON.stringify(coords).length / 1.5);

  assert.deepEqual(readRouteCoords({ coords }), coords);
  assert.deepEqual(readRouteCoords({ coords: [[1, 2], ["x", 3], null] }), [[1, 2]]);
  assert.deepEqual(readRouteCoords({}), []);
  assert.deepEqual(readRouteCoords({ line: encodeRouteLine([]) }), []);
});

// ── One request for several people ──

test("people asking the same thing share one request, which stops only when all of them leave", async () => {
  const { createSharedRequests } = load("lib/shared-requests.ts");
  const share = createSharedRequests();
  const started = [];
  const start = (signal) => new Promise((resolve, reject) => {
    started.push({ resolve, signal });
    signal.addEventListener("abort", () => reject(signal.reason));
  });
  const [first, second] = [new AbortController(), new AbortController()];

  const left = share("dhaka", start, first.signal);
  const stayed = share("dhaka", start, second.signal);
  assert.equal(started.length, 1);

  first.abort();
  await assert.rejects(left, { name: "AbortError" });
  assert.equal(started[0].signal.aborted, false);
  started[0].resolve("places");
  assert.equal(await stayed, "places");

  // Finished, so the next one asks again; and nobody waiting cancels it.
  await settle();
  const alone = new AbortController();
  const abandoned = share("dhaka", start, alone.signal);
  assert.equal(started.length, 2);
  alone.abort();
  await assert.rejects(abandoned, { name: "AbortError" });
  assert.equal(started[1].signal.aborted, true);
});

test("a trip's places are looked up once each, even when two of them are the same", async () => {
  let asked = 0;
  const { findPlaces } = load("lib/place-search.ts", {
    "@/lib/nominatim": {
      getNominatimConfig: () => ({ baseUrl: "https://places.test" }),
      NominatimError: class extends Error {},
      fetchNominatimJson: async () => {
        asked += 1;
        await settle();
        return [{ display_name: "Gulshan, Dhaka", lat: "23.79", lon: "90.41", importance: 0.6 }, { display_name: "Broken", lat: "x", lon: "1" }];
      },
    },
  });

  const answers = await Promise.all([findPlaces("user", "Gulshan", "BD"), findPlaces("user", " gulshan ", "BD")]);
  assert.equal(asked, 1);
  assert.deepEqual(answers[0], answers[1]);
  assert.deepEqual(answers[0].results.map((place) => place.label), ["Gulshan, Dhaka"]);
  await findPlaces("user", "Gulshan", "BD");
  assert.equal(asked, 1);
  assert.equal((await findPlaces("user", "x".repeat(121), "BD")).ok, false);

  // Thirty searches a minute for each account; repeats don't count.
  for (let index = 0; index < 28; index += 1) assert.equal((await findPlaces("user", `place ${index}`, "BD")).ok, true);
  assert.equal((await findPlaces("user", "one too many", "BD")).ok, false);
  assert.equal((await findPlaces("user", "Gulshan", "BD")).ok, true);
  assert.equal((await findPlaces("someone else", "one more", "BD")).ok, true);
});

test("pricing several routes of a trip reads the trip and the profile once, and a failed read again", async () => {
  const reads = { trip: 0, profile: 0 };
  let failing = true;
  const { createFareReads } = load("lib/fares.ts", {
    "@/lib/mongodb": async () => {},
    mongoose: { Types: { ObjectId: { isValid: () => true } } },
    "next/server": {},
    "@/lib/fare-providers": {},
    "@/lib/vehicle-rates": {},
    "@/lib/fare-trip-context": { loadStoredTrip: async (userId, id) => {
      reads.trip += 1;
      if (failing) throw new Error("offline");
      return { userId, id };
    } },
    "@/models/UserProfile": { findOne: () => ({ select: () => ({ lean: async () => (reads.profile += 1, null) }) }) },
  });

  const shared = createFareReads("owner");
  await assert.rejects(shared.trip("a"), /offline/);
  failing = false;
  await Promise.all([shared.trip("a"), shared.trip("a"), shared.profile(), shared.profile()]);
  assert.deepEqual(await shared.trip("b"), { userId: "owner", id: "b" });
  assert.deepEqual(reads, { trip: 3, profile: 1 });
});

// ── Map tiles ──

function budgetOver(store) {
  return load("lib/provider-budget.ts", { "@/lib/mongodb": async () => {}, "@/models/ProviderUsage": store });
}

test("tiles are counted in memory, saved in batches, and stop at the same ceiling", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-29T10:00:00Z") });
  const previous = process.env.DEMO_BUDGET_TOMTOM_TILES;
  process.env.DEMO_BUDGET_TOMTOM_TILES = "100";
  t.after(() => {
    if (previous === undefined) delete process.env.DEMO_BUDGET_TOMTOM_TILES;
    else process.env.DEMO_BUDGET_TOMTOM_TILES = previous;
  });
  const store = createUsageStore();
  const key = "tomtom_tiles:2026-12-29";
  store.counts.set(key, 60);
  let writes = 0;
  const { createBatchedBudget, ProviderBudgetError } = budgetOver({
    findOneAndUpdate: (...args) => (writes += 1, store.findOneAndUpdate(...args)),
  });
  const spend = createBatchedBudget("tomtom_tiles");

  // Sixty were spent before this server started, so forty are left.
  await Promise.all(Array.from({ length: 40 }, () => spend()));
  await assert.rejects(spend(), ProviderBudgetError);
  assert.equal(writes, 1);
  assert.equal(store.counts.get(key), 60);

  t.mock.timers.tick(5_000);
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
  assert.equal(writes, 2);
  assert.equal(store.counts.get(key), 100);

  // A new day starts again.
  t.mock.timers.setTime(Date.parse("2026-12-30T00:00:01Z"));
  await spend();
});

test("a map tile is fetched once for everyone, for as long as TomTom allows", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-29T10:00:00Z") });
  const previousKey = process.env.TOMTOM_API_KEY;
  process.env.TOMTOM_API_KEY = "tile-test-key";
  t.after(() => {
    if (previousKey === undefined) delete process.env.TOMTOM_API_KEY;
    else process.env.TOMTOM_API_KEY = previousKey;
  });
  t.mock.method(console, "error", () => {});
  let cacheControl = "max-age=60";
  let status = 200;
  const provider = t.mock.method(globalThis, "fetch", async () =>
    new Response(status === 200 ? "png" : "secret detail", { status, headers: { "Content-Type": "image/png", "Cache-Control": cacheControl } }));
  let sessionReads = 0;
  const { GET } = load("app/api/tiles/tomtom/[z]/[x]/[y]/route.ts", {
    "next/server": { NextResponse: Response },
    "@/lib/auth": { auth: { api: { getSession: async ({ headers }) => {
      sessionReads += 1;
      const id = headers.get("cookie");
      return id ? { user: { id } } : null;
    } } } },
  });
  const tile = (cookie, x = "5") => GET(
    new Request("http://localhost/tile", { headers: cookie ? { cookie } : {} }),
    { params: Promise.resolve({ z: "4", x, y: "6" }) },
  );

  const [first, second] = await Promise.all([tile("ana"), tile("ben")]);
  assert.deepEqual([first.status, second.status, provider.mock.callCount()], [200, 200, 1]);
  assert.equal(await second.text(), "png");
  // Only the signed-in person's own browser may keep it.
  assert.match(first.headers.get("cache-control"), /^private, max-age=60/);

  t.mock.timers.setTime(Date.now() + 20_000);
  assert.match((await tile("ana")).headers.get("cache-control"), /max-age=40/);
  assert.equal(provider.mock.callCount(), 1);
  assert.equal(sessionReads, 2);

  // Someone signed out gets nothing, however recently it was fetched.
  assert.equal((await tile(null)).status, 401);

  t.mock.timers.setTime(Date.now() + 41_000);
  await tile("ana");
  assert.equal(provider.mock.callCount(), 2);

  // Not shared when TomTom says not to, and a failure is asked for again.
  cacheControl = "private, max-age=60";
  await tile("ana", "7");
  await tile("ben", "7");
  assert.equal(provider.mock.callCount(), 4);
  status = 500;
  const failed = await tile("ana", "8");
  assert.equal(failed.status, 502);
  assert.doesNotMatch(await failed.text(), /secret/);
  await tile("ana", "8");
  assert.equal(provider.mock.callCount(), 6);
});
