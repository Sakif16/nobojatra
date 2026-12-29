import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { load, root } from "./support/load.mjs";

const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** Runs `work` with console.info captured, and returns the lines it logged. */
async function logged(work) {
  const previous = console.info;
  const lines = [];
  console.info = (line) => lines.push(JSON.parse(line));
  try {
    await work();
  } finally {
    console.info = previous;
  }
  return lines;
}

// ── Request timing ──

test("each request logs how long it took, and nothing about who or what it was for", async () => {
  const { withRequestLogging } = load("lib/error-reporting.ts");
  const handler = withRequestLogging("fare", "planner", async () => Response.json({ email: "demo@example.com" }, { status: 201 }));
  let response;

  const [line, ...rest] = await logged(async () => {
    response = await handler(new Request("https://example.com/api/fares?trip=private", { method: "POST" }));
  });

  assert.equal(rest.length, 0);
  assert.deepEqual(Object.keys(line).sort(), ["durationMs", "event", "feature", "method", "requestId", "slow", "status", "time"]);
  assert.deepEqual([line.event, line.feature, line.method, line.status, line.slow], ["request", "fare", "POST", 201, false]);
  assert.ok(Number.isInteger(line.durationMs) && line.durationMs >= 0);
  assert.equal(line.requestId, response.headers.get("X-Request-ID"));
  assert.doesNotMatch(JSON.stringify(line), /private|example\.com/);
});

test("a route called constantly logs only its slow requests", async () => {
  const { withRequestLogging } = load("lib/error-reporting.ts");
  const previous = performance.now;
  let clock = 0;
  let takes = 0;
  performance.now = () => clock;

  try {
    const handler = withRequestLogging("tile", "tomtom", async () => {
      clock += takes;
      return new Response();
    }, { onlySlow: true });
    const lines = await logged(async () => {
      for (takes of [20, 999, 1000]) await handler(new Request("https://example.com/"));
    });

    assert.deepEqual(lines.map(({ durationMs, slow }) => [durationMs, slow]), [[1000, true]]);
  } finally {
    performance.now = previous;
  }
});

test("every API route is timed, apart from sign-in, which Better Auth owns", () => {
  const routes = fs.readdirSync(path.join(root, "app/api"), { recursive: true })
    .map((file) => path.join("app/api", file))
    .filter((file) => path.basename(file) === "route.ts" && file !== path.join("app/api/auth/[...all]/route.ts"));

  assert.ok(routes.length > 20);
  for (const file of routes) {
    assert.doesNotMatch(read(file), /^export (async )?function (GET|POST|PUT|PATCH|DELETE)/m, file);
    assert.match(read(file), /^export const (GET|POST|PUT|PATCH|DELETE) = withRequestLogging\(/m, file);
  }
});

// ── Start-up ──

test("the database is contacted at startup, and an outage then is not fatal", async () => {
  const opened = [];
  const connections = (connect) => load("lib/open-connections.ts", {
    "@/lib/mongodb": connect,
  });
  await connections(async () => opened.push("app")).openDatabaseConnection();
  // One connection: sign-in uses the app's.
  assert.deepEqual(opened, ["app"]);

  const previous = console.warn;
  const warnings = [];
  console.warn = (line) => warnings.push(line);
  try {
    await connections(async () => { throw new Error("mongodb://user:secret@host"); }).openDatabaseConnection();
  } finally {
    console.warn = previous;
  }
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /secret/);
});

// ── Planner search ──

test("a search is one request, and says what is wrong with the trip", async () => {
  const { fetchRoutes } = load("lib/routing.ts");
  const previousFetch = globalThis.fetch;
  const asked = [];
  let answer;
  globalThis.fetch = async (url, init) => (asked.push([url, JSON.parse(init.body)]), answer);

  try {
    const values = { origin: { label: "A" }, stops: [], departureMode: "scheduled", scheduledLocal: "2026-12-30T09:00" };
    const data = { routes: [], tripHistoryId: "trip", trip: { timeZone: "Asia/Dhaka" } };
    answer = Response.json({ success: true, data });
    assert.deepEqual(await fetchRoutes(values), data);
    assert.deepEqual(asked, [["/api/trip-input/routes", values]]);

    for (const [errors, message] of [
      [{ destination: "Choose a destination." }, /Choose a destination/],
      // Stops are listed by position, so the ones before a bad one are empty.
      [{ stops: ["", "Choose a place for stop 2."] }, /stop 2/],
      [{ avoidTolls: "Avoid tolls must be on or off." }, /on or off/],
    ]) {
      answer = Response.json({ success: false, errors }, { status: 400 });
      await assert.rejects(fetchRoutes(values), message);
    }
  } finally {
    globalThis.fetch = previousFetch;
  }
});

// ── Fares ──

test("live quotes start before the conditions arrive, and still use them", async () => {
  const previousFetch = globalThis.fetch;
  const previousUrl = process.env.PATHAO_FARE_API;
  process.env.PATHAO_FARE_API = "https://fares.test/estimate";
  let quotes = 0;
  globalThis.fetch = async () => {
    quotes += 1;
    return Response.json({ estimatedFare: 200, currency: "BDT" });
  };

  try {
    const { estimateFaresForRates } = load("lib/fare-providers.ts");
    const card = { baseFare: 50, perKmRate: 20, perMinRate: 2, minimumFare: 60 };
    const rates = [
      ...["go", "moto", "premier", "xl"].map((vehicleType) => ({ ...card, provider: "uber", vehicleType })),
      { ...card, provider: "pathao", vehicleType: "car" },
    ];
    const trip = { distanceKm: 8, durationMin: 25 };
    const context = { weather: { severityBand: "severe", severityScore: 90 }, traffic: null };
    let arrive;
    const pending = estimateFaresForRates(rates, { ...trip, adjustmentContext: new Promise((resolve) => (arrive = resolve)) });

    // Four services with no live price come first and must not hold it back.
    await tick();
    assert.equal(quotes, 1);

    arrive(context);
    const priced = await pending;
    assert.deepEqual(priced.map(({ fareSource }) => fareSource), ["rate_card", "rate_card", "rate_card", "rate_card", "pathao_api"]);
    assert.deepEqual(priced, await estimateFaresForRates(rates, { ...trip, adjustmentContext: context }));
  } finally {
    globalThis.fetch = previousFetch;
    if (previousUrl === undefined) delete process.env.PATHAO_FARE_API;
    else process.env.PATHAO_FARE_API = previousUrl;
  }
});

// ── Repeated lookups ──

test("a loading cache shares a lookup, keeps the answer until it expires, and never keeps a failure", async () => {
  const { createLoadingCache } = load("lib/ttl-cache.ts");
  const cache = createLoadingCache({ ttlMs: 1000, maxEntries: 2 });
  let calls = 0;
  const fetchValue = async () => (await tick(), ++calls);

  assert.deepEqual(await Promise.all([cache.load("a", fetchValue, 0), cache.load("a", fetchValue, 0)]), [1, 1]);
  assert.equal(await cache.load("a", fetchValue, 999), 1);
  assert.equal(await cache.load("a", fetchValue, 1000), 2);

  // An answer of nothing is still an answer.
  let empty = 0;
  const nothing = async () => void empty++;
  await cache.load("none", nothing, 0);
  await cache.load("none", nothing, 0);
  assert.equal(empty, 1);

  const failing = async () => { calls += 1; throw new Error("offline"); };
  await assert.rejects(cache.load("b", failing, 0), /offline/);
  await assert.rejects(cache.load("b", failing, 0), /offline/);
  assert.equal(calls, 4);
  assert.equal(await cache.load("b", fetchValue, 0), 5);
});

test("the vehicle rates are read once for every page that needs them", async () => {
  const queries = [];
  const { getActiveVehicleRates } = load("lib/vehicle-rates.ts", {
    "@/lib/mongodb": async () => {},
    "@/models/VehicleRate": { find: (query) => (queries.push(query), { lean: async () => [{ country: "BD" }, { country: "US" }] }) },
  });

  await Promise.all([getActiveVehicleRates(), getActiveVehicleRates()]);
  assert.equal((await getActiveVehicleRates()).length, 2);
  // Every country's, so each caller must pick its own.
  assert.deepEqual(queries, [{ isActive: true }]);
  assert.match(read("lib/fares.ts"), /rate\.country === country/);
  assert.match(read("lib/plan-selection.ts"), /candidate\.country === country/);
});

test("a Pathao quote is reused for the same trip and vehicle, and a failed one is not", async () => {
  const previousFetch = globalThis.fetch;
  const previousUrl = process.env.PATHAO_FARE_API;
  process.env.PATHAO_FARE_API = "https://fares.test";
  let requests = 0;
  let working = false;
  globalThis.fetch = async () => (requests += 1, working ? Response.json({ estimatedFare: 100 + requests }) : new Response(null, { status: 503 }));

  try {
    const { fetchPathaoFare } = load("lib/fare-providers.ts");
    const trip = { distanceKm: 8, durationMin: 25 };
    await assert.rejects(fetchPathaoFare("car", trip), /503/);
    working = true;
    assert.equal(await fetchPathaoFare("car", trip), 102);
    assert.equal(await fetchPathaoFare("car", trip), 102);
    assert.equal(await fetchPathaoFare("bike", trip), 103);
    assert.equal(await fetchPathaoFare("car", { ...trip, distanceKm: 9 }), 104);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousUrl === undefined) delete process.env.PATHAO_FARE_API;
    else process.env.PATHAO_FARE_API = previousUrl;
  }
});

// ── Saving a plan ──

/** The save endpoint over a stored trip, with the weather and traffic given. */
function savePlan({ weather = null, notify = async () => {} } = {}) {
  const log = [];
  const later = [];
  const route = { routeId: "r1", distanceKm: 8, durationMin: 25, coords: [[1, 2]] };
  const reading = (name, value) => async () => {
    log.push(`${name} asked`);
    await tick();
    log.push(`${name} answered`);
    return value;
  };
  const { POST } = load("app/api/trip-input/select/route.ts", {
    "next/server": { NextResponse: Response, after: (work) => later.push(work) },
    mongoose: { Types: { ObjectId: { isValid: () => true } } },
    "@/lib/auth": { auth: { api: { getSession: async () => ({ user: { id: "owner" } }) } } },
    "@/lib/mongodb": async () => {},
    "@/lib/alerts": { createTripConfirmedAlert: notify },
    "@/lib/fare-trip-context": {
      loadFareTripContext: async () => ({ ok: true, context: {
        trip: {}, selectedRoute: route, country: "US", distanceKm: 8, durationMin: 25,
        passengers: 2, dwellDurationMin: 0, travelDurationMin: 25,
      } }),
      getFareTripWeather: reading("weather", { weather, weatherUnavailable: !weather }),
      getFareTripTraffic: reading("traffic", { traffic: null, trafficUnavailable: true }),
      getFareAdjustmentContext: () => null,
      getLocationLabel: (_place, fallback) => fallback,
    },
    "@/models/VehicleRate": { find: () => ({ lean: async () => ["UK", "US"].map((country) => ({
      _id: `rate-${country}`, country, provider: "uber", vehicleType: "moto", displayName: `Moto ${country}`,
      baseFare: 5, perKmRate: 1, perMinRate: 1, minimumFare: 5, maxPassengers: 4,
    })) }) },
    "@/models/TripHistory": { updateOne: async (...update) => (log.push("saved"), log.update = update, { matchedCount: 1 }) },
    "@/models/Map_route": {},
  });
  const answer = POST(new Request("http://localhost/api", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tripHistoryId: "trip", routeId: "r1", provider: "uber", vehicleType: "moto" }),
  }));
  return { answer, later, log, route };
}

test("saving a plan checks the conditions together, writes once, and notifies afterwards", async () => {
  let notified;
  const { answer, later, log, route } = savePlan({ notify: async (input) => { notified = input; } });
  const response = await answer;

  assert.deepEqual(await response.json(), { success: true, tripHistoryId: "trip" });
  assert.deepEqual([...log], ["weather asked", "traffic asked", "weather answered", "traffic answered", "saved"]);

  const [query, { $set }, options] = log.update;
  assert.deepEqual(query, { _id: "trip", userId: "owner" });
  // The line stays with the route options, so it isn't stored twice.
  assert.deepEqual($set.selectedRoute, { routeId: route.routeId, distanceKm: 8, durationMin: 25 });
  assert.deepEqual([$set.distanceKm, $set.durationMin], [8, 25]);
  assert.equal($set.selectedVehicle.vehicleRateId, "rate-US");
  assert.equal($set.selectionSnapshot.capturedAt, $set.selectedAt);
  assert.equal(options.runValidators, true);

  assert.equal(notified, undefined);
  await later[0]();
  assert.equal(notified.vehicleLabel, "Moto US");
});

test("a failed notification is reported and does not undo the save", async (t) => {
  const reports = t.mock.method(console, "warn", () => {});
  const { answer, later } = savePlan({ notify: async () => { throw new Error("offline"); } });
  assert.equal((await answer).status, 200);
  await later[0]();
  assert.match(String(reports.mock.calls[0].arguments[0]), /save_plan_notification/);
});

test("severe weather still stops a two-wheeler from being saved", async () => {
  const { answer, later, log } = savePlan({ weather: { kind: "current", severityBand: "severe", severityScore: 8 } });
  assert.equal((await answer).status, 422);
  assert.equal(log.includes("saved"), false);
  assert.equal(later.length, 0);
});

// ── Trip summary ──

test("a trip summary leaves the route lines in the database", async () => {
  let fields;
  const { getTripSummary } = load("lib/trip-history.ts", {
    "@/lib/mongodb": async () => {},
    mongoose: { Types: { ObjectId: { isValid: () => true } } },
    "@/models/TripHistory": { findOne: () => ({ select: (value) => ((fields = value), { lean: async () => null }) }) },
  });

  await getTripSummary("user", "trip");
  // The itinerary comes from the selected route's legs, so those stay.
  assert.deepEqual(fields.split(" ").sort(), ["-routeOptions.coords", "-routeOptions.legs", "-routeOptions.line", "-selectedRoute.coords"]);
});

// ── Tabs ──

test("a page's first data is plain JSON, and failing to load it leaves the page to the browser", async (t) => {
  const { loadForPage } = load("lib/page-data.ts");
  const at = new Date("2026-12-29T10:00:00Z");
  assert.deepEqual(await loadForPage("trip-history", async () => ({ at, note: undefined })), { at: at.toISOString() });
  // Not found: the browser asks, and shows its own "not found".
  assert.equal(await loadForPage("trip-summary", async () => null), undefined);

  const reports = t.mock.method(console, "warn", () => {});
  assert.equal(await loadForPage("trip-history", async () => { throw new Error("offline"); }), undefined);
  assert.match(String(reports.mock.calls[0].arguments[0]), /"feature":"trip-history"/);
});

test("the history page loads only the tab it opens on", async () => {
  const loaded = [];
  const open = async (searchParams) => {
    loaded.length = 0;
    const page = load("app/(main)/trip-history/page.tsx", {
      "react/jsx-runtime": { jsx: (_type, props) => props },
      "next/navigation": { redirect: assert.fail },
      "@/components/TripHistoryList": {},
      "@/lib/request-context": { getRequestSession: async () => ({ user: { id: "me" } }) },
      "@/lib/history-plans": { getHistoryPlans: async (userId) => (loaded.push(["plans", userId]), { trips: [] }) },
      "@/lib/trip-history": { getTripHistoryActivityData: async (userId) => (loaded.push(["searches", userId]), { lastSevenDays: [] }) },
    });
    return page.default({ searchParams: Promise.resolve(searchParams) });
  };

  assert.deepEqual(await open({}), { initialPlans: { trips: [] }, initialSearches: undefined });
  assert.deepEqual(loaded, [["plans", "me"]]);
  assert.deepEqual(await open({ view: "searches" }), { initialPlans: undefined, initialSearches: { lastSevenDays: [] } });
  assert.deepEqual(loaded, [["searches", "me"]]);
  await open({ view: "monthly" });
  assert.deepEqual(loaded, []);
});

test("tabs are kept for a short while, and every change to stored trips clears them", () => {
  assert.match(read("next.config.ts"), /staleTimes: \{ dynamic: 30 \}/);
  const changes = {
    "components/map/MapDashboardSection.tsx": 2,
    "components/FareResults.tsx": 1,
    "components/assistant/AssistantCards.tsx": 2,
    "components/assistant/AssistantPanel.tsx": 1,
    "components/saved-trips/SavedTripsManager.tsx": 2,
    "components/reminders/RemindersProvider.tsx": 1,
    "components/country/CountrySwitcher.tsx": 2,
    "app/(main)/profile/profile-form.tsx": 1,
  };
  for (const [file, count] of Object.entries(changes)) {
    assert.equal(read(file).match(/router\.refresh\(\)/g)?.length, count, file);
  }
  // Clearing after moving on would load the new page twice.
  const fares = read("components/FareResults.tsx");
  assert.ok(fares.indexOf("router.refresh()") < fares.indexOf("router.push(`/trip-summary"));
});

// ── Sleeping services ──

test("a sleeping service is visited once, without waiting for it or caring if it fails", async (t) => {
  const visits = [];
  t.mock.method(globalThis, "fetch", async (url) => { visits.push(url); throw new Error("asleep"); });
  const { wakeService } = load("lib/wake-service.ts");
  const minute = 60_000;

  assert.equal(wakeService("https://a.test", 0), undefined);
  wakeService("https://a.test", 9 * minute);
  wakeService("https://b.test", 9 * minute);
  wakeService("https://a.test", 10 * minute);
  await tick();
  assert.deepEqual(visits, ["https://a.test", "https://b.test", "https://a.test"]);
});

test("waking the live cams needs a session", async (t) => {
  const visits = t.mock.method(globalThis, "fetch", async () => new Response());
  let session = null;
  const { POST } = load("app/api/live-cams/wake/route.ts", {
    "next/server": { NextResponse: Response },
    "@/lib/auth": { auth: { api: { getSession: async () => session } } },
  });
  const ask = () => POST(new Request("http://localhost/api", { method: "POST" }));

  assert.equal((await ask()).status, 401);
  assert.equal(visits.mock.callCount(), 0);
  session = { user: { id: "me" } };
  assert.equal((await ask()).status, 200);
  assert.equal(visits.mock.calls[0].arguments[0], load("lib/live-cams.ts").LIVE_CAMS_ORIGIN);
});

// ── Place search ──

test("a place search made a moment ago is not sent again", async (t) => {
  const previousWindow = globalThis.window;
  globalThis.window = { location: { origin: "http://localhost" } };
  t.after(() => { globalThis.window = previousWindow; });
  let failing = false;
  const requests = t.mock.method(globalThis, "fetch", async () =>
    failing ? Response.json({ success: false }, { status: 500 }) : Response.json({ success: true, data: [{ label: "Gulshan" }] }));
  const { searchPlaces, getRecentPlaces } = load("lib/geocode.ts");

  await searchPlaces("Gulsha", "BD");
  await searchPlaces("Gulshan", "BD");
  assert.equal((await searchPlaces("Gulsha ", "BD"))[0].label, "Gulshan");
  assert.equal(requests.mock.callCount(), 2);
  // Another country has other places.
  assert.equal(getRecentPlaces("Gulsha", "US"), undefined);

  failing = true;
  await assert.rejects(searchPlaces("Banani", "BD"));
  assert.equal(getRecentPlaces("Banani", "BD"), undefined);
});

// ── Password reset ──

test("asking for a password reset does not wait for the email", () => {
  assert.match(read("lib/auth.ts"), /sendResetPassword: async[^]*?void sendPasswordResetEmail\([^]*?\)\.catch\(\(\) => \{\}\);\n    \},\n  \},\n  emailVerification/);
});

// ── Photo search ──

test("photo search recovers from a failed model load, and loads it once", async () => {
  const previousUrl = process.env.NEXT_PUBLIC_TM_MODEL_URL;
  process.env.NEXT_PUBLIC_TM_MODEL_URL = "https://models.test/places";
  let loads = 0;
  let broken = true;

  try {
    const { classifyLocationImage, preloadLocationModel } = load("lib/image-classifier.ts", {
      "@teachablemachine/image": {
        load: async () => {
          loads += 1;
          if (broken) throw new Error("offline");
          return { predict: async () => [{ className: "a", probability: 0.1 }, { className: "b", probability: 0.9 }] };
        },
      },
    });

    // Loading ahead stays quiet when it fails, and the next photo tries again.
    preloadLocationModel();
    await tick();
    await assert.rejects(classifyLocationImage({}), /offline/);
    broken = false;
    assert.equal((await classifyLocationImage({}))[0].className, "b");
    assert.equal(loads, 3);

    await classifyLocationImage({});
    assert.equal(loads, 3);
  } finally {
    if (previousUrl === undefined) delete process.env.NEXT_PUBLIC_TM_MODEL_URL;
    else process.env.NEXT_PUBLIC_TM_MODEL_URL = previousUrl;
  }

  assert.match(read("components/map/ImageLocationModal.tsx"), /useEffect\(\(\) => preloadLocationModel\(\), \[\]\)/);
});

// ── Current location and the bell ──

test("the current location fills the field before its address is looked up", () => {
  const form = read("components/map/RouteFinderForm.tsx");
  const filled = form.indexOf("setOrigin(found)");

  assert.ok(filled > 0 && filled < form.indexOf("await reverseGeocode("));
  // The address only renames that same place, never one chosen since.
  assert.match(form, /place === found \? \{ \.\.\.found, label \} : place/);
});

test("focusing the window does not repeat a check that has just run", () => {
  const bell = read("components/notifications/NotificationBell.tsx");

  assert.match(bell, /Date\.now\(\) - lastPolledAt >= FOCUS_POLL_GAP_MS/);
  assert.match(bell, /addEventListener\("focus", pollOnFocus\)/);
  assert.match(bell, /removeEventListener\("focus", pollOnFocus\)/);
});

test("a dismissed notification goes at once, and returns if that fails", () => {
  const bell = read("components/notifications/NotificationBell.tsx");

  assert.match(bell, /shownAlerts = alerts\.filter\(\(alert\) => !pendingIds\.includes\(alert\.id\)\)/);
  assert.match(bell, /alerts=\{shownAlerts\}/);
  // It is only hidden while pending, and only removed once the server agrees.
  assert.match(bell, /finally \{\s*setPendingIds\(\(ids\) => ids\.filter/);
});
