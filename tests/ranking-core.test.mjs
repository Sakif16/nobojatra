import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { load, root } from "./support/load.mjs";

const core = load("lib/ranking-core.ts");
const text = load("lib/ranking-text.ts");

const ride = (displayName, mid, comfortScore = 4, rest = {}) => ({
  provider: "p",
  vehicleType: displayName.toLowerCase(),
  displayName,
  comfortScore,
  fare: { low: Math.round(mid * 0.9), mid, high: Math.round(mid * 1.1) },
  adjustedDurationMin: 30,
  riskPenalty: 0,
  ...rest,
});
const SAMPLE = [ride("Bike", 120, 2), ride("CNG", 250, 2), ride("Car", 380, 4), ride("Premier", 520, 5)];
const taka = (amount) => `৳${amount}`;

const rank = (rides, priority = "time", hasTrafficReading = false) => core.rankRides(rides, { priority, hasTrafficReading });
const order = (ranking) => ranking.rides.map((entry) => entry.displayName);
const scores = (ranking) => ranking.rides.map((entry) => Number(entry.score.toFixed(2)));
const named = (ranking, name) => ranking.rides.find((entry) => entry.displayName === name);

// Every order of up to four rides.
function permutations(items) {
  return items.length < 2
    ? [items]
    : items.flatMap((item, index) => permutations(items.filter((_, other) => other !== index)).map((rest) => [item, ...rest]));
}

// ── Measures that count ──

test("without live traffic, time is dropped and its weight is shared", () => {
  const result = rank(SAMPLE, "time");

  assert.deepEqual(result.summary.excluded, { time: "no_traffic" });
  assert.deepEqual(result.summary.weights, { time: 0, cost: 0.5, comfort: 0.5 });
  // The agreed effect on the sample in docs/PRODUCT_IMPROVEMENTS_PLAN.md.
  assert.deepEqual(order(result), ["Bike", "Premier", "Car", "CNG"]);
  assert.deepEqual(scores(result), [0.7, 0.62, 0.56, 0.44]);

  // Times that differ still don't count without a reading behind them.
  const unread = rank([ride("A", 100, 4, { adjustedDurationMin: 10 }), ride("B", 100, 4, { adjustedDurationMin: 60 })], "time");
  assert.equal(unread.summary.comparable, false);
});

test("every priority uses its own weights, with and without traffic", () => {
  const timed = SAMPLE.map((entry, index) => ({ ...entry, adjustedDurationMin: [20, 28, 32, 32][index] }));

  for (const priority of ["time", "cost", "comfort"]) {
    const withTraffic = rank(timed, priority, true).summary;
    assert.deepEqual(withTraffic.excluded, {});
    assert.equal(withTraffic.weights[priority], 0.7);

    const without = rank(timed, priority, false).summary;
    assert.equal(without.weights.time, 0);
    for (const { weights } of [withTraffic, without]) {
      assert.ok(Math.abs(weights.time + weights.cost + weights.comfort - 1) < 1e-9);
    }
  }

  assert.equal(order(rank(SAMPLE, "cost"))[0], "Bike");
  assert.equal(order(rank(SAMPLE, "comfort"))[0], "Premier");
  assert.equal(order(rank(timed, "time", true))[0], "Bike");
  // An unknown priority is the default one.
  assert.deepEqual(core.getPriorityWeights("speed"), core.getPriorityWeights("time"));
  assert.deepEqual(core.getPriorityWeights(null), { time: 0.7, cost: 0.15, comfort: 0.15 });
});

test("a measure every ride shares is dropped too, even with a traffic reading", () => {
  const sameTime = rank(SAMPLE, "time", true);
  assert.deepEqual(sameTime.summary.excluded, { time: "same" });

  const onlyFare = rank([ride("A", 100), ride("B", 150)], "comfort");
  assert.deepEqual(onlyFare.summary.excluded, { time: "no_traffic", comfort: "same" });
  assert.deepEqual(onlyFare.summary.weights, { time: 0, cost: 1, comfort: 0 });

  const onlyComfort = rank([ride("A", 100, 3), ride("B", 100, 5)], "cost");
  assert.deepEqual(onlyComfort.summary.weights, { time: 0, cost: 0, comfort: 1 });
  assert.equal(order(onlyComfort)[0], "B");
});

test("identical rides and a lone ride are not ranked", () => {
  for (const rides of [
    [ride("B", 100), ride("A", 100)],
    [ride("Only", 100, 5)],
    [],
  ]) {
    const { rides: listed, summary } = rank(rides);
    assert.equal(summary.comparable, false);
    assert.deepEqual(summary.weights, { time: 0, cost: 0, comfort: 0 });
    assert.equal(listed.length, rides.length);
    for (const entry of listed) {
      assert.equal(entry.bestFor, null);
      assert.equal(entry.closeCall, false);
      assert.equal(entry.dearest, null);
      assert.deepEqual(entry.leads, { time: null, cost: null, comfort: null });
    }
  }
});

// ── Proportional scores ──

test("a small difference in fare makes a small difference in score", () => {
  const result = rank([ride("A", 300), ride("B", 302)], "cost");

  assert.equal(result.rides[0].score, 1);
  assert.equal(Number(result.rides[1].score.toFixed(3)), 0.993);
  assert.equal(result.rides.every((entry) => entry.closeCall), true);

  // It no longer decides against a much more comfortable ride.
  assert.equal(order(rank([ride("A", 300, 4), ride("B", 302, 5)], "cost"))[0], "B");
});

test("adding a dear ride doesn't change how the others compare", () => {
  const pair = [ride("A", 100, 2), ride("B", 150, 4)];
  const [before, after] = [rank(pair), rank([...pair, ride("Limo", 5000, 5)])].map((result) => [
    named(result, "A").score,
    named(result, "B").score,
  ]);
  assert.deepEqual(after, before);
});

test("values that can't be used never reach a division", () => {
  for (const bad of [0, -50, Number.NaN, Infinity, undefined, null]) {
    const broken = { ...ride("Broken", 100), fare: { low: 0, mid: bad, high: 0 } };
    const result = rank([broken, ...SAMPLE], "cost");

    assert.deepEqual(result.unranked.map((entry) => entry.displayName), ["Broken"], String(bad));
    assert.deepEqual(order(result), order(rank(SAMPLE, "cost")));

    const noTime = rank([...SAMPLE, ride("Odd", 200, 3, { adjustedDurationMin: bad })], "time", true);
    assert.equal(noTime.summary.excluded.time, "unknown");
    const noComfort = rank([...SAMPLE, { ...ride("Odd", 200), comfortScore: bad }], "time");
    assert.equal(noComfort.summary.excluded.comfort, "unknown");

    for (const { rides } of [result, noTime, noComfort]) {
      assert.ok(rides.every(({ score }) => Number.isFinite(score) && score >= 0 && score <= 1));
    }
  }

  // A rating over five can't push a score over one.
  assert.ok(rank([ride("A", 100, 9), ride("B", 120, 4)]).rides.every(({ score }) => score <= 1));
});

// ── Order ──

test("the order never depends on the order rides arrive in", () => {
  const sets = [
    SAMPLE,
    [ride("A", 100), ride("B", 100), ride("C", 100)],
    [ride("A", 100, 3), ride("B", 100, 3), ride("C", 150, 3), ride("D", 150, 3)],
    [ride("A", 0), ride("B", 100), ride("C", Number.NaN), ride("D", 101)],
  ];

  for (const rides of sets) {
    for (const priority of ["time", "cost", "comfort"]) {
      const outcomes = new Set(permutations(rides).map((arranged) => {
        const { rides: listed, unranked, summary } = rank(arranged, priority);
        return JSON.stringify([listed.map((r) => [r.displayName, r.score, r.closeCall, r.leads]), unranked.map((r) => r.displayName), summary]);
      }));
      assert.equal(outcomes.size, 1);
    }
  }
});

test("ties go to the priority first", () => {
  // Cost and comfort each weigh half, and these score the same:
  // 0.5 + 0.5 x 0.4 = 0.7, and 0.5 x 0.4 + 0.5 = 0.7.
  const level = [ride("Cheap", 100, 2), ride("Comfy", 250, 5)];
  const result = rank(level, "time");

  assert.equal(result.rides[0].score, result.rides[1].score);
  assert.equal(order(result)[0], "Cheap");
  // The rides passed in are left as they were.
  assert.deepEqual(Object.keys(level[0]), Object.keys(ride("Cheap", 100)));
});

// ── Close calls ──

test("a close call is a lead of 0.03 or less", () => {
  // Only cost counts here, so the lead is 1 minus the share of the lowest fare.
  const lead = (score) => rank([ride("A", 1000), ride("B", 1000 / score)], "cost").rides;

  for (const [score, close] of [[0.999, true], [0.971, true], [0.97, true], [0.969, false], [0.9, false]]) {
    const [first, second] = lead(score);
    assert.equal(first.closeCall, close, String(score));
    assert.equal(second.closeCall, close, String(score));
  }

  // Everything that close to the top is included, and nothing else.
  const three = rank([ride("A", 1000), ride("B", 1010), ride("C", 1020), ride("D", 2000)], "cost");
  assert.deepEqual(three.rides.map(({ closeCall }) => closeCall), [true, true, true, false]);
  // Two close rides further down don't make the winner a close call.
  const below = rank([ride("A", 1000), ride("B", 2000), ride("C", 2001)], "cost");
  assert.deepEqual(below.rides.map(({ closeCall }) => closeCall), [false, false, false]);
});

test("a close call explains the choice between the top two", () => {
  const describe = (rides, priority = "time", traffic = false) => {
    const { rides: listed, summary } = rank(rides, priority, traffic);
    return text.describeCloseCall(listed, summary, taka);
  };

  assert.equal(
    describe([ride("Moto", 328, 2), ride("Premier", 945, 5)]),
    "Moto and Premier score about the same. Moto costs about ৳617 less, while Premier has a higher comfort rating (5 against 2).",
  );
  assert.equal(describe([ride("A", 300), ride("B", 302)]), "A and B score about the same. A costs about ৳2 less.");
  assert.match(describe([ride("A", 1000), ride("B", 1010), ride("C", 1020)]), /1 more ride is just as close\.$/);
  assert.match(describe([ride("A", 1000), ride("B", 1005), ride("C", 1010), ride("D", 1015)]), /2 more rides are just as close\.$/);
  assert.match(
    describe([ride("A", 300, 4, { adjustedDurationMin: 30 }), ride("B", 303, 4, { adjustedDurationMin: 29 })], "cost", true),
    /A costs about ৳3 less, while B is about 1 min faster|B is about 1 min faster, while A costs about ৳3 less/,
  );

  assert.equal(describe(SAMPLE), null);
  assert.equal(describe([ride("A", 100), ride("B", 100)]), null);
  assert.equal(describe([]), null);
});

// ── Claims ──

test("a ride is the lowest only when it is at least 3% lower", () => {
  const claims = (percent) => {
    const { rides } = rank([ride("A", 1000), ride("B", 1000 * (1 + percent / 100)), ride("C", 3000)], "cost");
    return rides.slice(0, 2).map((entry) => [entry.leads.cost, entry.bestFor]);
  };

  assert.deepEqual(claims(1), [["among", null], ["among", null]]);
  assert.deepEqual(claims(2), [["among", null], ["among", null]]);
  assert.deepEqual(claims(3), [["clear", "Budget"], [null, null]]);
  assert.deepEqual(claims(10), [["clear", "Budget"], [null, null]]);

  // When they are all that close, none of them stands out.
  assert.deepEqual(core.findLowest([300, 302, 305]), [null, null, null]);
  assert.deepEqual(core.findLowest([100, 100, 200]), ["among", "among", null]);
  for (const values of [[], [100], [0, 100], [Number.NaN, 100]]) {
    assert.ok(core.findLowest(values).every((lead) => lead === null));
  }
});

test("the same rule covers times, the dearest fare and comfort", () => {
  const timed = (minutes) => rank(minutes.map((adjustedDurationMin, i) => ride(`R${i}`, 100 + i, 4, { adjustedDurationMin })), "time", true);

  assert.equal(named(timed([100, 103, 150]), "R0").leads.time, "clear");
  assert.equal(named(timed([100, 103, 150]), "R0").bestFor, "Speed");
  assert.equal(named(timed([100, 102, 150]), "R0").leads.time, "among");
  assert.equal(named(timed([100, 102, 150]), "R1").leads.time, "among");

  const dearest = (...fares) => fares.map((mid, i) => named(rank(fares.map((f, n) => ride(`R${n}`, f))), `R${i}`).dearest);
  assert.deepEqual(dearest(500, 800, 1000), [null, null, "clear"]);
  assert.deepEqual(dearest(500, 990, 1000), [null, "among", "among"]);

  assert.deepEqual(core.findMostComfortable([4, 5, 4]), [null, "clear", null]);
  assert.deepEqual(core.findMostComfortable([5, 5, 4]), ["among", "among", null]);
  assert.deepEqual(core.findMostComfortable([4, 4]), [null, null]);
  // Level at the front is not "Best for".
  assert.equal(named(rank([ride("A", 100, 5), ride("B", 101, 5), ride("C", 300, 2)], "comfort"), "A").bestFor, null);
});

test("a fare overlap is pointed out, because real prices could change the order", () => {
  const overlap = (...rides) => {
    const { rides: listed, summary } = rank(rides, "cost");
    return text.describeFareOverlap(listed, summary);
  };

  assert.match(overlap(ride("A", 100), ride("B", 110)), /could change the order/);
  assert.equal(overlap(ride("A", 100), ride("B", 200)), null);
  // Fares that didn't count can't change the order.
  assert.equal(overlap(ride("A", 100, 3), ride("B", 100, 5)), null);
});

// ── Risk ──

test("risk takes off 0.10 at most, and nothing without a reading", () => {
  assert.equal(core.getRiskPenalty(0), 0);
  assert.equal(Number(core.getRiskPenalty(1.5).toFixed(3)), 0.045);
  assert.equal(core.getRiskPenalty(50), 0.1);
  for (const odd of [-5, Number.NaN, undefined]) assert.equal(core.getRiskPenalty(odd), 0);

  const [safe, risky] = [0, 5].map((riskPenalty) => named(rank([ride("A", 100, 4, { riskPenalty }), ride("B", 300)], "cost"), "A").score);
  assert.equal(Number((safe - risky).toFixed(6)), 0.1);

  const { rankRouteOptionsWithSummary } = load("lib/route-scoring.ts");
  const options = [ride("bike", 100, 2), ride("car", 200, 4)].map((entry) => ({
    ...entry, maxPassengers: 4, eligible: true, weatherRestricted: false, weatherBlocked: false, restrictionReason: null,
  }));
  const penalties = (congestionLevel, weatherBand) =>
    Object.fromEntries(rankRouteOptionsWithSummary({ options, baseDurationMin: 30, congestionLevel, weatherBand, priority: "time" })
      .ranked.map((entry) => [entry.vehicleType, entry.riskPenalty]));

  assert.deepEqual(penalties(null, null), { bike: 0, car: 0 });
  assert.deepEqual(penalties("low", "low"), { bike: 0, car: 0 });
  assert.ok(penalties(null, "moderate").bike > penalties(null, "moderate").car);
  assert.ok(penalties("severe", null).car > penalties("severe", null).bike);
  assert.ok(Object.values(penalties("severe", "severe")).every((penalty) => penalty > 0 && penalty <= 0.1));
});

test("rides ruled out for seats or weather are never compared", () => {
  const { rankRouteOptionsWithSummary } = load("lib/route-scoring.ts");
  const option = (name, mid, rest = {}) => ({
    ...ride(name, mid), maxPassengers: 4, eligible: true, weatherRestricted: false, weatherBlocked: false, restrictionReason: null, ...rest,
  });
  const { ranked, summary } = rankRouteOptionsWithSummary({
    options: [option("Tiny", 10, { eligible: false }), option("Storm", 20, { weatherBlocked: true }), option("A", 100), option("B", 200)],
    baseDurationMin: 30, congestionLevel: null, weatherBand: "severe", priority: "cost",
  });

  assert.deepEqual(ranked.map((entry) => entry.displayName), ["A", "B"]);
  assert.equal(summary.comparable, true);
  assert.ok(ranked[0].pros.includes("Lowest estimated fare"));
});

// ── Words ──

test("the stated rule matches the weights used, and says what was left out", () => {
  const say = (rides, priority, traffic, basis = "weather") => {
    const { summary } = rank(rides, priority, traffic);
    return [text.describeRanking(summary), text.describeRankingDetails(summary, basis)].filter(Boolean).join(" ");
  };

  const usual = say(SAMPLE, "time", false);
  assert.match(usual, /^No live traffic, so time isn't compared\. Ranked 50% cost and 50% comfort\./);
  assert.match(usual, /Traffic is unknown, so it isn't counted/);
  assert.match(usual, /the app's own rating for each type of ride, not reviews/);

  assert.match(say(SAMPLE, "cost", false), /Ranked 82% cost and 18% comfort\./);
  assert.match(say(SAMPLE, "time", true), /^Every ride has the same travel time/);
  const timed = SAMPLE.map((entry, i) => ({ ...entry, adjustedDurationMin: 20 + i }));
  assert.match(say(timed, "time", true, "weather_and_traffic"), /^Ranked 70% time, 15% cost and 15% comfort\. Weather and traffic risk/);

  const onlyFare = say([ride("A", 100), ride("B", 200)], "comfort", false, "none");
  assert.match(onlyFare, /Every ride has the same comfort rating.*Ranked 100% cost\. Weather and traffic are unknown/);
  assert.doesNotMatch(onlyFare, /own rating/);

  const level = say([ride("A", 100), ride("B", 100)], "cost", false);
  assert.match(level, /Nothing tells these rides apart, so they aren't ranked/);
  assert.doesNotMatch(level, /Ranked \d|Profile|risk/i);

  // What decides the order is in the short part, which is always on screen.
  const short = text.describeRanking(rank(SAMPLE, "time").summary);
  assert.equal(short, "No live traffic, so time isn't compared. Ranked 50% cost and 50% comfort.");
});

test("the percentages shown always add up to 100", () => {
  const timed = SAMPLE.map((entry, i) => ({ ...entry, adjustedDurationMin: 20 + i }));
  for (const priority of ["time", "cost", "comfort"]) {
    for (const traffic of [true, false]) {
      const percents = text.getWeightPercents(rank(timed, priority, traffic).summary.weights);
      assert.equal(percents.reduce((sum, { percent }) => sum + percent, 0), 100);
    }
  }
  const thirds = text.getWeightPercents({ time: 1 / 3, cost: 1 / 3, comfort: 1 / 3 });
  assert.equal(thirds.reduce((sum, { percent }) => sum + percent, 0), 100);
  assert.deepEqual(text.getWeightPercents({ time: 0, cost: 0, comfort: 0 }), []);
});

test("each ride is explained with its own numbers", () => {
  const explain = (rides, name, priority = "time", traffic = false) => {
    const { rides: listed, summary } = rank(rides, priority, traffic);
    return text.explainRide(listed.find((entry) => entry.displayName === name), listed, summary, taka);
  };

  assert.equal(explain(SAMPLE, "Bike"), "About ৳130 less than the next-lowest fare. Comfort 2 out of 5.");
  assert.equal(explain(SAMPLE, "Premier"), "About ৳400 more than the lowest fare. Comfort 5 out of 5.");
  assert.equal(explain([ride("A", 100), ride("B", 100), ride("C", 200)], "A"), "About the same as the lowest other fare.");
  assert.match(explain([ride("A", 100, 4, { riskPenalty: 0.045 }), ride("B", 200)], "A"), /Risk takes off 5 points\.$/);
  // The next-lowest fare need not be the ride listed next.
  const listed = [ride("Moto", 111, 2), ride("Bike", 141, 2), ride("Premier", 317, 5)];
  assert.deepEqual(order(rank(listed)).slice(0, 2), ["Moto", "Premier"]);
  assert.match(explain(listed, "Moto"), /^About ৳30 less than the next-lowest fare\./);
  for (const { displayName } of listed) assert.doesNotMatch(explain(listed, displayName), /the next ride/);
  // Too small to show in a score out of 100.
  assert.doesNotMatch(explain([ride("A", 100, 4, { riskPenalty: 0.003 }), ride("B", 200)], "A"), /risk/i);

  const timed = [ride("Fast", 100, 4, { adjustedDurationMin: 20 }), ride("Slow", 150, 4, { adjustedDurationMin: 29 })];
  assert.equal(explain(timed, "Fast", "time", true), "About ৳50 less than the next-lowest fare. About 9 min faster than the next-fastest ride.");
  assert.equal(explain(timed, "Slow", "time", true), "About ৳50 more than the lowest fare. About 9 min slower than the fastest.");
  // Without a reading, nothing is said about time.
  assert.doesNotMatch(explain(timed, "Fast"), /min/);
  assert.equal(explain([ride("A", 100), ride("B", 100)], "A"), null);
});

// ── One set of rules ──

test("the assistant and the fares page put the same ride first, and agree when it's close", () => {
  const { rankRouteOptionsWithSummary } = load("lib/route-scoring.ts");
  const { buildRides } = load("lib/assistant/tools.ts");
  const { sortFareOptions } = load("lib/fare-sorting.ts");

  for (const base of [SAMPLE, [ride("Moto", 328, 2), ride("Premier", 945, 5)], [ride("A", 100), ride("B", 100)], [ride("A", 300), ride("B", 302), ride("C", 900)]]) {
    for (const priority of ["time", "cost", "comfort"]) {
      const options = base.map((entry) => ({
        ...entry, maxPassengers: 4, eligible: true, weatherRestricted: false, weatherBlocked: false,
        restrictionReason: null, fareSource: "rate_card", fareSourceNote: null, fareAdjustment: null,
      }));
      const { ranked, summary } = rankRouteOptionsWithSummary({ options, baseDurationMin: 30, congestionLevel: null, weatherBand: "low", priority });
      // As app/api/fares sends them.
      const places = new Map((summary.comparable ? ranked : []).map((entry, index) => [entry.vehicleType, { rank: index + 1, closeCall: entry.closeCall }]));
      const results = options.map((entry) => ({ ...entry, ranking: places.get(entry.vehicleType) ?? null }));

      const page = sortFareOptions(results, "best");
      const { rides } = buildRides({ results }, "BD", 1, "best");
      assert.equal(rides[0].displayName, page[0].displayName);

      const tags = rides.flatMap((entry) => entry.tags);
      const close = ranked.some((entry) => entry.closeCall);
      assert.equal(tags.includes("Best overall"), summary.comparable && !close);
      assert.equal(tags.includes("Close call for best overall"), close);
    }
  }

  const prompt = fs.readFileSync(path.join(root, "lib/assistant/prompt.ts"), "utf8");
  assert.match(prompt, /Close call for best overall.*Do not call one of them the best/);
});

test("the rules can run in the browser, and the fares page uses them", () => {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

  for (const file of ["lib/ranking-core.ts", "lib/ranking-text.ts"]) {
    assert.doesNotMatch(read(file), /import "server-only"|@\/models|@\/lib\/mongodb|process\.env/, file);
  }

  const screen = read("components/FareResults.tsx");
  assert.match(screen, /describeRanking\(shownSummary, /);
  assert.match(screen, /describeRankingDetails\(shownSummary, rankingBasis, /);
  assert.match(screen, /describeCloseCall\(rankedRides, shownSummary, formatMoney\)/);
  assert.match(screen, /explainRide\(ride, rankedRides, shownSummary, formatMoney, \{ isFiltered \}\)/);
  // A close call never gets the winner's badge.
  assert.match(screen, /ranking\?\.closeCall \? <Pill>Close call<\/Pill> : showRanking && v\.ranking\?\.rank === 1/);
});
