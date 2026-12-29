import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createUsageStore, load, root } from "./support/load.mjs";

const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

const feature = (name, rest = {}, coordinates = [90.38, 23.75]) => ({
  geometry: { coordinates },
  properties: { gid: name, name, label: `${name}, Dhaka, Bangladesh`, ...rest },
});
const answer = (features) => ({ ok: true, status: 200, json: async () => ({ features }) });

/** Runs a search against scripted answers, and records what was asked. */
async function suggest(query, country, respond, { key = "secret-key", store } = {}) {
  const previous = { key: process.env.ORS_API_KEY, fetch: globalThis.fetch };
  const requests = [];
  if (key) process.env.ORS_API_KEY = key;
  else delete process.env.ORS_API_KEY;
  globalThis.fetch = async (url, init) => {
    requests.push({ url: new URL(url), headers: init.headers });
    return respond(new URL(url));
  };

  try {
    const mocks = store
      ? {
          "@/lib/provider-budget": load("lib/provider-budget.ts", {
            "@/lib/mongodb": async () => {},
            "@/models/ProviderUsage": store,
          }),
        }
      : {};
    const suggestions = load("lib/place-suggestions.ts", mocks);
    const outcome = await suggestions.fetchPlaceSuggestions(query, country, new AbortController().signal).then(
      (places) => ({ places }),
      (error) => ({ error, known: error instanceof suggestions.PlaceSuggestionError }),
    );
    return { ...outcome, requests };
  } finally {
    globalThis.fetch = previous.fetch;
    if (previous.key === undefined) delete process.env.ORS_API_KEY;
    else process.env.ORS_API_KEY = previous.key;
  }
}

test("a search asks for areas and for everything, in the country, with the key in a header", async () => {
  const store = createUsageStore();
  const { requests } = await suggest("Kings Cross", "UK", () => answer([]), { store });

  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map(({ url }) => url.searchParams.get("layers")), ["coarse", null]);
  for (const { url, headers } of requests) {
    assert.equal(url.origin + url.pathname, "https://api.heigit.org/pelias/v1/autocomplete");
    assert.equal(url.searchParams.get("text"), "Kings Cross");
    assert.equal(url.searchParams.get("boundary.country"), "GB");
    assert.equal(headers.Authorization, "secret-key");
    assert.doesNotMatch(url.href, /secret-key/);
  }
  // Both calls count against the daily budget.
  assert.deepEqual([...store.counts.values()], [2]);
});

test("only Bangladesh searches favour a city", async () => {
  for (const [country, lat, lng] of [["BD", "23.8103", "90.4125"], ["UK", null, null], ["US", null, null]]) {
    const { requests } = await suggest("Uttara", country, () => answer([]));

    assert.equal(requests.length, 2);
    for (const { url } of requests) {
      assert.equal(url.searchParams.get("focus.point.lat"), lat);
      assert.equal(url.searchParams.get("focus.point.lon"), lng);
    }
  }
});

test("the area someone typed comes before the places in it", async () => {
  const { places } = await suggest("dhanm", "BD", (url) =>
    answer(url.searchParams.get("layers")
      ? [feature("West Dhanmondi"), feature("Dhanmondi")]
      : [feature("Dhanmondi Lake"), feature("Dhanmondi")]));

  assert.deepEqual(places.map(({ label }) => label.split(",")[0]), ["Dhanmondi", "Dhanmondi Lake", "West Dhanmondi"]);
  assert.deepEqual(Object.keys(places[0]), ["id", "label", "lat", "lng"]);
  assert.deepEqual([places[0].lat, places[0].lng], [23.75, 90.38]);
});

test("accents don't hide an area, and Bangla vowel signs still count", async () => {
  const areas = (names) => (url) => answer(url.searchParams.get("layers") ? names.map((name) => feature(name)) : [feature("Shop")]);

  const agrabad = await suggest("Agrabad", "BD", areas(["Agrābād"]));
  assert.match(agrabad.places[0].label, /^Agrābād/);

  // Without its vowel signs, মিরপুর would read the same as মরপর.
  const mirpur = await suggest("মরপর", "BD", areas(["মিরপুর"]));
  assert.match(mirpur.places[0].label, /^Shop/);
});

test("Bangladesh divisions are spelled out, and US state codes are kept", async () => {
  const sylhet = await suggest("Zinda", "BD", () =>
    answer([feature("Zindabazar", { label: "Zindabazar, SY, Bangladesh", region: "Sylhet", region_a: "SY" })]));
  assert.equal(sylhet.places[0].label, "Zindabazar, Sylhet, Bangladesh");

  const seattle = await suggest("Pike", "US", () =>
    answer([feature("Pike Place", { label: "Pike Place, Seattle, WA, USA", region: "Washington", region_a: "WA" }, [-122.34, 47.61])]));
  assert.equal(seattle.places[0].label, "Pike Place, Seattle, WA, USA");
});

test("unusable, repeated and out-of-area results are dropped, and the list stays short", async () => {
  const { places } = await suggest("place", "BD", (url) =>
    answer(url.searchParams.get("layers")
      ? []
      : [
          feature("Place in London", {}, [-0.12, 51.5]),
          feature("No position", {}, null),
          { properties: { label: "No geometry" } },
          { geometry: { coordinates: [90.4, 23.8] }, properties: {} },
          ...Array.from({ length: 12 }, (_, index) => feature(`Place ${Math.floor(index / 1.2)}`)),
        ]));

  assert.equal(places.length, 8);
  assert.equal(new Set(places.map(({ label }) => label)).size, 8);
  assert.ok(places.every(({ label }) => /^Place \d/.test(label)));
});

test("failures say what went wrong without passing on the provider's text", async () => {
  const failing = (status) => () => ({ ok: false, status, text: async () => "provider detail" });
  const cases = [
    [failing(429), 429, /busy/],
    [failing(403), 502, /temporarily unavailable/],
    [failing(410), 502, /temporarily unavailable/],
    [() => { throw new Error("network down"); }, 502, /did not respond/],
    [() => ({ ok: true, json: async () => ({ error: "odd" }) }), 502, /temporarily unavailable/],
    [() => ({ ok: true, json: async () => { throw new SyntaxError("not JSON"); } }), 502, /temporarily unavailable/],
  ];

  for (const [respond, status, message] of cases) {
    const { error, known } = await suggest("Dhanmondi", "BD", respond);
    assert.equal(known, true);
    assert.equal(error.statusCode, status);
    assert.match(error.userMessage, message);
    assert.doesNotMatch(error.userMessage, /provider detail/);
  }

  const unset = await suggest("Dhanmondi", "BD", () => answer([]), { key: null });
  assert.equal(unset.known, true);
  assert.equal(unset.requests.length, 0);
});

test("once the daily budget is spent, nothing more is asked", async () => {
  const previous = process.env.DEMO_BUDGET_HEIGIT_GEOCODING;
  process.env.DEMO_BUDGET_HEIGIT_GEOCODING = "3";

  try {
    const store = createUsageStore();
    assert.equal((await suggest("one", "BD", () => answer([]), { store })).requests.length, 2);

    const refused = await suggest("two", "BD", () => answer([]), { store });
    assert.equal(refused.requests.length, 0);
    assert.equal(refused.error.statusCode, 429);
    assert.match(refused.error.userMessage, /today's limit for place search/);
  } finally {
    if (previous === undefined) delete process.env.DEMO_BUDGET_HEIGIT_GEOCODING;
    else process.env.DEMO_BUDGET_HEIGIT_GEOCODING = previous;
  }
});

test("the server stays under the provider's 100 calls a minute", async () => {
  const previous = { key: process.env.ORS_API_KEY, fetch: globalThis.fetch };
  let calls = 0;
  process.env.ORS_API_KEY = "test-key";
  globalThis.fetch = async () => {
    calls += 1;
    return answer([]);
  };

  try {
    const { fetchPlaceSuggestions } = load("lib/place-suggestions.ts");
    const outcomes = await Promise.allSettled(Array.from({ length: 60 }, (_, index) => fetchPlaceSuggestions(`place ${index}`, "BD", new AbortController().signal)));

    assert.ok(calls <= 100);
    const refused = outcomes.filter(({ status }) => status === "rejected");
    assert.equal(refused.length, 15);
    assert.equal(refused[0].reason.statusCode, 429);
    assert.ok(refused[0].reason.retryAfter > 0);
  } finally {
    globalThis.fetch = previous.fetch;
    if (previous.key === undefined) delete process.env.ORS_API_KEY;
    else process.env.ORS_API_KEY = previous.key;
  }
});

test("Nominatim never answers search-as-you-type", () => {
  const endpoint = read("app/api/trip-input/autocomplete/route.ts");
  assert.doesNotMatch(endpoint, /@\/lib\/nominatim/);
  assert.match(endpoint, /fetchPlaceSuggestions\(query, country, signal\)/);
  assert.doesNotMatch(read("lib/place-suggestions.ts"), /@\/lib\/nominatim/);

  // The search box uses that endpoint, and only the assistant uses the other.
  assert.match(read("lib/geocode.ts"), /\/api\/trip-input\/autocomplete/);
  assert.doesNotMatch(read("lib/geocode.ts"), /place-search/);
  assert.match(read("app/api/assistant/route.ts"), /@\/lib\/place-search/);
  assert.equal(fs.existsSync(path.join(root, "app/api/trip-input/place-search/route.ts")), false);
});

test("Nominatim requests take turns, about a second apart, and a long queue is refused", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const previousFetch = globalThis.fetch;
  const startedAt = [];
  globalThis.fetch = async () => {
    startedAt.push(Date.now());
    return { ok: true, json: async () => [] };
  };
  const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

  try {
    const { fetchNominatimJson, NominatimError } = load("lib/nominatim.ts", {
      "@/lib/provider-budget": { spendProviderBudget: async () => {}, ProviderBudgetError: class extends Error {}, budgetReachedMessage: () => "" },
    });
    const url = new URL("https://nominatim.openstreetmap.org/search");
    const all = Promise.allSettled(Array.from({ length: 10 }, () => fetchNominatimJson(url, "place search")));

    for (let second = 0; second < 12; second += 1) {
      await settle();
      t.mock.timers.tick(1_100);
    }
    const outcomes = await all;

    assert.equal(startedAt.length, 8);
    for (let index = 1; index < startedAt.length; index += 1) {
      assert.ok(startedAt[index] - startedAt[index - 1] >= 1_000);
    }
    const refused = outcomes.filter(({ status }) => status === "rejected");
    assert.equal(refused.length, 2);
    assert.ok(refused[0].reason instanceof NominatimError);
    assert.equal(refused[0].reason.statusCode, 429);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("the footer credits the route and place search data, as HeiGIT's terms ask", () => {
  const footer = read("components/Footer.tsx");
  assert.match(footer, /openrouteservice<\/a>\s*\{" "\}by HeiGIT \| Data from/);
  assert.match(footer, /https:\/\/www\.openstreetmap\.org\/copyright/);
  assert.match(footer, /GeoNames and Who’s On First/);
});
