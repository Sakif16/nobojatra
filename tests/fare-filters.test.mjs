import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { load, root } from "./support/load.mjs";

const filters = load("lib/fare-filters.ts");
const { rankShownFares } = load("lib/fare-ranking.ts");
const { rankRouteOptionsWithSummary } = load("lib/route-scoring.ts");
const text = load("lib/ranking-text.ts");

const { NO_FILTERS } = filters;
const ride = (displayName, provider, mid, comfortScore, rest = {}) => ({
  provider,
  vehicleType: displayName.toLowerCase().replace(/\W+/g, "-"),
  displayName,
  comfortScore,
  maxPassengers: 4,
  eligible: true,
  weatherRestricted: false,
  weatherBlocked: false,
  restrictionReason: null,
  fare: { low: Math.round(mid * 0.9), mid, high: Math.round(mid * 1.1) },
  fareSource: "rate_card",
  fareSourceNote: null,
  fareAdjustment: null,
  ...rest,
});
// Tops of the ranges: 122, 155, 218, 273, 327, 349, 455.
const RIDES = [
  ride("Moto", "uber", 111, 2, { weatherRestricted: true, restrictionReason: "Rain" }),
  ride("Bike", "pathao", 141, 2, { weatherRestricted: true, restrictionReason: "Rain" }),
  ride("CNG", "cng", 198, 2),
  ride("Go", "uber", 248, 4),
  ride("Car", "pathao", 297, 4),
  ride("Premier", "uber", 317, 5),
  ride("XL", "uber", 414, 4),
];
const names = (rides) => rides.map((entry) => entry.displayName);
const apply = (chosen, { rides = RIDES, weather = true } = {}) =>
  names(filters.filterRides(rides, filters.getActiveFilters(rides, { ...NO_FILTERS, ...chosen }, weather)));
const read = (query) => filters.readFareView(new URLSearchParams(query));
const taka = (amount) => `৳${amount}`;

/** What /api/fares sends for these rides. */
function serve(rides = RIDES, { priority = "time", congestionLevel = null, weatherBand = "moderate" } = {}) {
  const { ranked, summary } = rankRouteOptionsWithSummary({ options: rides, baseDurationMin: 30, congestionLevel, weatherBand, priority });
  const places = new Map((summary.comparable ? ranked : []).map((entry, index) => [entry.vehicleType, {
    rank: index + 1, score: entry.score, adjustedDurationMin: entry.adjustedDurationMin, riskBand: entry.riskBand,
    riskBasis: entry.riskBasis, riskPenalty: entry.riskPenalty, closeCall: entry.closeCall, leads: entry.leads,
    dearest: entry.dearest, bestFor: entry.bestFor, pros: entry.pros, cons: entry.cons,
  }]));
  return { summary, results: rides.map((entry) => ({ ...entry, ranking: places.get(entry.vehicleType) ?? null })) };
}
const rerank = (shown, rest = {}) =>
  rankShownFares(shown, { priority: "time", hasTrafficReading: false, hasWeatherReading: true, isFiltered: false, ...rest });

// ── Filters ──

test("each filter keeps the rides it should", () => {
  assert.deepEqual(apply({}), names(RIDES));
  assert.deepEqual(apply({ providers: ["pathao"] }), ["Bike", "Car"]);
  assert.deepEqual(apply({ providers: ["pathao", "cng"] }), ["Bike", "CNG", "Car"]);
  assert.deepEqual(apply({ highComfort: true }), ["Go", "Car", "Premier", "XL"]);
  assert.deepEqual(apply({ hideCautions: true }), ["CNG", "Go", "Car", "Premier", "XL"]);
});

test("the highest fare is compared with the top of each estimate", () => {
  // Go is estimated at 223 to 273, so it fits 273 but not 272 or its midpoint.
  assert.equal(RIDES[3].fare.high, 273);
  assert.deepEqual(apply({ maxFare: 273 }), ["Moto", "Bike", "CNG", "Go"]);
  assert.deepEqual(apply({ maxFare: 272 }), ["Moto", "Bike", "CNG"]);
  assert.deepEqual(apply({ maxFare: 248 }), ["Moto", "Bike", "CNG"]);
});

test("filters combine, and can leave nothing", () => {
  assert.deepEqual(apply({ providers: ["uber"], highComfort: true }), ["Go", "Premier", "XL"]);
  assert.deepEqual(apply({ providers: ["uber"], highComfort: true, maxFare: 350, hideCautions: true }), ["Go", "Premier"]);
  assert.deepEqual(apply({ providers: ["cng"], highComfort: true }), []);
  assert.deepEqual(apply({ maxFare: 50 }), []);
  assert.deepEqual(apply({ providers: ["uber"] }, { rides: [] }), []);
});

test("a filter that can't change the list is ignored and not counted", () => {
  const active = (chosen, rides = RIDES, weather = true) =>
    filters.getActiveFilters(rides, { ...NO_FILTERS, ...chosen }, weather);

  // Providers from another country, or all of them.
  assert.deepEqual(active({ providers: ["bolt", "lyft"] }), NO_FILTERS);
  assert.deepEqual(active({ providers: ["bolt", "cng"] }).providers, ["cng"]);
  assert.deepEqual(active({ providers: ["cng", "pathao", "uber"] }), NO_FILTERS);
  // A limit above every fare.
  assert.deepEqual(active({ maxFare: 455 }), NO_FILTERS);
  assert.equal(active({ maxFare: 454 }).maxFare, 454);
  // Cautions need a weather reading, and something to hide.
  assert.deepEqual(active({ hideCautions: true }, RIDES, false), NO_FILTERS);
  assert.deepEqual(apply({ hideCautions: true }, { weather: false }), names(RIDES));
  assert.deepEqual(active({ hideCautions: true, highComfort: true }, RIDES.slice(3)), NO_FILTERS);
  assert.deepEqual(active({ providers: ["uber"], maxFare: 10, highComfort: true, hideCautions: true }, []), NO_FILTERS);
  // One that hides everything still counts, so it can be switched off.
  assert.equal(active({ highComfort: true }, RIDES.slice(0, 3)).highComfort, true);

  assert.equal(filters.countFilters(NO_FILTERS), 0);
  assert.equal(filters.countFilters({ providers: ["cng", "uber"], maxFare: 300, highComfort: true, hideCautions: true }), 4);
});

test("only filters that could change the list are offered", () => {
  const all = filters.getFilterChoices(RIDES, true);
  assert.deepEqual(all.providers, ["cng", "pathao", "uber"]);
  assert.equal(all.highComfort, true);
  assert.equal(all.hideCautions, true);

  assert.equal(filters.getFilterChoices(RIDES, false).hideCautions, false);
  const similar = filters.getFilterChoices([ride("A", "uber", 300, 4), ride("B", "uber", 300, 5)], true);
  assert.deepEqual(similar, { providers: [], fareLimits: [], highComfort: false, hideCautions: false });
  for (const few of [[], [RIDES[0]]]) {
    assert.deepEqual(filters.getFilterChoices(few, true), { providers: [], fareLimits: [], highComfort: false, hideCautions: false });
  }
});

test("fare limits are round, and each keeps a different number of rides", () => {
  assert.deepEqual(filters.getFilterChoices(RIDES, true).fareLimits, [130, 160, 220, 280, 330, 350]);

  const sets = [
    RIDES,
    [6, 9, 11, 14].map((mid, i) => ride(`S${i}`, "bolt", mid, 4)),
    [900, 1500, 1510, 4000].map((mid, i) => ride(`L${i}`, "uber", mid, 4)),
    [0, Number.NaN, 100, 200].map((mid, i) => ride(`X${i}`, "uber", mid, 4)),
  ];
  for (const rides of sets) {
    const { fareLimits } = filters.getFilterChoices(rides, true);
    const kept = fareLimits.map((maxFare) => apply({ maxFare }, { rides }).length);

    assert.ok(fareLimits.length > 0);
    assert.ok(fareLimits.every(Number.isInteger));
    assert.ok(kept.every((count) => count > 0 && count < rides.length), String(kept));
    assert.equal(new Set(kept).size, kept.length);
    // Every limit offered survives a trip through the address.
    for (const maxFare of fareLimits) assert.equal(read(`maxFare=${maxFare}`).filters.maxFare, maxFare);
  }
});

// ── The address ──

test("choices go into the address and come back the same", () => {
  const view = {
    sort: "best",
    priority: "comfort",
    filters: { providers: ["uber", "cng"], maxFare: 350, highComfort: true, hideCautions: true },
  };
  const query = filters.writeFareView("?tripHistoryId=abc&routeId=route-0&sort=seats&provider=bolt", view);

  assert.equal(
    query,
    "tripHistoryId=abc&routeId=route-0&sort=best&priority=comfort&provider=cng%2Cuber&maxFare=350&comfort=4&caution=hide",
  );
  assert.deepEqual(read(query), { ...view, filters: { ...view.filters, providers: ["cng", "uber"] } });

  // Defaults are left out, and nothing else is touched.
  assert.equal(
    filters.writeFareView(query, { sort: "fare", priority: null, filters: NO_FILTERS }),
    "tripHistoryId=abc&routeId=route-0",
  );
});

test("unknown values in the address are ignored", () => {
  const plain = { sort: "fare", priority: null, filters: NO_FILTERS };

  for (const query of [
    "",
    "sort=default&priority=speed",
    "sort=__proto__&priority=constructor",
    "provider=UBER,uber1,<script>,,%20",
    `provider=${"a".repeat(21)}`,
    "comfort=5&caution=show",
    "comfort=true&caution=1",
  ]) {
    assert.deepEqual(read(query), plain, query);
  }
  for (const maxFare of ["0", "-5", "1.5", "1e3", "abc", "0300", "1000001", "99999999", "Infinity", " 300"]) {
    assert.equal(read(new URLSearchParams({ maxFare })).filters.maxFare, null, maxFare);
  }
  assert.equal(read("maxFare=1000000").filters.maxFare, 1_000_000);

  // The good part of a list is kept, once each, and it can't grow without end.
  assert.deepEqual(read("provider=uber,BAD,cng,uber").filters.providers, ["cng", "uber"]);
  const many = Array.from({ length: 26 }, (_, i) => String.fromCharCode(97 + i)).join(",");
  assert.equal(read(`provider=${many}`).filters.providers.length, 10);
});

// ── Ranking what is shown ──

test("with nothing hidden, the page ranks rides exactly as the server does", () => {
  for (const priority of ["time", "cost", "comfort"]) {
    for (const congestionLevel of [null, "low", "severe"]) {
      for (const weatherBand of [null, "low", "moderate"]) {
        const { results, summary } = serve(RIDES, { priority, congestionLevel, weatherBand });
        const shown = rerank(results, { priority, hasTrafficReading: congestionLevel !== null, hasWeatherReading: weatherBand !== null });

        assert.deepEqual(shown.summary, summary);
        assert.deepEqual(shown.options.map(({ ranking }) => ranking), results.map(({ ranking }) => ranking));
      }
    }
  }
});

test("a different priority gives what the server would give for it", () => {
  const { results } = serve(RIDES, { priority: "time" });

  for (const priority of ["cost", "comfort"]) {
    const expected = serve(RIDES, { priority });
    const shown = rerank(results, { priority });
    assert.deepEqual(shown.summary, expected.summary);
    assert.deepEqual(shown.options.map(({ ranking }) => ranking), expected.results.map(({ ranking }) => ranking));
  }
});

test("hidden rides don't count, and nothing is called the lowest of all of them", () => {
  const { results } = serve(RIDES, { weatherBand: "low" });
  const shown = filters.filterRides(results, { ...NO_FILTERS, highComfort: true });
  const { ranked, options, summary } = rerank(shown, { priority: "cost", isFiltered: true });

  assert.deepEqual(names(options), ["Go", "Car", "Premier", "XL"]);
  assert.deepEqual(ranked.map(({ rank }) => rank), [1, 2, 3, 4]);
  assert.equal(ranked[0].displayName, "Go");

  // Moto, Bike and CNG all cost less than Go.
  const go = options[0].ranking;
  assert.ok(go.pros.includes("Lowest estimated fare shown"));
  for (const { ranking } of options) {
    for (const claim of [...ranking.pros, ...ranking.cons]) {
      if (/lowest|highest|shortest/i.test(claim)) assert.match(claim, / shown$/);
    }
  }
  for (const entry of ranked) {
    assert.match(text.explainRide(entry, ranked, summary, taka, { isFiltered: true }), /fare shown\./);
  }
  assert.equal(
    text.explainRide(ranked[0], ranked, summary, taka, { isFiltered: true }),
    "About ৳49 less than the next-lowest fare shown. Comfort 4 out of 5.",
  );

  // Without filters, the usual words.
  const everything = rerank(results);
  assert.ok(everything.options[0].ranking.pros.includes("Lowest estimated fare"));
  assert.doesNotMatch(text.explainRide(everything.ranked[0], everything.ranked, everything.summary, taka), /shown/);
});

test("too few or identical rides are not ranked", () => {
  const { results } = serve();
  for (const shown of [[], results.slice(0, 1)]) {
    const result = rerank(shown, { isFiltered: true });
    assert.equal(result.summary.comparable, false);
    assert.deepEqual(result.ranked, []);
    assert.ok(result.options.every(({ ranking }) => ranking === null));
  }

  const twins = serve([ride("A", "uber", 300, 4), ride("B", "pathao", 300, 4), ride("C", "cng", 500, 2)]).results;
  assert.equal(rerank(twins).summary.comparable, true);
  assert.equal(rerank(twins.slice(0, 2), { isFiltered: true }).summary.comparable, false);

  // A ride the server couldn't rank stays in the list, unranked.
  const unpriced = serve([...RIDES, ride("Odd", "uber", Number.NaN, 4)]).results;
  const { options, ranked } = rerank(unpriced);
  assert.equal(options.at(-1).ranking, null);
  assert.equal(ranked.length, RIDES.length);
});

test("the words say when rides are hidden, and where the priority came from", () => {
  const { results } = serve();
  const { summary } = rerank(results);

  assert.doesNotMatch(text.describeRanking(summary), /shown/);
  assert.match(text.describeRanking(summary, { shownCount: 3 }), /^Comparing only the 3 rides shown\. No live traffic/);

  const usual = text.describeRankingDetails(summary, "weather");
  assert.match(usual, /Your travel priority in Profile sets the weights\.$/);
  assert.doesNotMatch(usual, /this trip/);

  const changed = text.describeRankingDetails(summary, "weather", { forThisTrip: true });
  assert.match(changed, /sets the weights for this trip only\.$/);
  assert.doesNotMatch(changed, /Profile/);

  assert.equal(text.describeTimeExclusion(summary), "no live traffic");
  const withTraffic = (level) => rerank(serve(RIDES, { congestionLevel: level }).results, { hasTrafficReading: true }).summary;
  assert.equal(text.describeTimeExclusion(withTraffic("low")), "same for every ride");
  assert.equal(text.describeTimeExclusion(withTraffic("severe")), null);
  assert.equal(text.describeTimeExclusion({ excluded: { time: "unknown" } }), "some times missing");
});

test("filter and ranking code can run in the browser and never makes a request", () => {
  for (const file of ["lib/fare-filters.ts", "lib/fare-ranking.ts"]) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    assert.doesNotMatch(source, /import "server-only"|fetch\(|requestJson|process\.env/, file);
  }
});

test("the fares page filters without a request, and can't save a hidden ride", () => {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  const screen = read("components/FareResults.tsx");
  const panel = read("components/fares/FareFilterPanel.tsx");

  // Fares are loaded for a trip and route, and nothing else.
  assert.match(screen, /useLoad\(\s*JSON\.stringify\(\[tripHistoryId, routeId\]\),/);
  assert.equal(screen.match(/'\/api\/fares'/g).length, 1);
  assert.doesNotMatch(panel, /fetch\(|requestJson/);

  // The address is replaced, and read again for each change, so a second
  // quick change keeps the first.
  assert.match(screen, /window\.history\.replaceState\(/);
  assert.doesNotMatch(screen, /pushState|router\.replace/);
  assert.match(screen, /const \{ pathname, search \} = window\.location/);
  assert.match(screen, /change\(getActiveFilters\(available, current\.filters, hasWeatherReading\)\)/);
  assert.equal(panel.match(/onChange\(\(current\) =>/g).length, 4);

  // Only a shown ride can be selected, and the user is told when one is hidden.
  assert.match(screen, /const selectedOption = shown\.find\(/);
  assert.match(screen, /if \(data && selected !== null && !selectedOption\) \{/);
  assert.match(screen, /is hidden by your filters, so it's no longer selected/);
  assert.match(screen, /role="status"[\s\S]{0,160}\{countLabel\}/);

  // Nothing can change while a plan is being saved.
  assert.match(screen, /disabled=\{confirming\}\s+formatMoney/);
  assert.equal(screen.match(/disabled: confirming/g).length, 2);

  // The phone panel is a real dialog with a title, and its own count.
  assert.match(panel, /<Dialog\.Title/);
  assert.match(panel, /Filters\{count > 0 && ` \(\$\{count\}\)`\}/);
  assert.match(panel, /<p role="status"[^>]*>\{countLabel\}<\/p>/);
});
