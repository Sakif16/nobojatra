import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { load, root } from "./support/load.mjs";

const insights = load("lib/trip-insights.ts");
const { getTripDate, getTripDay } = load("lib/trip-date.ts");
const { readHistoryLocation, writeHistoryLocation } = load("lib/history-view.ts");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

const DHAKA = "Asia/Dhaka";
const NOW = new Date("2026-11-29T06:00:00Z");

const A = { label: "Dhanmondi, Dhaka", lat: 23.7465, lng: 90.376 };
const B = { label: "Gulshan 1, Dhaka", lat: 23.7806, lng: 90.4163 };

/** A row for buildMonthlySummary. */
const row = (date, rest = {}) => ({
  date,
  timeZone: DHAKA,
  country: "BD",
  distanceKm: 10,
  durationMin: 30,
  fare: { low: 90, high: 110 },
  vehicle: { provider: "uber", vehicleType: "go", label: "Uber Go" },
  origin: A,
  destination: B,
  ...rest,
});
const summarize = (rows, month = "2026-11", now = NOW, timeZone = DHAKA) =>
  insights.buildMonthlySummary(rows, month, now, timeZone);
const times = (count, make) => Array.from({ length: count }, (_, index) => make(index));

/** A stored plan. */
const plan = (id, createdAt, rest = {}) => ({
  _id: id,
  userId: "user",
  country: "BD",
  timeZone: DHAKA,
  origin: A,
  destination: B,
  distanceKm: 10,
  durationMin: 30,
  departureMode: "now",
  scheduledAt: null,
  selectedVehicle: { provider: "uber", vehicleType: "go", displayName: "Uber Go", estimatedFareLow: 90, estimatedFareHigh: 110 },
  selectedAt: createdAt,
  createdAt,
  ...rest,
});
const scheduled = (id, createdAt, scheduledAt, rest = {}) =>
  plan(id, createdAt, { departureMode: "scheduled", scheduledAt, ...rest });

/** A collection that applies the query as MongoDB would. */
function collection(records) {
  const queries = [];
  const inRange = (value, range) => {
    if (!value) return false;
    const at = new Date(value).getTime();
    return !(range.$gte && at < range.$gte.getTime()) && !(range.$lt && at >= range.$lt.getTime());
  };
  // Every condition is applied, and one this doesn't know is an error. If it
  // were ignored, a query that had lost its dates would still find everything.
  const conditions = {
    userId: (record, value) => record.userId === value,
    selectedVehicle: (record, value) => {
      assert.deepEqual(value, { $ne: null });
      return record.selectedVehicle != null;
    },
    "selectedVehicle.provider": (record, value) => record.selectedVehicle?.provider === value,
    "selectedVehicle.vehicleType": (record, value) => record.selectedVehicle?.vehicleType === value,
    departureMode: (record, value) => record.departureMode === value,
    createdAt: (record, range) => inRange(record.createdAt, range),
    scheduledAt: (record, range) => inRange(record.scheduledAt, range),
    $or: (record, parts) => parts.some((part) => matches(record, part)),
  };
  const matches = (record, filter) =>
    Object.entries(filter).every(([field, value]) => {
      assert.ok(Object.hasOwn(conditions, field), `The fake collection can't filter by ${field}`);
      return conditions[field](record, value);
    });
  const model = {
    find: (filter) => {
      const query = { filter };
      queries.push(query);
      const chain = {
        select: (fields) => ((query.select = fields), chain),
        sort: (order) => ((query.sort = order), chain),
        limit: (count) => ((query.limit = count), chain),
        lean: async () =>
          records
            .filter((record) => matches(record, filter))
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
            .slice(0, query.limit),
      };
      return chain;
    },
  };
  const mocks = {
    "@/lib/mongodb": async () => {},
    "@/models/TripHistory": model,
    mongoose: { Types: { ObjectId: { isValid: () => true } } },
  };
  return {
    queries,
    list: (filters, userId = "user") => load("lib/trip-history.ts", mocks).getTripHistoryPage(userId, filters),
    summary: (month = "2026-11", { userId = "user", now = NOW, timeZone = DHAKA } = {}) =>
      load("lib/trip-insights-loader.ts", mocks).getMonthlySummary(userId, month, now, timeZone),
  };
}

// ── One date rule ──

test("a trip's date is its departure, or its search if it wasn't scheduled", () => {
  const createdAt = "2026-11-30T10:00:00Z";
  const scheduledAt = "2026-12-01T03:00:00Z";

  assert.equal(getTripDate({ departureMode: "scheduled", scheduledAt, createdAt }).toISOString(), "2026-12-01T03:00:00.000Z");
  assert.equal(getTripDate({ departureMode: "now", scheduledAt: null, createdAt }).toISOString(), "2026-11-30T10:00:00.000Z");
  // A time left on a trip that wasn't scheduled is ignored.
  assert.equal(getTripDate({ departureMode: "now", scheduledAt, createdAt }).toISOString(), "2026-11-30T10:00:00.000Z");
  for (const unusable of [null, undefined, "", "soon", new Date("x"), {}]) {
    assert.equal(getTripDate({ departureMode: "scheduled", scheduledAt: unusable, createdAt }).toISOString(), "2026-11-30T10:00:00.000Z");
    // With no date at all, none is made up.
    assert.equal(getTripDate({ createdAt: unusable }), null);
    assert.equal(getTripDay({ createdAt: unusable }), null);
  }
});

test("its day is read where the trip starts, across clock changes", () => {
  const day = (createdAt, timeZone, country) => getTripDay({ createdAt, timeZone, country });

  // Late at night in Dhaka is still the day before in UTC.
  assert.equal(day("2026-11-30T17:59:00Z", DHAKA, "BD"), "2026-11-30");
  assert.equal(day("2026-11-30T18:00:00Z", DHAKA, "BD"), "2026-12-01");
  // The UK is an hour ahead until 25 October 2026, then level.
  assert.equal(day("2026-09-30T23:30:00Z", "Europe/London", "UK"), "2026-10-01");
  assert.equal(day("2026-10-31T23:30:00Z", "Europe/London", "UK"), "2026-10-31");
  // New York is 4 hours behind until 1 November 2026, then 5.
  assert.equal(day("2026-11-01T03:59:00Z", "America/New_York", "US"), "2026-10-31");
  assert.equal(day("2026-11-01T04:00:00Z", "America/New_York", "US"), "2026-11-01");
  assert.equal(day("2026-12-01T04:30:00Z", "America/New_York", "US"), "2026-11-30");
  // No zone, or one that isn't the country's, uses the country's own.
  for (const timeZone of [undefined, null, "", "Mars/Base", "Europe/London"]) {
    assert.equal(day("2026-11-30T18:30:00Z", timeZone, "BD"), "2026-12-01");
  }
  assert.equal(day("2024-02-29T10:00:00Z", DHAKA, "BD"), "2024-02-29");
});

// ── Months ──

test("months are counted across years and leap years", () => {
  assert.equal(insights.shiftMonth("2026-01", -1), "2025-12");
  assert.equal(insights.shiftMonth("2026-12", 1), "2027-01");
  assert.equal(insights.shiftMonth("2026-03", -14), "2025-01");
  assert.deepEqual(
    ["2026-02", "2028-02", "2100-02", "2000-02", "2026-11", "2026-12"].map(insights.getDaysInMonth),
    [28, 29, 28, 29, 30, 31],
  );

  assert.deepEqual(insights.getSummaryMonths(NOW, DHAKA), ["2026-11", "2026-10", "2026-09", "2026-08", "2026-07", "2026-06"]);
  assert.deepEqual(insights.getSummaryMonths(new Date("2027-02-10T00:00:00Z"), DHAKA).slice(0, 3), ["2027-02", "2027-01", "2026-12"]);
  // It is already December in Dhaka, and still November in New York.
  const turn = new Date("2026-11-30T20:00:00Z");
  assert.equal(insights.getSummaryMonths(turn, DHAKA)[0], "2026-12");
  assert.equal(insights.getSummaryMonths(turn, "America/New_York")[0], "2026-11");

  // The month before the oldest is needed to compare with.
  assert.deepEqual(insights.getSummaryPeriod(NOW, DHAKA), { from: "2026-05-01", to: "2026-11-30" });
  assert.equal(insights.getSummaryPeriod(new Date("2028-02-10T00:00:00Z"), DHAKA).to, "2028-02-29");
});

test("each plan is filed under its own month where it starts", () => {
  const rows = [
    row("2026-10-31T17:59:00Z"), // 31 October, 23:59 in Dhaka
    row("2026-10-31T18:00:00Z"), // 1 November, 00:00 in Dhaka
    row("2026-11-30T17:59:00Z"), // 30 November, 23:59 in Dhaka
    row("2026-11-30T18:00:00Z"), // 1 December, 00:00 in Dhaka
    row("2026-12-01T04:30:00Z", { timeZone: "America/New_York", country: "US" }), // 30 November in New York
    row("2026-11-01T03:59:00Z", { timeZone: "America/New_York", country: "US" }), // 31 October in New York
  ];

  assert.equal(summarize(rows).plans, 3);
  assert.equal(summarize(rows, "2026-10").plans, 2);
  assert.deepEqual(summarize(rows).months.map(({ month, plans }) => [month, plans]), [
    ["2026-06", 0], ["2026-07", 0], ["2026-08", 0], ["2026-09", 0], ["2026-10", 2], ["2026-11", 3],
  ]);
});

// ── Totals ──

test("the overview adds up what is known, and says how much that covers", () => {
  const { plans, distance, duration } = summarize([
    row("2026-11-02T06:00:00Z", { distanceKm: 0.1 }),
    row("2026-11-03T06:00:00Z", { distanceKm: 0.2, durationMin: null }),
    row("2026-11-04T06:00:00Z", { distanceKm: null, durationMin: 45 }),
  ]);

  assert.equal(plans, 3);
  // 0.1 + 0.2 is 0.30000000000000004, and the missing one isn't zero.
  assert.deepEqual(distance, { total: 0.3, count: 2 });
  assert.deepEqual(duration, { total: 75, count: 2 });
});

test("fares are kept apart by currency, and missing ones aren't zero", () => {
  const { fares } = summarize([
    row("2026-11-02T06:00:00Z", { fare: { low: 100, high: 120 } }),
    row("2026-11-03T06:00:00Z", { fare: { low: 200, high: 241 } }),
    row("2026-11-04T06:00:00Z", { fare: null }),
    row("2026-11-05T15:00:00Z", { country: "US", timeZone: "America/New_York", fare: { low: 12, high: 16 } }),
    row("2026-11-05T15:00:00Z", { country: "UK", timeZone: "Europe/London", fare: null }),
  ]);

  assert.deepEqual(fares, [
    // (110 + 220.5) / 2 = 165.25
    { country: "BD", plans: 3, priced: 2, low: 300, high: 361, averageMid: 165 },
    { country: "UK", plans: 1, priced: 0, low: 0, high: 0, averageMid: null },
    { country: "US", plans: 1, priced: 1, low: 12, high: 16, averageMid: 14 },
  ]);
});

test("no plans, and one plan, give no invented patterns", () => {
  const none = summarize([]);
  assert.equal(none.plans, 0);
  assert.deepEqual([none.distance, none.duration], [{ total: 0, count: 0 }, { total: 0, count: 0 }]);
  assert.deepEqual([none.fares, none.rides, none.topPairs], [[], [], []]);
  assert.equal(none.months.length, 6);

  const one = summarize([row("2026-11-02T06:00:00Z")]);
  assert.equal(one.plans, 1);
  assert.deepEqual(one.rides.map(({ label, count, percent }) => [label, count, percent]), [["Uber Go", 1, 100]]);

  for (const { busiestWeekday, busiestTime, topPairs, comparison } of [none, one]) {
    assert.deepEqual([busiestWeekday, busiestTime, topPairs], [null, null, []]);
    assert.deepEqual([comparison.plansPercent, comparison.distancePercent], [null, null]);
  }
});

test("rides are counted, with unrecorded ones left out and counted apart", () => {
  const vehicle = (provider, label) => ({ vehicle: { provider, vehicleType: "go", label } });
  const { rides, unknownRides } = summarize([
    ...times(2, () => row("2026-11-02T06:00:00Z", vehicle("bolt", "Bolt"))),
    ...times(4, () => row("2026-11-02T06:00:00Z")),
    row("2026-11-02T06:00:00Z", vehicle("lyft", "Lyft")),
    row("2026-11-02T06:00:00Z", { vehicle: null }),
  ]);

  assert.deepEqual(rides.map(({ label, count, percent }) => [label, count, percent]), [
    ["Uber Go", 4, 57], ["Bolt", 2, 29], ["Lyft", 1, 14],
  ]);
  assert.equal(unknownRides, 1);
});

test("patterns need at least two plans and a clear leader, in local time", () => {
  const { topPairs, busiestWeekday, busiestTime } = summarize([
    row("2026-11-01T19:00:00Z"), // Monday 01:00 in Dhaka, Sunday in UTC
    row("2026-11-02T02:00:00Z"), // Monday 08:00
    row("2026-11-03T03:00:00Z", { origin: B, destination: A }), // Tuesday 09:00
    row("2026-11-04T04:00:00Z", { origin: { ...A, lat: 23.746_51 } }), // Wednesday 10:00, and the same pin
    row("2026-11-05T11:00:00Z", { origin: null }), // Thursday 17:00
  ]);

  assert.deepEqual(busiestWeekday, { weekday: 1, count: 2 });
  assert.deepEqual(busiestTime, { time: "morning", count: 3 });
  // The way back is a different trip, and one without a place isn't guessed.
  assert.deepEqual(topPairs, [{ origin: A.label, destination: B.label, count: 3 }]);

  const tied = summarize([
    ...times(2, () => row("2026-11-02T02:00:00Z")),
    ...times(2, () => row("2026-11-03T12:00:00Z")),
  ]);
  assert.equal(tied.busiestWeekday, null);
  assert.equal(tied.busiestTime, null);

  // The edges of each part of the day, and after the clocks change in London.
  const at = (date, rest) => summarize(times(2, () => row(date, rest)), date.slice(0, 7)).busiestTime?.time;
  assert.deepEqual(
    ["2026-11-10T22:59:00Z", "2026-11-10T23:00:00Z", "2026-11-10T06:00:00Z", "2026-11-10T11:00:00Z", "2026-11-10T15:00:00Z"].map((date) => at(date)),
    ["night", "morning", "afternoon", "evening", "night"],
  );
  const london = { timeZone: "Europe/London", country: "UK" };
  assert.equal(at("2026-10-24T11:30:00Z", london), "afternoon");
  assert.equal(at("2026-10-26T11:30:00Z", london), "morning");
});

test("the result doesn't depend on the order of the plans", () => {
  const rows = [
    row("2026-11-02T06:00:00Z", { vehicle: { provider: "bolt", vehicleType: "go", label: "Bolt" } }),
    row("2026-11-03T06:00:00Z"),
    row("2026-10-03T06:00:00Z", { country: "US", timeZone: "America/New_York" }),
    row("2026-11-04T06:00:00Z", { country: "US", timeZone: "America/New_York" }),
    row("2026-11-05T06:00:00Z", { country: "UK", timeZone: "Europe/London" }),
  ];
  assert.deepEqual(summarize([...rows].reverse()), summarize(rows));
});

// ── Compared with the month before ──

test("part of this month is compared with the same days of the last one", () => {
  const on = (day, rest) => row(`2026-${day}T06:00:00Z`, rest);
  const now = new Date("2026-11-10T06:00:00Z");
  const rows = [
    on("11-01"), on("11-10"), on("11-11"), on("11-25"),
    on("10-01"), on("10-05"), on("10-10"), on("10-11"), on("10-31"),
  ];

  const { comparison, plans } = summarize(rows, "2026-11", now);
  // The whole month counts in the overview, including trips still to come.
  assert.equal(plans, 4);
  assert.equal(comparison.previousMonth, "2026-10");
  assert.equal(comparison.throughDay, 10);
  assert.deepEqual([comparison.current.plans, comparison.previous.plans], [2, 3]);
  assert.equal(comparison.plansPercent, -33);
  assert.equal(comparison.distancePercent, -33);

  // A month that is over is compared in full.
  const october = summarize([...rows, ...times(4, () => on("09-30"))], "2026-10", now).comparison;
  assert.equal(october.throughDay, null);
  assert.deepEqual([october.current.plans, october.previous.plans, october.plansPercent], [5, 4, 25]);
});

test("months of different lengths are compared as far as the shorter one", () => {
  const through = (now) => {
    const date = new Date(now);
    return summarize([], now.slice(0, 7), date).comparison.throughDay;
  };

  assert.equal(through("2026-03-31T06:00:00Z"), 28);
  assert.equal(through("2028-03-31T06:00:00Z"), 29);
  assert.equal(through("2026-03-15T06:00:00Z"), 15);
  assert.equal(through("2026-12-31T06:00:00Z"), 30);
  assert.equal(through("2026-11-30T06:00:00Z"), 30);

  // On 31 March, the 29th to 31st have nothing in February to match.
  const rows = [row("2026-03-28T06:00:00Z"), row("2026-03-29T06:00:00Z"), row("2026-03-31T06:00:00Z"), row("2026-02-28T06:00:00Z")];
  const { comparison, plans } = summarize(rows, "2026-03", new Date("2026-03-31T06:00:00Z"));
  assert.deepEqual([plans, comparison.current.plans, comparison.previous.plans], [3, 1, 1]);

  // What today is depends on where the user is.
  const turn = new Date("2026-11-14T20:00:00Z");
  assert.equal(summarize([], "2026-11", turn, DHAKA).comparison.throughDay, 15);
  assert.equal(summarize([], "2026-11", turn, "America/New_York").comparison.throughDay, 14);
});

test("a percentage needs three plans last month, and every distance", () => {
  const compare = (current, previous, rest = {}) =>
    summarize([
      ...times(current, () => row("2026-10-05T06:00:00Z", rest.current)),
      ...times(previous, () => row("2026-09-05T06:00:00Z", rest.previous)),
    ], "2026-10").comparison;

  assert.equal(compare(6, 3).plansPercent, 100);
  assert.equal(compare(3, 3).plansPercent, 0);
  assert.equal(compare(0, 3).plansPercent, -100);
  assert.equal(compare(6, 2).plansPercent, null);
  assert.equal(compare(6, 0).plansPercent, null);
  // Both numbers are always there.
  assert.deepEqual([compare(6, 2).current.plans, compare(6, 2).previous.plans], [6, 2]);

  for (const missing of [{ current: { distanceKm: null } }, { previous: { distanceKm: null } }]) {
    const { plansPercent, distancePercent } = compare(6, 3, missing);
    assert.equal(plansPercent, 100);
    assert.equal(distancePercent, null);
  }

  // The oldest month that can be viewed still has one to compare with.
  const oldest = summarize([row("2026-06-05T06:00:00Z"), ...times(4, () => row("2026-05-05T06:00:00Z"))], "2026-06");
  assert.equal(oldest.comparison.previous.plans, 4);
  assert.equal(oldest.months[0].month, "2026-06");
});

// ── Loading ──

test("a trip searched for on 30 November and leaving on 1 December is December's", async () => {
  const store = collection([scheduled("turn", "2026-11-30T10:00:00Z", "2026-12-01T03:00:00Z")]);
  const now = new Date("2026-12-10T06:00:00Z");

  assert.equal((await store.summary("2026-12", { now })).plans, 1);
  assert.equal((await store.summary("2026-11", { now })).plans, 0);
  assert.equal((await store.list({ from: "2026-12-01", to: "2026-12-31" })).trips.length, 1);
  assert.equal((await store.list({ from: "2026-11-01", to: "2026-11-30" })).trips.length, 0);

  const [listed] = (await store.list({})).trips;
  assert.equal(listed.tripDate, "2026-12-01T03:00:00.000Z");
  assert.equal(listed.selectedAt, "2026-11-30T10:00:00.000Z");
});

test("a trip is found however far ahead it was scheduled", async () => {
  // Today's limit is 5 days. It was 7, and the records from then are still here.
  for (const searched of ["2026-11-25T06:00:00Z", "2026-11-24T06:00:00Z", "2026-11-10T06:00:00Z", "2026-01-01T06:00:00Z"]) {
    const store = collection([scheduled("ahead", searched, "2026-12-01T06:00:00Z")]);
    assert.equal((await store.list({ from: "2026-12-01", to: "2026-12-01" })).trips.length, 1, searched);
    assert.equal((await store.list({ to: "2026-11-30" })).trips.length, 0, searched);
  }

  // And one whose time was a few minutes before its search, as some are.
  const early = collection([scheduled("early", "2026-12-01T18:02:00Z", "2026-12-01T17:58:00Z")]);
  assert.equal((await early.list({ from: "2026-12-01", to: "2026-12-01" })).trips.length, 1);

  // Searched for in the oldest month's past, leaving in the first one read.
  const oldest = collection([scheduled("old", "2026-04-20T06:00:00Z", "2026-05-01T06:00:00Z")]);
  assert.equal((await oldest.summary("2026-06")).comparison.previous.plans, 1);
});

test("a day's first and last trips are found, whatever the UTC date is", async () => {
  const newYork = { country: "US", timeZone: "America/New_York" };
  const cases = [
    // 1 December, 00:30 in Dhaka, is still 30 November in UTC.
    ["2026-12-01", "2026-11-30T18:30:00Z", {}],
    // 30 November, 23:30 in New York, is already 1 December in UTC.
    ["2026-11-30", "2026-12-01T04:30:00Z", newYork],
  ];

  for (const [day, at, zone] of cases) {
    const store = collection([
      plan("now", at, zone),
      // Searched for long before, so only the departure can match.
      scheduled("scheduled", "2026-11-20T06:00:00Z", at, zone),
    ]);
    const { trips } = await store.list({ from: day, to: day });
    assert.deepEqual(trips.map(({ id }) => id).sort(), ["now", "scheduled"], day);
  }
});

test("plans outside the dates can't push out ones inside", async () => {
  // The filter reads a day past its end for time zones. These 150 are all on
  // the next day, and used to fill the list's 100 places before being removed.
  const after = times(150, (index) => plan(`after-${index}`, new Date(Date.parse("2026-11-11T06:00:00Z") + index * 1000).toISOString()));
  const inside = times(5, (index) => plan(`inside-${index}`, `2026-11-10T0${index}:00:00Z`));
  const store = collection([...after, ...inside]);

  const page = await store.list({ from: "2026-11-10", to: "2026-11-10" });
  assert.deepEqual(page.trips.map(({ id }) => id).sort(), inside.map(({ _id }) => _id).sort());
  assert.equal(page.truncated, false);
});

test("the list goes by trip date, latest first, with undated plans last", async () => {
  const store = collection([
    plan("now", "2026-11-20T06:00:00Z"),
    scheduled("later", "2026-11-19T06:00:00Z", "2026-11-23T06:00:00Z"),
    plan("undated", null, { selectedAt: null }),
    plan("undated-too", null, { selectedAt: null }),
    plan("older", "2026-11-18T06:00:00Z"),
  ]);

  const all = await store.list({});
  assert.deepEqual(all.trips.map(({ id }) => id).slice(0, 3), ["later", "now", "older"]);
  assert.equal(all.trips[3].tripDate, null);
  // Nothing says when those were, so they are in no month or date range.
  assert.equal((await store.list({ from: "2000-01-01" })).trips.length, 3);
  assert.equal((await store.summary()).plans, 3);

  assert.deepEqual(store.queries[0].sort, { createdAt: -1 });
  for (const { select } of store.queries) assert.doesNotMatch(select, /routeOptions|selectedRoute|coords|legs/);
});

test("the list and the summary agree on every month", async () => {
  const zones = [["BD", DHAKA], ["UK", "Europe/London"], ["US", "America/New_York"], ["US", "America/Los_Angeles"], ["BD", "Mars/Base"], [undefined, undefined]];
  // Plans every 31 hours, so they fall at all times of day, with every third
  // one scheduled for up to a week later. All of it around the month ends.
  const records = times(90, (index) => {
    const created = Date.parse("2026-07-28T00:30:00Z") + index * 31 * 3_600_000;
    const [country, timeZone] = zones[index % zones.length];
    const at = new Date(created).toISOString();
    return index % 3 === 0
      ? scheduled(`p${index}`, at, new Date(created + ((index % 7) + 1) * 86_400_000).toISOString(), { country, timeZone })
      : plan(`p${index}`, at, { country, timeZone });
  });
  const store = collection(records);

  for (const month of insights.getSummaryMonths(NOW, DHAKA)) {
    const summary = await store.summary(month);
    const { trips, truncated } = await store.list({ from: `${month}-01`, to: `${month}-${insights.getDaysInMonth(month)}` });

    assert.equal(truncated, false);
    assert.equal(summary.plans, trips.length, month);
    assert.equal(summary.months.find((entry) => entry.month === month).plans, trips.length);
    assert.equal(summary.distance.total, trips.reduce((total, trip) => total + trip.distanceKm, 0));
    for (const { country, plans, low } of summary.fares) {
      const inCountry = trips.filter((trip) => trip.country === country);
      assert.equal(plans, inCountry.length);
      assert.equal(low, inCountry.reduce((total, trip) => total + trip.fareLow, 0));
    }
  }
});

test("1,000 plans are added up, and 1,001 give no totals instead of partial ones", async () => {
  const make = (count) => times(count, (index) => plan(`p${index}`, new Date(Date.parse("2026-11-01T00:00:00Z") + index * 60_000).toISOString()));

  const full = collection(make(1000));
  const summary = await full.summary();
  assert.equal(summary.plans, 1000);
  assert.equal(summary.distance.total, 10_000);
  assert.equal(full.queries[0].limit, 1001);

  assert.equal(await collection(make(1001)).summary(), null);

  // The list has its own limit, and says when it has left plans out.
  const page = await collection(make(1001)).list({});
  assert.deepEqual([page.trips.length, page.truncated, page.summary.tripCount], [100, true, 100]);
});

test("values that can't be used are missing, not zero", () => {
  const { toPlanRow } = load("lib/trip-insights-loader.ts", { "@/lib/mongodb": async () => {}, "@/models/TripHistory": {} });
  const at = "2026-11-10T06:00:00Z";
  const vehicle = (rest) => ({ selectedVehicle: { ...plan("x", at).selectedVehicle, ...rest } });

  assert.deepEqual(toPlanRow(plan("x", at)), {
    date: "2026-11-10T06:00:00.000Z", timeZone: DHAKA, country: "BD", distanceKm: 10, durationMin: 30,
    fare: { low: 90, high: 110 }, vehicle: { provider: "uber", vehicleType: "go", label: "Uber Go" }, origin: A, destination: B,
  });
  assert.equal(toPlanRow(plan("x", null)), null);
  assert.equal(toPlanRow(plan("x", at, { timeZone: "Mars/Base" })).timeZone, DHAKA);
  assert.equal(toPlanRow(plan("x", at, { country: "US", timeZone: DHAKA })).timeZone, "America/New_York");

  for (const value of [null, undefined, 0, -5, Number.NaN, Infinity, "10"]) {
    const bad = toPlanRow(plan("x", at, { distanceKm: value, durationMin: value }));
    assert.deepEqual([bad.distanceKm, bad.durationMin], [null, null], String(value));
  }
  for (const fare of [[null, 110], [90, null], [110, 90], [-1, 10], [0, 0], [Number.NaN, 10], ["90", "110"]]) {
    assert.equal(toPlanRow(plan("x", at, vehicle({ estimatedFareLow: fare[0], estimatedFareHigh: fare[1] }))).fare, null, String(fare));
  }
  for (const missing of [{ provider: null }, { vehicleType: "" }, { displayName: undefined }]) {
    assert.equal(toPlanRow(plan("x", at, vehicle(missing))).vehicle, null);
  }
  for (const place of [null, "Dhanmondi", { label: "A" }, { label: "", lat: 1, lng: 1 }, { label: "A", lat: 99, lng: 1 }]) {
    assert.equal(toPlanRow(plan("x", at, { origin: place })).origin, null);
  }
});

// ── The endpoint ──

async function ask(search, { records = [], userId = "user", country = "BD", fail = false } = {}) {
  const asked = [];
  const { GET } = load("app/api/trip-input/insights/route.ts", {
    "next/server": { NextResponse: { json: (body, init) => Response.json(body, init) } },
    "@/lib/auth": { auth: { api: { getSession: async () => (userId ? { user: { id: userId } } : null) } } },
    "@/lib/user-country": { getUserCountry: async () => country },
    "@/lib/trip-insights-loader": {
      getMonthlySummary: async (...args) => {
        asked.push(args);
        if (fail) throw new Error("secret database detail");
        return collection(records).summary(args[1], { userId: args[0], now: args[2], timeZone: args[3] });
      },
    },
  });
  const warn = console.warn;
  console.warn = () => {};
  try {
    const response = await GET(new Request(`http://localhost/api/trip-input/insights${search}`));
    return { status: response.status, headers: response.headers, body: await response.json(), asked };
  } finally {
    console.warn = warn;
  }
}

test("the endpoint needs a session, checks the month, and is never stored", async () => {
  const months = insights.getSummaryMonths(new Date(), DHAKA);

  const current = await ask("");
  assert.equal(current.status, 200);
  assert.deepEqual(current.body.months, months);
  assert.equal(current.body.month, months[0]);
  assert.equal(current.body.planLimit, 1000);
  assert.equal((await ask(`?month=${months[5]}`)).body.month, months[5]);

  const signedOut = await ask("", { userId: null });
  assert.equal(signedOut.status, 401);
  assert.equal(signedOut.asked.length, 0);

  const refused = [insights.shiftMonth(months[0], 1), insights.shiftMonth(months[0], -6), "2026-13", "2026-1", "november", "", "2026-11-01"];
  for (const month of refused) {
    const response = await ask(`?month=${encodeURIComponent(month)}`);
    assert.equal(response.status, 400, month);
    assert.match(response.body.message, /this month or one of the previous 5/);
    assert.equal(response.asked.length, 0);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
  }
  for (const response of [current, signedOut]) assert.equal(response.headers.get("cache-control"), "private, no-store");

  const failed = await ask("", { fail: true });
  assert.equal(failed.status, 500);
  assert.ok(failed.body.requestId);
  assert.doesNotMatch(JSON.stringify(failed.body), /secret/);

  // This month is the one where the user is.
  assert.equal((await ask("", { country: "US" })).asked[0][3], "America/New_York");
});

test("one user never gets another's plans", async () => {
  const month = insights.getSummaryMonths(new Date(), DHAKA)[0];
  const records = [
    ...times(2, (index) => plan(`mine-${index}`, `${month}-01T06:00:00Z`)),
    ...times(5, (index) => plan(`theirs-${index}`, `${month}-01T06:00:00Z`, { userId: "someone-else" })),
  ];

  assert.equal((await ask("", { records })).body.summary.plans, 2);
  assert.equal((await ask("", { records, userId: "someone-else" })).body.summary.plans, 5);
  assert.equal((await ask("", { records, userId: "nobody" })).body.summary.plans, 0);
  // Only the session says who is asking.
  const named = await ask(`?userId=someone-else&month=${month}`, { records });
  assert.equal(named.asked[0][0], "user");
  assert.equal(named.body.summary.plans, 2);

  // The same goes for the query itself.
  const store = collection(records);
  await store.summary(month);
  await store.list({ from: "2026-01-01" });
  for (const { filter } of store.queries) {
    assert.equal(filter.userId, "user");
    assert.deepEqual(filter.selectedVehicle, { $ne: null });
  }
});

// ── The page ──

test("the view and month are kept in the address", () => {
  const at = (query) => readHistoryLocation(new URLSearchParams(query));

  assert.deepEqual(at(""), { view: "plans", month: null });
  assert.deepEqual(at("view=searches&month=2026-10"), { view: "searches", month: null });
  assert.deepEqual(at("view=monthly"), { view: "monthly", month: null });
  assert.deepEqual(at("view=monthly&month=2026-10"), { view: "monthly", month: "2026-10" });
  for (const month of ["2026-13", "2026-00", "2026-1", "x", "2026-10-01", "<script>"]) {
    assert.deepEqual(at(new URLSearchParams({ view: "monthly", month })), { view: "monthly", month: null }, month);
  }
  assert.deepEqual(at("view=constructor"), { view: "plans", month: null });

  for (const location of [{ view: "plans", month: null }, { view: "searches", month: null }, { view: "monthly", month: null }, { view: "monthly", month: "2026-10" }]) {
    assert.deepEqual(at(writeHistoryLocation(location)), location);
  }
  assert.equal(writeHistoryLocation({ view: "plans", month: "2026-10" }), "");
});

test("the summary is described as plans and estimates, never as spending", () => {
  const screen = read("components/activity/MonthlySummary.tsx");
  const visible = screen.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");

  assert.match(screen, /Your planned trips/);
  assert.match(screen, /Based on saved plans and estimated fares, not trips taken or money spent\./);
  assert.match(screen, /If you saved two plans for the same journey, both are counted\./);
  assert.doesNotMatch(visible.replace("not trips taken or money spent", ""), /\b(spent|spending|paid|receipt|trips taken|journeys taken)\b/i);
  // It says why there are no totals, instead of showing some of them.
  assert.match(screen, /No totals are shown, because they would leave some plans out/);
});

test("charts are tables, with every value as text", () => {
  const screen = read("components/activity/MonthlySummary.tsx");

  assert.equal(screen.match(/<table /g).length, 3);
  assert.equal(screen.match(/<caption /g).length, 3);
  assert.doesNotMatch(screen, /<td[^>]*>\s*<Bar/);
  assert.match(screen, /function Bar\([\s\S]*?<span aria-hidden="true"/);
  // The selected month is named, not only coloured.
  assert.match(screen, /\{selected && <span[^>]*>Selected<\/span>\}/);
  const { dependencies } = JSON.parse(read("package.json"));
  assert.equal(Object.keys(dependencies).some((name) => /chart|recharts|d3|visx/.test(name)), false);
});

test("the history page loads the summary only when it is open", () => {
  const list = read("components/TripHistoryList.tsx");

  assert.match(list, /view === 'monthly' \? \(\s*<MonthlySummary/);
  assert.doesNotMatch(list, /\/api\/trip-input\/insights/);
  assert.match(list, /window\.history\.replaceState/);
  // Rows show the trip's date, with when it was saved kept apart.
  assert.match(list, /trip\.tripDate \? formatTripDateTime\(trip\.tripDate/);
  assert.match(list, /Saved on \{formatTripDateTime\(trip\.selectedAt/);

  const summary = read("components/activity/MonthlySummary.tsx");
  assert.match(summary, /<LoadError[\s\S]*?onRetry=\{retry\}/);
  assert.match(summary, /ref=\{regionRef\} tabIndex=\{-1\}/);
  // Both screens read plans in one place.
  for (const file of ["lib/trip-history.ts", "lib/trip-insights-loader.ts"]) assert.match(read(file), /await findSavedPlans\(userId, \{/);
  for (const file of ["lib/trip-insights.ts", "lib/trip-date.ts", "lib/history-view.ts"]) assert.doesNotMatch(read(file), /import "server-only"/);
});
