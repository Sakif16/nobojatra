import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createUsageStore, load, requirePackage, root } from "./support/load.mjs";

const compare = load("lib/route-comparison.ts");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

// ── Comparing routes ──

const route = (rank, distanceKm, durationMin, rest = {}) => ({ id: `route-${rank - 1}`, rank, distanceKm, durationMin, ...rest });
const ROUTES = [route(1, 10.4, 20), route(2, 12.4, 18), route(3, 9.9, 25)];
const ranks = (routes) => routes.map(({ rank }) => rank);

test("routes can be sorted, and keep their own numbers", () => {
  assert.deepEqual(ranks(compare.sortRoutes(ROUTES, "suggested")), [1, 2, 3]);
  assert.deepEqual(ranks(compare.sortRoutes(ROUTES, "fastest")), [2, 1, 3]);
  assert.deepEqual(ranks(compare.sortRoutes(ROUTES, "shortest")), [3, 1, 2]);
  assert.deepEqual(compare.sortRoutes(ROUTES, "fastest")[0], ROUTES[1]);

  // Ties stay in the suggested order, and the list passed in is left alone.
  const level = [route(3, 5, 10), route(1, 5, 10), route(2, 5, 10)];
  for (const { value } of compare.ROUTE_SORT_OPTIONS) assert.deepEqual(ranks(compare.sortRoutes(level, value)), [1, 2, 3]);
  assert.deepEqual(ranks(level), [3, 1, 2]);
});

test("each route's difference from the suggested one is stated", () => {
  const describe = (km, min) => compare.describeRouteDifference(route(2, km, min), ROUTES[0]);

  assert.equal(describe(12.4, 21), "2.0 km longer, 1 min more");
  assert.equal(describe(9.9, 17), "0.5 km shorter, 3 min less");
  assert.equal(describe(10.4, 25), "Same distance, 5 min more");
  assert.equal(describe(10.5, 20), "0.1 km longer, same time");
  assert.equal(describe(10.4, 20), "Same distance and time as suggested");
  assert.equal(compare.describeRouteDifference(ROUTES[0], ROUTES[0]), null);
  // 0.3 - 0.1 is 0.19999999999999998.
  assert.equal(compare.describeRouteDifference(route(2, 0.3, 5), route(1, 0.1, 5)), "0.2 km longer, same time");
});

// ── What is said about tolls ──

test("tolls are described only when they are known", () => {
  assert.equal(compare.getTollLabel({ tollShare: 0.83 }), "Includes tolls");
  assert.equal(compare.getTollLabel({ tollShare: 0.0001 }), "Includes tolls");
  assert.equal(compare.getTollLabel({ tollShare: 0 }), "No tolls found");
  for (const tollShare of [undefined, null, Number.NaN, "0", Infinity]) {
    assert.equal(compare.getTollLabel({ tollShare }), null);
    assert.equal(compare.hasTolls({ tollShare }), null);
  }

  assert.match(compare.TOLL_NOTE, /may be incomplete/);
  assert.match(compare.TOLL_NOTE, /congestion or clean-air charges/);
  assert.match(compare.TOLL_NOTE, /Fare estimates may not include tolls, and a driver may take another route/);
});

test("when tolls couldn't be avoided, or aren't known, it says so", () => {
  const describe = (shares, avoid = true) => compare.describeTollResult(shares.map((tollShare) => ({ tollShare })), avoid);

  assert.equal(describe([0.4]), "We couldn't find a route without tolls.");
  assert.equal(describe([0.4, 0.1]), "We couldn't find a route without tolls.");
  assert.equal(describe([0, 0]), null);
  // Each route's own label says which one has them.
  assert.equal(describe([0, 0.4]), null);
  for (const unknown of [[undefined], [0, undefined], [0.4, undefined]]) {
    assert.match(describe(unknown), /wasn't available for every route/);
  }
  assert.equal(describe([]), null);
  // Nothing to report unless tolls were to be avoided.
  assert.equal(describe([0.4], false), null);
  assert.equal(describe([undefined], false), null);
});

test("a long way round to avoid tolls gets a warning", () => {
  // The real answers, on 2026-11-29.
  const statenIsland = [{ lat: 40.6437, lng: -74.0776 }, { lat: 40.6221, lng: -74.0299 }];
  const dartford = [{ lat: 51.4462, lng: 0.2181 }, { lat: 51.4787, lng: 0.3256 }];
  const newJersey = [{ lat: 40.7357, lng: -74.1724 }, { lat: 40.27, lng: -74.4057 }];
  const warn = (distanceKm, places, avoid = true) => compare.describeTollDetour({ distanceKm }, places, avoid);

  assert.match(warn(527.1, statenIsland), /^This route is 527\.1 km, but the straight-line distance is about 5 km\./);
  assert.match(warn(527.1, statenIsland), /fares would be for the whole route.*Turn off “Avoid tolls”/);
  assert.match(warn(44.9, dartford), /about 8 km/);

  // The usual routes, and a sensible way round.
  assert.equal(warn(10.8, statenIsland), null);
  assert.equal(warn(14.8, dartford), null);
  assert.equal(warn(69, newJersey), null);
  // Not avoiding tolls, so they didn't cause it.
  assert.equal(warn(527.1, statenIsland, false), null);
  assert.equal(warn(527.1, [], true), null);

  // Both limits have to be met.
  const oneKm = [{ lat: 51.5, lng: 0 }, { lat: 51.509, lng: 0 }];
  assert.equal(warn(9, oneKm), null);
  assert.match(warn(12, oneKm), /about 1 km/);
  assert.match(warn(12, [{ lat: 51.5, lng: 0 }, { lat: 51.505, lng: 0 }]), /less than 1 km/);

  // Stops count, so a trip that goes out and back isn't a detour.
  const roundTrip = [newJersey[0], newJersey[1], newJersey[0]];
  assert.equal(warn(150, roundTrip), null);
  assert.match(warn(400, roundTrip), /long detour/);
});

// ── The request to the route service ──

const feature = (extras, rest = {}) => ({
  geometry: { coordinates: rest.coordinates ?? [[-74.17, 40.73], [-74.3, 40.5], [-74.4, 40.27]] },
  properties: {
    summary: { distance: rest.distance ?? 76_300, duration: rest.duration ?? 3660 },
    segments: [{ distance: rest.distance ?? 76_300, duration: rest.duration ?? 3660, steps: [] }],
    way_points: [0, 2],
    ...(extras === undefined ? {} : { extras }),
  },
});
const summary = (...entries) => ({ tollways: { summary: entries.map(([value, amount]) => ({ value, distance: 1, amount })) } });
const found = (...features) => ({ ok: true, json: async () => ({ features }) });
const refused = (status, code, message) => ({ ok: false, status, text: async () => JSON.stringify({ error: { code, message } }) });

async function search(answers, options, { stops = [] } = {}) {
  const previous = { key: process.env.ORS_API_KEY, fetch: globalThis.fetch };
  const bodies = [];
  process.env.ORS_API_KEY = "test-key";
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    const answer = answers[bodies.length - 1];
    if (answer instanceof Error) throw answer;
    return answer;
  };

  try {
    const { fetchRouteSuggestions } = load("lib/route-service.ts");
    return await fetchRouteSuggestions({ lat: 40.73, lng: -74.17 }, { lat: 40.27, lng: -74.4 }, stops, options).then(
      (routes) => ({ routes, bodies }),
      (error) => ({ error, bodies }),
    );
  } finally {
    globalThis.fetch = previous.fetch;
    if (previous.key === undefined) delete process.env.ORS_API_KEY;
    else process.env.ORS_API_KEY = previous.key;
  }
}

test("toll options are sent only when asked for", async () => {
  const body = async (options, rest) => (await search([found(feature())], options, rest)).bodies[0];

  for (const plain of [await body(undefined), await body({}), await body({ avoidTolls: false, includeTolls: false })]) {
    assert.equal("options" in plain, false);
    assert.equal("extra_info" in plain, false);
    assert.ok(plain.alternative_routes);
  }

  const info = await body({ includeTolls: true });
  assert.deepEqual(info.extra_info, ["tollways"]);
  assert.equal("options" in info, false);

  const avoid = await body({ avoidTolls: true, includeTolls: true });
  assert.deepEqual(avoid.options, { avoid_features: ["tollways"] });
  assert.deepEqual(avoid.extra_info, ["tollways"]);
  assert.ok(avoid.alternative_routes);

  const withStop = await body({ avoidTolls: true, includeTolls: true }, { stops: [{ lat: 40.5, lng: -74.3, dwellMinutes: 5 }] });
  assert.deepEqual(withStop.options, { avoid_features: ["tollways"] });
  assert.deepEqual(withStop.extra_info, ["tollways"]);
  assert.equal(withStop.coordinates.length, 3);
  assert.equal("alternative_routes" in withStop, false);
});

test("a retry without alternatives still avoids tolls", async () => {
  const tooLong = refused(400, 2004, "Not for use with the alternative Routes algorithm.");
  const { routes, bodies } = await search([tooLong, found(feature(summary([0, 100])))], { avoidTolls: true, includeTolls: true });

  assert.equal(bodies.length, 2);
  assert.ok(bodies[0].alternative_routes);
  const { alternative_routes: dropped, ...rest } = bodies[0];
  assert.ok(dropped);
  assert.deepEqual(bodies[1], rest);
  assert.deepEqual(bodies[1].options, { avoid_features: ["tollways"] });
  assert.equal(routes[0].tollShare, 0);
});

test("when alternatives take too long, it asks for one route", async () => {
  const slow = new DOMException("signal timed out", "TimeoutError");
  const single = found(feature(summary([0, 100]), { distance: 527_100 }));
  const options = { avoidTolls: true, includeTolls: true };
  // Avoiding tolls, not avoiding them, and Bangladesh, which asks for neither.
  const searches = [options, { includeTolls: true }, {}];
  const timeouts = [];
  const original = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => timeouts.push(ms) && original.call(AbortSignal, ms);

  try {
    for (const asked of searches) {
      timeouts.length = 0;
      const { routes, bodies } = await search([slow, single], asked);
      assert.equal(routes[0].distanceKm, 527.1);
      assert.equal(bodies.length, 2);
      // The second request is the same, toll options and all, for one route.
      const { alternative_routes: dropped, ...rest } = bodies[0];
      assert.ok(dropped);
      assert.deepEqual(bodies[1], rest);
      assert.equal("options" in bodies[1], asked.avoidTolls === true);
      assert.deepEqual(timeouts, [10_000, 12_000]);

      // An answer in time is used as it is.
      const inTime = await search([single, single], asked);
      assert.equal(inTime.bodies.length, 1);

      // A search that already asked for one route isn't asked again.
      timeouts.length = 0;
      const withStop = await search([slow, single], asked, { stops: [{ lat: 40.5, lng: -74.3, dwellMinutes: 5 }] });
      assert.equal(withStop.bodies.length, 1);
      assert.equal(withStop.error.userMessage, "Routing service is temporarily unavailable.");
      assert.deepEqual(timeouts, [12_000]);
    }
  } finally {
    AbortSignal.timeout = original;
  }

  // The time can also run out after the answer starts, while it is being
  // read. That used to escape as an unknown error, with no second try.
  const cutOff = (ok) => ({ ok, status: ok ? 200 : 500, json: async () => { throw slow; }, text: async () => { throw slow; } });
  const garbled = { ok: true, json: async () => { throw new SyntaxError("not JSON"); } };
  for (const asked of searches) {
    for (const ok of [true, false]) {
      const { routes, bodies } = await search([cutOff(ok), single], asked);
      assert.equal(bodies.length, 2);
      assert.equal(routes[0].distanceKm, 527.1);
    }

    // Only taking too long is worth another try, not an answer that can't be
    // read for another reason, or any other failure.
    for (const failure of [garbled, new TypeError("fetch failed"), refused(403, 1, "Denied"), refused(429, 1, "Slow down"), refused(500, 1, "Down")]) {
      assert.equal((await search([failure, single], asked)).bodies.length, 1);
    }

    // And only one more, with an error that says what happened.
    for (const last of [slow, cutOff(true)]) {
      const twice = await search([slow, last, single], asked);
      assert.equal(twice.bodies.length, 2);
      assert.equal(twice.error.statusCode, 503);
      assert.equal(twice.error.userMessage, "Routing service is temporarily unavailable.");
    }
  }
});

test("a second request counts towards the daily limit, and isn't made past it", async () => {
  const slow = new DOMException("signal timed out", "TimeoutError");
  const previous = { key: process.env.ORS_API_KEY, fetch: globalThis.fetch, budget: process.env.DEMO_BUDGET_OPENROUTESERVICE };
  const run = async (limit) => {
    const store = createUsageStore();
    let requests = 0;
    process.env.ORS_API_KEY = "test-key";
    process.env.DEMO_BUDGET_OPENROUTESERVICE = String(limit);
    globalThis.fetch = async () => {
      requests += 1;
      if (requests === 1) throw slow;
      return found(feature());
    };
    const { fetchRouteSuggestions } = load("lib/route-service.ts", {
      "@/lib/provider-budget": load("lib/provider-budget.ts", { "@/lib/mongodb": async () => {}, "@/models/ProviderUsage": store }),
    });
    const outcome = await fetchRouteSuggestions({ lat: 40.73, lng: -74.17 }, { lat: 40.27, lng: -74.4 })
      .then((routes) => ({ routes }), (error) => ({ error }));
    return { ...outcome, requests, counted: [...store.counts.values()] };
  };

  try {
    const within = await run(5);
    assert.deepEqual([within.requests, within.counted, within.routes.length], [2, [2], 1]);

    const spent = await run(1);
    assert.equal(spent.requests, 1);
    assert.equal(spent.error.statusCode, 429);
    assert.match(spent.error.userMessage, /today's limit for route searches/);
  } finally {
    globalThis.fetch = previous.fetch;
    for (const [name, value] of [["ORS_API_KEY", previous.key], ["DEMO_BUDGET_OPENROUTESERVICE", previous.budget]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("a route's toll share is kept only when the whole route is covered", async () => {
  const share = async (extras) => (await search([found(feature(extras))], { includeTolls: true })).routes[0].tollShare;

  assert.equal(await share(summary([1, 82.85], [0, 17.15])), 0.8285);
  assert.equal(await share(summary([0, 100])), 0);
  assert.equal(await share(summary([1, 100])), 1);
  // Any kind of toll counts, and the percentages are rounded.
  assert.equal(await share(summary([1, 20], [3, 30], [0, 50])), 0.5);
  assert.equal(await share(summary([0, 99.99])), 0);

  for (const missing of [
    undefined, null, {}, { tollways: {} }, { tollways: { summary: "none" } }, summary(),
    // Only part of the route: the rest could have the tolls.
    summary([0, 60]), summary([1, 20]), summary([0, 150]),
    summary([0, Number.NaN]), summary([null, 100]), summary(["0", 100]), summary([0, -100]), summary([0, 200], [1, -100]),
    { tollways: { summary: [null] } },
  ]) {
    const { routes } = await search([found(feature(missing))], { includeTolls: true });
    assert.equal("tollShare" in routes[0], false, JSON.stringify(missing));
  }
});

test("a toll route and a toll-free one are both kept, however alike", async () => {
  const near = { coordinates: [[-74.1701, 40.7301], [-74.3001, 40.5001], [-74.4001, 40.2701]], distance: 76_400 };

  const alike = await search([found(feature(summary([1, 80], [0, 20])), feature(summary([1, 79], [0, 21]), near))], { includeTolls: true });
  assert.equal(alike.routes.length, 1);

  const choice = await search([found(feature(summary([1, 80], [0, 20])), feature(summary([0, 100]), near))], { includeTolls: true });
  assert.deepEqual(choice.routes.map(({ tollShare }) => tollShare), [0.8, 0]);
});

test("when there is no way through, it suggests allowing tolls", async () => {
  const noRoute = refused(404, 2009, "Route could not be found.");
  const message = async (answer, options) => (await search([answer], options)).error.userMessage;

  assert.match(await message(noRoute, { avoidTolls: true }), /^No drivable route was found.*Try turning off “Avoid tolls”\.$/);
  assert.equal(await message(noRoute, {}), "No drivable route was found between these places.");
  // Tolls have nothing to do with these.
  for (const other of [
    refused(403, 1, "Access denied"),
    refused(429, 1, "Slow down"),
    refused(404, 2010, "Could not find routable point within a radius of 350.0 meters of specified coordinate 1: 0 0."),
    { ok: false, status: 404, text: async () => "<html>404</html>" },
  ]) {
    assert.doesNotMatch(await message(other, { avoidTolls: true }), /Avoid tolls/);
  }
});

// ── Validation, in each country ──

const PLACES = {
  BD: [{ label: "A", lat: 23.75, lng: 90.38 }, { label: "B", lat: 23.79, lng: 90.41 }],
  UK: [{ label: "A", lat: 51.53, lng: -0.12 }, { label: "B", lat: 51.5, lng: -0.02 }],
  US: [{ label: "A", lat: 40.73, lng: -74.17 }, { label: "B", lat: 40.27, lng: -74.4 }],
};

function validate(country, avoidTolls) {
  const { validateTripInput } = load("lib/trip-input.ts");
  const [origin, destination] = PLACES[country];
  return validateTripInput(
    { origin, destination, passengerCount: 1, departureMode: "now", ...(avoidTolls === undefined ? {} : { avoidTolls }) },
    new Date(), country, () => "UTC",
  );
}

test("avoiding tolls is allowed in the UK and US, and ignored in Bangladesh", () => {
  for (const country of ["UK", "US"]) {
    assert.equal(validate(country, true).data.avoidTolls, true);
    for (const off of [false, undefined, null]) assert.equal(validate(country, off).data.avoidTolls, false);
    // Reading "false" as a yes would plan a different trip.
    for (const odd of ["true", "false", 1, 0, {}, []]) {
      const result = validate(country, odd);
      assert.equal(result.success, false, JSON.stringify(odd));
      assert.match(result.errors.avoidTolls, /on or off/);
    }
  }
  for (const any of [true, false, undefined, "true", 1]) {
    assert.equal(validate("BD", any).data.avoidTolls, false);
  }

  // Wherever validation errors are shown, this one is too.
  for (const file of ["app/api/saved-trips/route.ts", "app/api/saved-trips/[savedTripId]/route.ts", "components/map/MapDashboardSection.tsx"]) {
    assert.match(read(file), /errors\.avoidTolls \?\?/, file);
  }
});

// ── The endpoint ──

function routesEndpoint() {
  const state = { country: "US", asked: [], saved: [] };
  const { POST } = load("app/api/trip-input/routes/route.ts", {
    "@/lib/route-service": {
      RouteServiceError: class RouteServiceError extends Error {},
      fetchRouteSuggestions: async (_origin, _destination, _stops, options) => {
        state.asked.push(options);
        return [{ ...route(1, 76, 61), coords: [], legs: [], ...(options.includeTolls ? { tollShare: options.avoidTolls ? 0 : 0.83 } : {}) }];
      },
    },
    "@/lib/auth": { auth: { api: { getSession: async () => ({ user: { id: "user" } }) } } },
    "@/lib/user-country": { getUserCountry: async () => state.country },
    "@/lib/trip-time-zone": { resolveTripTimeZone: () => "UTC" },
    "@/lib/trip-history": { createTripHistoryRecord: async (input) => state.saved.push(structuredClone(input)) && "history" },
    "next/server": { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200, headers: new Headers(init.headers) }) } },
  });
  const post = (avoidTolls) => {
    const [origin, destination] = PLACES[state.country];
    return POST({ headers: new Headers(), json: async () => ({ origin, destination, passengerCount: 1, departureMode: "now", avoidTolls }) });
  };
  return { state, post };
}

test("a cached toll route is never given to someone avoiding tolls", async () => {
  const { state, post } = routesEndpoint();
  const cache = (response) => response.headers.get("X-Route-Cache");
  const share = (response) => response.body.data.routes[0].tollShare;

  const tolls = await post(false);
  const avoiding = await post(true);
  assert.deepEqual([cache(tolls), cache(avoiding)], ["MISS", "MISS"]);
  assert.deepEqual([share(tolls), share(avoiding)], [0.83, 0]);
  assert.deepEqual(state.asked, [{ avoidTolls: false, includeTolls: true }, { avoidTolls: true, includeTolls: true }]);

  // Each is then answered from its own entry, with its own tolls.
  const again = [await post(true), await post(false), await post(undefined)];
  assert.deepEqual(again.map(cache), ["HIT", "HIT", "HIT"]);
  assert.deepEqual(again.map(share), [0, 0.83, 0.83]);
  assert.equal(state.asked.length, 2);

  // The choice and the tolls are both stored, from the cache too.
  assert.deepEqual(state.saved.map(({ trip }) => trip.avoidTolls), [false, true, true, false, false]);
  assert.equal(state.saved[2].routes[0].tollShare, 0);
});

test("Bangladesh searches ask nothing about tolls", async () => {
  const { state, post } = routesEndpoint();
  state.country = "BD";
  const response = await post(true);

  assert.equal(response.status, 200);
  assert.deepEqual(state.asked, [{ avoidTolls: false, includeTolls: false }]);
  assert.equal("tollShare" in response.body.data.routes[0], false);
  assert.equal(state.saved[0].trip.avoidTolls, false);

  state.country = "UK";
  await post(true);
  assert.deepEqual(state.asked.at(-1), { avoidTolls: true, includeTolls: true });
});

// ── Stored trips, old and new ──

test("stored trips keep the choice and tolls, and old ones claim neither", async () => {
  const tripId = "507f1f77bcf86cd799439011";
  const stored = (rest = {}, routeRest = {}) => ({
    country: "US", timeZone: "America/New_York", origin: PLACES.US[0], destination: PLACES.US[1],
    routeOptions: [{ routeId: "route-0", rank: 1, distanceKm: 76, durationMin: 61, coords: [[40.7, -74.1], [40.2, -74.4]], legs: [], ...routeRest }],
    ...rest,
  });
  const restore = (record) => load("lib/planner-restore.ts", {
    mongoose: requirePackage("mongoose"),
    "@/lib/mongodb": async () => {},
    "@/models/TripHistory": { findOne: () => { const q = { select: () => q, lean: async () => record }; return q; } },
    "@/lib/fare-trip-context": { normalizeRouteCoords: (coords) => coords, normalizeRouteLegs: (legs) => legs },
  });

  const kept = stored({ avoidTolls: true }, { tollShare: 0 });
  const trip = await restore(kept).getPlannerTrip("user", tripId, "route-0");
  assert.equal(trip.values.avoidTolls, true);
  assert.equal(trip.routes[0].tollShare, 0);
  assert.equal((await restore(kept).getPlannerTripValues("user", tripId)).values.avoidTolls, true);

  const old = await restore(stored()).getPlannerTrip("user", tripId, "route-0");
  assert.equal(old.values.avoidTolls, false);
  assert.equal("tollShare" in old.routes[0], false);
  assert.equal(compare.getTollLabel(old.routes[0]), null);
  assert.equal((await restore(stored()).getPlannerTripValues("user", tripId)).values.avoidTolls, false);
  for (const tollShare of [null, "0", Number.NaN]) {
    assert.equal("tollShare" in (await restore(stored({}, { tollShare })).getPlannerTrip("user", tripId, "route-0")).routes[0], false);
  }
});

test("a trip record stores the choice and each route's tolls", async () => {
  let created;
  const { createTripHistoryRecord } = load("lib/trip-history.ts", {
    mongoose: requirePackage("mongoose"),
    "@/lib/mongodb": async () => {},
    "@/models/TripHistory": { create: async (record) => { created = record; return { _id: "id" }; } },
  });
  const trip = { origin: PLACES.US[0], destination: PLACES.US[1], stops: [], passengerCount: 1, avoidTolls: true, departureMode: "now", timeZone: "UTC" };
  const routes = [{ ...route(1, 76, 61), coords: [], legs: [], tollShare: 0 }, { ...route(2, 80, 70), coords: [], legs: [] }];

  await createTripHistoryRecord({ userId: "user", trip, routes, country: "US" });
  assert.equal(created.avoidTolls, true);
  // 0 is an answer, and is kept. No answer is left out.
  assert.equal(created.routeOptions[0].tollShare, 0);
  assert.equal(created.selectedRoute.tollShare, 0);
  assert.equal("tollShare" in created.routeOptions[1], false);

  // The schemas keep them, and don't turn "not known" into 0.
  const mongoose = requirePackage("mongoose");
  const { COUNTRY_OPTIONS, DEFAULT_COUNTRY } = load("lib/country-config.ts");
  const models = { mongoose: { ...mongoose, Schema: mongoose.Schema, models: {}, model: (_name, schema) => schema }, "@/lib/country-config": { COUNTRY_OPTIONS, DEFAULT_COUNTRY } };
  const history = load("models/TripHistory.ts", models).default;
  const snapshot = history.path("routeOptions").schema.path("tollShare");
  assert.equal(snapshot.options.default, undefined);
  assert.deepEqual([snapshot.options.min, snapshot.options.max], [0, 1]);
  assert.equal(history.path("avoidTolls").options.default, false);
  assert.equal(load("models/SavedTrip.ts", models).default.path("avoidTolls").options.default, false);
});

test("Plan again keeps the most recent choice", async () => {
  const at = (avoidTolls, createdAt) => ({ country: "US", origin: PLACES.US[0], destination: PLACES.US[1], passengerCount: 1, createdAt, ...(avoidTolls === undefined ? {} : { avoidTolls }) });
  const frequent = async (records) => {
    const query = { select: (fields) => { assert.match(fields, /avoidTolls/); return query; }, sort: () => query, limit: () => query, lean: async () => records };
    const { getFrequentTrips } = load("lib/trip-history.ts", {
      mongoose: requirePackage("mongoose"),
      "@/lib/mongodb": async () => {},
      "@/models/TripHistory": { find: () => query },
    });
    return (await getFrequentTrips("user", { country: "US" }))[0].avoidTolls;
  };

  assert.equal(await frequent([at(true), at(false)]), true);
  assert.equal(await frequent([at(false), at(true)]), false);
  assert.equal(await frequent([at(undefined), at(undefined)]), false);
  assert.match(read("components/home/PlanAgainCards.tsx"), /avoidTolls: trip\.avoidTolls/);
});

test("using or editing a saved trip doesn't change its choice", () => {
  const { serializeSavedTrip } = load("lib/saved-trips.ts", {
    mongoose: requirePackage("mongoose"), "@/lib/mongodb": async () => {}, "@/models/SavedTrip": {}, "@/lib/reminder-sync": {},
  });
  const saved = (rest) => serializeSavedTrip({ _id: "1", name: "Trip", country: "US", origin: PLACES.US[0], destination: PLACES.US[1], ...rest });
  assert.equal(saved({ avoidTolls: true }).avoidTolls, true);
  for (const avoidTolls of [undefined, null, false, "true"]) assert.equal(saved({ avoidTolls }).avoidTolls, false);

  assert.match(read("app/(main)/page.tsx"), /avoidTolls: savedTrip\.avoidTolls/);
  assert.match(read("components/saved-trips/SavedTripForm.tsx"), /useState\(initialTrip\?\.avoidTolls \?\? false\)/);
  const patch = read("app/api/saved-trips/[savedTripId]/route.ts");
  // Changing only this counts as a change, and changing anything else keeps it.
  assert.match(patch, /const TRIP_FIELDS = \[[^\]]*"avoidTolls"\]/);
  assert.match(patch, /avoidTolls: body\.avoidTolls \?\? existing\.avoidTolls/);
});

// ── The screens ──

test("the choice is offered only where there is toll information", () => {
  const { hasTollInfo } = load("lib/country-config.ts");
  assert.deepEqual(["BD", "UK", "US", "??"].map(hasTollInfo), [false, true, true, false]);

  const planner = read("components/map/RouteFinderForm.tsx");
  assert.match(planner, /\{canAvoidTolls && <AvoidTollsField/);
  // Changing it clears routes that were found without it.
  assert.match(planner, /const inputs = \[[^\]]*avoidTolls[^\]]*\]/);
  assert.match(planner, /\}, \[origin, destination, stops, passengers, avoidTolls, mode, scheduledTime\]\)/);
  assert.match(read("components/saved-trips/SavedTripForm.tsx"), /\{hasTollInfo\(country\) && <AvoidTollsField/);
  assert.match(read("components/map/AvoidTollsField.tsx"), /<label[\s\S]*Avoid tolls[\s\S]*type="checkbox"/);
});

test("routes are compared without asking for more traffic", () => {
  const results = read("components/map/RouteResults.tsx");
  assert.match(results, /const canCompare = !isMultiStop && routes\.length > 1/);
  assert.match(results, /sortRoutes\(routes, sort\)\.map/);
  assert.match(results, /Uses estimated times, without live traffic\./);
  assert.doesNotMatch(read("lib/route-comparison.ts"), /fetch\(|fetchTripTraffic|server-only/);

  // A search can ask for one route, so one isn't all there is.
  assert.match(results, /Only one route is shown for this trip\./);
  assert.doesNotMatch(results, /distinct route found/);

  // The warning goes above the routes, and fares mention tolls too.
  assert.ok(results.indexOf("{detourWarning}") < results.indexOf("sortRoutes(routes, sort).map"));
  assert.match(read("components/FareResults.tsx"), /hasTolls\(trip\) && [\s\S]{0,260}This route includes tolls\. Fare estimates may not include them/);
  assert.match(read("app/api/fares/route.ts"), /typeof selectedRoute\.tollShare === "number"/);
});
