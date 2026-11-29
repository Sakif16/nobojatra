import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { load, root } from "./support/load.mjs";

const schedule = load("lib/reminder-schedule.ts");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const id = (number) => number.toString(16).padStart(24, "0");
const ids = { Types: { ObjectId: { isValid: (value) => /^[a-f0-9]{24}$/.test(String(value)) } } };
const iso = (value) => (value ? new Date(value).toISOString() : null);

// ── A database that does one thing at a time ──

const same = (a, b) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : String(a ?? null) === String(b ?? null));

/** Applies every condition, and fails on one it doesn't know. */
function matches(record, filter) {
  return Object.entries(filter).every(([field, expected]) => {
    if (field === "$or") return expected.some((part) => matches(record, part));
    assert.ok(!field.startsWith("$"), `unknown operator ${field}`);
    const actual = record[field] ?? null;
    if (expected === null || typeof expected !== "object" || expected instanceof Date) return same(actual, expected);
    return Object.entries(expected).every(([operator, value]) => {
      // As in MongoDB, comparing with null never matches.
      if (operator === "$lte") return actual !== null && actual <= value;
      if (operator === "$gt") return actual !== null && actual > value;
      if (operator === "$in") return value.some((item) => same(actual, item));
      assert.fail(`unknown operator ${operator}`);
    });
  });
}

function update(record, changes) {
  for (const operator of Object.keys(changes)) assert.ok(["$set", "$inc"].includes(operator), operator);
  Object.assign(record, structuredClone(changes.$set ?? {}));
  for (const [field, by] of Object.entries(changes.$inc ?? {})) record[field] += by;
}

/**
 * A collection whose operations each happen in one step, as in MongoDB, with
 * other work free to run in between. `hooks.before` and `hooks.after` run
 * around each operation and can throw, as if the server had stopped there.
 */
function collection(name, { unique, defaults = {}, hooks, log }) {
  const rows = [];
  let nextId = name.charCodeAt(0) * 1000;

  const run = async (operation, filter, work) => {
    await null;
    log.push({ name, operation, filter });
    await hooks.before?.(name, operation, filter);
    const result = work();
    await hooks.after?.(name, operation, filter);
    return structuredClone(result);
  };
  /** A query that can be awaited, with or without `lean()`. */
  const query = (operation, filter, work) => {
    const state = { sort: {}, limit: Infinity };
    const go = () => run(operation, filter, () => work(state));
    const chain = {
      select: () => chain,
      sort: (order) => ((state.sort = order), chain),
      limit: (count) => ((state.limit = count), chain),
      lean: go,
      then: (resolve, reject) => go().then(resolve, reject),
    };
    return chain;
  };
  const insert = (document) => {
    const duplicate = unique && rows.some((row) => unique.every((field) => same(row[field], document[field])));
    if (duplicate) throw Object.assign(new Error("duplicate"), { code: 11000 });
    const row = { _id: id((nextId += 1)), ...structuredClone(defaults), ...structuredClone(document) };
    rows.push(row);
    return row;
  };
  const one = (filter) => rows.find((row) => matches(row, filter)) ?? null;
  const remove = (found) => {
    for (const row of found) rows.splice(rows.indexOf(row), 1);
    return { deletedCount: found.length };
  };

  return {
    rows,
    init: async () => {},
    create: (document) => run("create", document, () => insert(document)),
    find: (filter) =>
      query("find", filter, ({ sort, limit }) =>
        rows
          .filter((row) => matches(row, filter))
          .sort((a, b) => {
            for (const [field, direction] of Object.entries(sort)) {
              const difference = (a[field] ? +new Date(a[field]) : 0) - (b[field] ? +new Date(b[field]) : 0);
              if (difference) return difference * direction;
            }
            return 0;
          })
          .slice(0, limit)),
    findOne: (filter) => query("findOne", filter, () => one(filter)),
    exists: (filter) => run("exists", filter, () => (one(filter) ? { _id: one(filter)._id } : null)),
    countDocuments: (filter) => run("countDocuments", filter, () => rows.filter((row) => matches(row, filter)).length),
    findOneAndUpdate: (filter, changes, options = {}) =>
      query("findOneAndUpdate", filter, () => {
        const found = one(filter);
        if (options.upsert) {
          assert.deepEqual(Object.keys(changes), ["$setOnInsert"]);
          return found
            ? { lastErrorObject: { updatedExisting: true }, value: found }
            : { lastErrorObject: { updatedExisting: false }, value: insert({ ...filter, ...changes.$setOnInsert }) };
        }
        assert.equal(options.returnDocument, "after");
        if (found) update(found, changes);
        return found;
      }),
    updateOne: (filter, changes) =>
      run("updateOne", filter, () => {
        const found = one(filter);
        if (found) update(found, changes);
        return { matchedCount: found ? 1 : 0 };
      }),
    updateMany: (filter, changes) =>
      run("updateMany", filter, () => {
        const found = rows.filter((row) => matches(row, filter));
        for (const row of found) update(row, changes);
        return { matchedCount: found.length };
      }),
    deleteOne: (filter) => run("deleteOne", filter, () => remove(rows.filter((row) => matches(row, filter)).slice(0, 1))),
    deleteMany: (filter) => run("deleteMany", filter, () => remove(rows.filter((row) => matches(row, filter)))),
  };
}

const PLACES = {
  origin: { label: "Dhanmondi, Dhaka" },
  destination: { label: "Gulshan 1, Dhaka" },
  country: "BD",
  timeZone: "Asia/Dhaka",
};
const SAVED = id(1);
const SCHEDULED = id(2);

/** The app's reminder code over one database, with a clock the test sets. */
function setup(start = "2026-11-30T02:00:00Z") {
  const hooks = {};
  const log = [];
  const options = { hooks, log };
  const TripReminder = collection("TripReminder", {
    ...options,
    unique: ["userId", "kind", "targetId"],
    defaults: { enabled: true, revision: 1, leaseToken: null, leaseUntil: null, completedAt: null, weekly: null },
  });
  const Alert = collection("Alert", {
    ...options,
    unique: ["userId", "dedupeKey"],
    defaults: { readAt: null, snoozedUntil: null },
  });
  const SavedTrip = collection("SavedTrip", options);
  const TripHistory = collection("TripHistory", options);
  SavedTrip.rows.push({ _id: SAVED, userId: "owner", name: "Commute", ...PLACES });

  const failures = [];
  const mocks = {
    mongoose: ids,
    "@/lib/mongodb": async () => {},
    "@/lib/error-reporting": {
      reportFailure: (feature, provider, error) => (failures.push({ feature, error }), "request"),
      withRequestLogging: (feature, provider, handler) => handler,
    },
    "@/models/TripReminder": TripReminder,
    "@/models/Alert": Alert,
    "@/models/SavedTrip": SavedTrip,
    "@/models/TripHistory": TripHistory,
  };
  const reminders = load("lib/reminders.ts", mocks);
  const state = { now: new Date(start) };
  const clock = () => new Date(state.now);

  return {
    hooks, log, failures, mocks, reminders, state, clock, TripReminder, Alert, SavedTrip, TripHistory,
    sync: load("lib/reminder-sync.ts", mocks),
    at: (time) => (state.now = new Date(time)),
    check: (userId = "owner") => reminders.deliverDueReminders(userId, clock),
    schedule(departure, { _id = SCHEDULED, userId = "owner", ...rest } = {}) {
      TripHistory.rows.push({ _id, userId, departureMode: "scheduled", scheduledAt: new Date(departure), ...PLACES, ...rest });
      return _id;
    },
    remindScheduled: (leadMinutes = 30, targetId = SCHEDULED, userId = "owner") =>
      reminders.createReminder(userId, { kind: "scheduled", targetId, leadMinutes, weekly: null }, clock()),
    remindSaved: (weekly, leadMinutes = 30, targetId = SAVED, userId = "owner") =>
      reminders.createReminder(userId, { kind: "saved", targetId, leadMinutes, weekly }, clock()),
    edit: (reminderId, patch, userId = "owner") => reminders.updateReminder(userId, reminderId, patch, clock()),
  };
}

/** Runs `work` once, just before or after the given operation. */
function once(hooks, when, name, operation, work) {
  let done = false;
  hooks[when] = async (onName, onOperation) => {
    if (done || onName !== name || onOperation !== operation) return;
    done = true;
    await work();
  };
}

const refuses = (promise, status, message) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.statusCode, status, error.message);
    assert.match(error.userMessage, message);
    return true;
  });

// ── When reminders run ──

test("weekly departures are in local time, across clock changes", () => {
  const next = (days, time, timeZone, after) => iso(schedule.getNextWeeklyDeparture({ days, time, timeZone }, new Date(after)));

  // 30 November 2026 is a Monday.
  assert.equal(next([1], "08:30", "Asia/Dhaka", "2026-11-30T02:29:59Z"), "2026-11-30T02:30:00.000Z");
  assert.equal(next([1], "08:30", "Asia/Dhaka", "2026-11-30T02:30:00Z"), "2026-12-07T02:30:00.000Z");
  assert.equal(next([1, 3], "08:30", "Asia/Dhaka", "2026-11-30T02:30:00Z"), "2026-12-02T02:30:00.000Z");
  // Already Monday in Dhaka, and still Sunday in New York.
  assert.equal(next([1], "03:00", "Asia/Dhaka", "2026-11-29T20:00:00Z"), "2026-11-29T21:00:00.000Z");
  assert.equal(next([0], "23:00", "America/New_York", "2026-11-30T03:00:00Z"), "2026-11-30T04:00:00.000Z");
  // Across the new year.
  assert.equal(next([5], "09:00", "Europe/London", "2026-12-31T12:00:00Z"), "2027-01-01T09:00:00.000Z");

  // The clocks go forward on 28 March 2027 in London, and back on 31 October.
  assert.equal(next([1], "08:30", "Europe/London", "2027-03-22T12:00:00Z"), "2027-03-29T07:30:00.000Z");
  assert.equal(next([1], "08:30", "Europe/London", "2027-10-25T12:00:00Z"), "2027-11-01T08:30:00.000Z");
  assert.equal(next([1], "08:30", "America/New_York", "2027-03-08T14:00:00Z"), "2027-03-15T12:30:00.000Z");
  assert.equal(next([1], "08:30", "America/New_York", "2027-11-01T14:00:00Z"), "2027-11-08T13:30:00.000Z");
});

test("a skipped time moves to the first minute after the gap, and a repeated one is the first", () => {
  const next = (time, timeZone, after) => iso(schedule.getNextWeeklyDeparture({ days: [0], time, timeZone }, new Date(after)));

  for (const time of ["01:00", "01:30", "01:59"]) {
    assert.equal(next(time, "Europe/London", "2027-03-27T12:00:00Z"), "2027-03-28T01:00:00.000Z", time);
  }
  assert.equal(next("02:30", "America/New_York", "2027-03-13T12:00:00Z"), "2027-03-14T07:00:00.000Z");
  // The week after, it is at its own time again.
  assert.equal(next("01:30", "Europe/London", "2027-03-28T01:00:00Z"), "2027-04-04T00:30:00.000Z");

  // 01:30 is at 00:30Z and again at 01:30Z. Only the first counts.
  assert.equal(next("01:30", "Europe/London", "2027-10-30T12:00:00Z"), "2027-10-31T00:30:00.000Z");
  assert.equal(next("01:30", "Europe/London", "2027-10-31T00:30:00Z"), "2027-11-07T01:30:00.000Z");
  assert.equal(next("01:30", "America/New_York", "2027-11-06T12:00:00Z"), "2027-11-07T05:30:00.000Z");
});

test("choices are checked, and the time left is never zero", () => {
  const { parseWeeklyChoice, getUsableLeads, formatTimeLeft, formatMinutes } = schedule;

  assert.deepEqual(parseWeeklyChoice([3, 1, 1], "08:30"), { ok: true, value: { days: [1, 3], time: "08:30" } });
  for (const days of [undefined, null, [], "1", [7], [-1], [1.5], ["1"], [1, null], [0, 1, 2, 3, 4, 5, 6, 0]]) {
    assert.deepEqual(parseWeeklyChoice(days, "08:30"), { ok: false, message: "Choose at least one day." }, JSON.stringify(days));
  }
  for (const time of [undefined, null, "", "24:00", "8:30", "08:60", "08:30:00", 830]) {
    assert.deepEqual(parseWeeklyChoice([1], time), { ok: false, message: "Choose a time." }, String(time));
  }

  const now = new Date("2026-11-30T02:00:00Z");
  const leads = (minutes) => getUsableLeads(new Date(now.getTime() + minutes * MINUTE), now);
  assert.deepEqual([leads(121), leads(120), leads(31), leads(30), leads(15)], [[15, 30, 60, 120], [15, 30, 60], [15, 30], [15], []]);

  const left = (ms) => formatTimeLeft(new Date(now.getTime() + ms), now);
  assert.deepEqual([left(12 * MINUTE), left(11.2 * MINUTE), left(MINUTE), left(1000), left(0)], ["12 minutes", "12 minutes", "1 minute", "1 minute", "1 minute"]);
  assert.deepEqual([15, 60, 61, 105, 120].map(formatMinutes), ["15 minutes", "1 hour", "1 hour 1 minute", "1 hour 45 minutes", "2 hours"]);
});

// ── Turning them on, and changing them ──

test("the server works out the next run, from the trip", async () => {
  const app = setup();
  app.schedule("2026-11-30T05:00:00Z");

  const scheduled = await app.remindScheduled(60);
  assert.deepEqual(
    [scheduled.nextDepartureAt, scheduled.nextRunAt, scheduled.weekly, scheduled.enabled, scheduled.revision],
    ["2026-11-30T05:00:00.000Z", "2026-11-30T04:00:00.000Z", null, true, 1],
  );

  // It is 08:00 on Monday in Dhaka, so 08:30 today is too soon for 30 minutes.
  const saved = await app.remindSaved({ days: [1], time: "08:30" });
  assert.deepEqual(saved.weekly, { days: [1], time: "08:30", timeZone: "Asia/Dhaka" });
  assert.deepEqual([saved.nextDepartureAt, saved.nextRunAt], ["2026-12-07T02:30:00.000Z", "2026-12-07T02:00:00.000Z"]);
  // But not for 15.
  assert.equal((await app.edit(saved.id, { leadMinutes: 15 })).nextRunAt, "2026-11-30T02:15:00.000Z");
});

test("a reminder that would be too late is refused, with the ones that still work", async () => {
  const app = setup();
  app.schedule("2026-11-30T02:40:00Z");

  for (const [lead, words] of [[60, /1 hour before/], [120, /2 hours before/]]) {
    await assert.rejects(app.remindScheduled(lead), (error) => {
      assert.deepEqual([error.statusCode, error.leadOptions], [400, [15, 30]]);
      assert.match(error.userMessage, words);
      assert.match(error.userMessage, /15 minutes or 30 minutes/);
      return true;
    });
  }
  assert.equal((await app.remindScheduled(30)).nextRunAt, "2026-11-30T02:10:00.000Z");
  await app.reminders.deleteReminder("owner", app.TripReminder.rows[0]._id);

  app.at("2026-11-30T02:25:00Z");
  await refuses(app.remindScheduled(15), 400, /too soon/);
  app.at("2026-11-30T02:40:00Z");
  await refuses(app.remindScheduled(15), 400, /has passed/);
  assert.equal(app.TripReminder.rows.length, 0);
});

test("only the owner can use a trip or its reminder", async () => {
  const app = setup();
  app.schedule("2026-11-30T05:00:00Z");

  await refuses(app.remindScheduled(30, SCHEDULED, "other"), 404, /not found/);
  await refuses(app.remindSaved({ days: [1], time: "09:00" }, 30, SAVED, "other"), 404, /not found/);
  // Nor can a trip be used as the wrong kind, or one that isn't scheduled.
  await refuses(app.remindScheduled(30, SAVED), 404, /not found/);
  app.schedule("2026-11-30T05:00:00Z", { _id: id(3), departureMode: "now" });
  await refuses(app.remindScheduled(30, id(3)), 404, /not found/);
  await refuses(app.remindScheduled(30, "nope"), 404, /not found/);
  assert.equal(app.TripReminder.rows.length, 0);

  const mine = await app.remindScheduled();
  const before = structuredClone(app.TripReminder.rows);
  assert.equal(await app.edit(mine.id, { enabled: false }, "other"), null);
  assert.equal(await app.reminders.deleteReminder("other", mine.id), false);
  assert.deepEqual(await app.reminders.listReminders("other", app.clock()), []);
  app.at("2026-11-30T04:45:00Z");
  assert.equal(await app.check("other"), 0);
  assert.deepEqual(app.TripReminder.rows, before);
  assert.equal(app.Alert.rows.length, 0);
  // Every query names the user whose data it is.
  for (const { name, operation, filter } of app.log) assert.ok(filter.userId, `${name}.${operation}`);
});

test("a trip has one reminder, and a person has up to 20 active ones", async () => {
  const app = setup();
  for (let number = 0; number < 21; number += 1) app.schedule("2026-11-30T09:00:00Z", { _id: id(100 + number) });
  for (let number = 0; number < 20; number += 1) await app.remindScheduled(30, id(100 + number));

  await refuses(app.remindScheduled(30, id(120)), 409, /up to 20 active/);
  const [first] = app.TripReminder.rows;
  await app.edit(first._id, { enabled: false });
  await refuses(app.remindScheduled(30, id(101)), 409, /already has a reminder/);
  // Pausing one makes room, and then there's no room to resume it.
  await app.remindScheduled(30, id(120));
  await refuses(app.edit(first._id, { enabled: true }), 409, /up to 20 active/);
  assert.equal(first.enabled, false);

  // One-offs that have left are only waiting to be finished, so don't count.
  app.at("2026-11-30T10:00:00Z");
  assert.equal((await app.remindSaved({ days: [1], time: "20:00" })).enabled, true);
  // Another person has their own limit.
  app.SavedTrip.rows.push({ _id: id(9), userId: "other", name: "Gym", ...PLACES });
  assert.equal((await app.remindSaved({ days: [1], time: "20:00" }, 30, id(9), "other")).enabled, true);
});

test("requests at the same moment can't pass the limit, or add a second reminder", async () => {
  const app = setup();
  for (let number = 0; number < 24; number += 1) app.schedule("2026-11-30T09:00:00Z", { _id: id(100 + number) });
  for (let number = 0; number < 19; number += 1) await app.remindScheduled(30, id(100 + number));

  await Promise.allSettled([19, 20, 21, 22].map((number) => app.remindScheduled(30, id(100 + number))));
  assert.ok(app.TripReminder.rows.filter((row) => row.enabled).length <= 20);

  // The same for resuming.
  const resumed = setup();
  for (let number = 0; number < 22; number += 1) {
    resumed.schedule("2026-11-30T09:00:00Z", { _id: id(100 + number) });
    const { id: reminderId } = await resumed.remindScheduled(30, id(100 + number));
    if (number < 3) await resumed.edit(reminderId, { enabled: false });
  }
  await Promise.allSettled(resumed.TripReminder.rows.slice(0, 3).map(({ _id }) => resumed.edit(_id, { enabled: true })));
  const active = resumed.TripReminder.rows.filter((row) => row.enabled);
  assert.ok(active.length <= 20);
  for (const row of resumed.TripReminder.rows) assert.equal(row.enabled, row.nextRunAt !== null);

  const twice = setup();
  const results = await Promise.allSettled([1, 2].map(() => twice.remindSaved({ days: [1], time: "20:00" })));
  assert.deepEqual(results.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
  assert.equal(twice.TripReminder.rows.length, 1);
});

test("pausing, resuming and editing keep the next run right", async () => {
  const app = setup();
  const { id: reminderId } = await app.remindSaved({ days: [1], time: "09:00" });

  const paused = await app.edit(reminderId, { enabled: false });
  assert.deepEqual([paused.enabled, paused.nextRunAt, paused.revision], [false, null, 2]);
  app.at("2026-11-30T02:45:00Z");
  assert.equal(await app.check(), 0);

  // Editing a paused one keeps it paused.
  const edited = await app.edit(reminderId, { weekly: { days: [2], time: "10:00" }, leadMinutes: 60 });
  assert.deepEqual([edited.enabled, edited.nextRunAt, edited.leadMinutes], [false, null, 60]);
  assert.deepEqual(edited.weekly, { days: [2], time: "10:00", timeZone: "Asia/Dhaka" });

  const resumed = await app.edit(reminderId, { enabled: true });
  assert.deepEqual([resumed.enabled, resumed.nextRunAt], [true, "2026-12-01T03:00:00.000Z"]);

  await refuses(app.edit(reminderId, { leadMinutes: 15, expectedRevision: 1 }), 409, /changed elsewhere/);
  // Two edits that both read it first: one is kept, and the other is told.
  once(app.hooks, "before", "TripReminder", "findOneAndUpdate", () => app.edit(reminderId, { leadMinutes: 120 }));
  await refuses(app.edit(reminderId, { leadMinutes: 15 }), 409, /changed elsewhere/);
  assert.equal(app.TripReminder.rows[0].leadMinutes, 120);

  // Pausing works even when the trip has gone, and resuming doesn't.
  app.SavedTrip.rows.length = 0;
  assert.equal((await app.edit(reminderId, { enabled: false })).enabled, false);
  await refuses(app.edit(reminderId, { enabled: true }), 404, /not found/);
});

// ── Sending ──

test("a due reminder becomes one notification, with the real time left", async () => {
  const app = setup();
  app.schedule("2026-11-30T03:00:00Z");
  const { id: reminderId } = await app.remindScheduled(30);

  app.at("2026-11-30T02:29:59Z");
  assert.equal(await app.check(), 0);
  // The app was opened 18 minutes after it was due.
  app.at("2026-11-30T02:48:00Z");
  assert.equal(await app.check(), 1);
  assert.equal(await app.check(), 0);

  assert.equal(app.Alert.rows.length, 1);
  const [alert] = app.Alert.rows;
  assert.equal(alert.title, "Leave in 12 minutes");
  assert.equal(alert.message, "Departs Mon, Nov 30, 2026, 9:00 AM GMT+6 in Bangladesh. Dhanmondi, Dhaka → Gulshan 1, Dhaka");
  assert.equal(alert.dedupeKey, `reminder:${reminderId}:2026-11-30T03:00:00.000Z:30`);
  assert.deepEqual([alert.userId, alert.kind, alert.targetId], ["owner", "scheduled", SCHEDULED]);

  const [reminder] = app.TripReminder.rows;
  assert.deepEqual(
    [reminder.enabled, iso(reminder.completedAt), reminder.nextRunAt, reminder.leaseToken, reminder.leaseUntil],
    [false, "2026-11-30T02:48:00.000Z", null, null, null],
  );
});

test("a late reminder is never sent", async () => {
  const oneOff = setup();
  oneOff.schedule("2026-11-30T03:00:00Z");
  await oneOff.remindScheduled(30);
  oneOff.at("2026-11-30T03:00:00Z");
  assert.equal(await oneOff.check(), 0);
  assert.equal(oneOff.TripReminder.rows[0].enabled, false);
  assert.ok(oneOff.TripReminder.rows[0].completedAt);

  // A weekly one moves to its next date, skipping all the ones missed.
  const weekly = setup();
  await weekly.remindSaved({ days: [1], time: "09:00" });
  weekly.at("2026-12-22T00:00:00Z");
  assert.equal(await weekly.check(), 0);
  const [row] = weekly.TripReminder.rows;
  assert.deepEqual([iso(row.nextDepartureAt), iso(row.nextRunAt), row.completedAt, row.enabled],
    ["2026-12-28T03:00:00.000Z", "2026-12-28T02:30:00.000Z", null, true]);
  assert.equal(oneOff.Alert.rows.length + weekly.Alert.rows.length, 0);
});

test("after missing days, one that is due now is still sent", async () => {
  const app = setup();
  await app.remindSaved({ days: [1, 2, 3], time: "09:00" });

  // Monday's and Tuesday's were missed. It is 08:50 on Wednesday.
  app.at("2026-12-02T02:50:00Z");
  assert.equal(await app.check(), 1);
  assert.equal(app.Alert.rows.length, 1);
  assert.equal(app.Alert.rows[0].title, "Leave in 10 minutes");
  assert.match(app.Alert.rows[0].message, /^Departs Wed, Dec 2, 2026, 9:00 AM GMT\+6 in Bangladesh\. Commute: /);
  assert.equal(iso(app.TripReminder.rows[0].nextDepartureAt), "2026-12-07T03:00:00.000Z");
});

test("a weekly reminder is sent each time, and never finishes", async () => {
  const app = setup("2027-03-20T12:00:00Z");
  Object.assign(app.SavedTrip.rows[0], { country: "UK", timeZone: "Europe/London" });
  await app.remindSaved({ days: [1], time: "08:30" });

  // Either side of the clocks going forward on 28 March.
  for (const at of ["2027-03-22T08:00:00Z", "2027-03-29T07:00:00Z", "2027-04-05T07:00:00Z"]) {
    app.at(new Date(Date.parse(at) - 1000));
    assert.equal(await app.check(), 0, `too early: ${at}`);
    app.at(at);
    assert.equal(await app.check(), 1, at);
    assert.equal(await app.check(), 0, at);
    assert.equal(app.TripReminder.rows[0].completedAt, null);
  }
  assert.equal(app.Alert.rows.length, 3);
  assert.ok(app.Alert.rows.every(({ title, message }) => title === "Leave in 30 minutes" && /8:30 AM .* in United Kingdom/.test(message)));
});

test("someone reminded an hour before can ask to be reminded again", async () => {
  const app = setup();
  app.schedule("2026-11-30T03:30:00Z");
  const { id: reminderId } = await app.remindScheduled(60);
  app.at("2026-11-30T02:30:00Z");
  assert.equal(await app.check(), 1);

  // The same one again would be a repeat, and is too late anyway.
  await refuses(app.edit(reminderId, { enabled: true }), 400, /too late/);
  const again = await app.edit(reminderId, { enabled: true, leadMinutes: 15 });
  assert.deepEqual([again.nextRunAt, again.completedAt], ["2026-11-30T03:15:00.000Z", null]);
  app.at("2026-11-30T03:15:00Z");
  assert.equal(await app.check(), 1);
  assert.deepEqual(app.Alert.rows.map(({ title }) => title), ["Leave in 1 hour", "Leave in 15 minutes"]);
});

test("a dismissed or snoozed reminder isn't sent again", async () => {
  for (const change of [{ readAt: new Date() }, { snoozedUntil: new Date("2026-11-30T05:00:00Z") }]) {
    const app = setup();
    app.schedule("2026-11-30T03:00:00Z");
    await app.remindScheduled(30);
    app.at("2026-11-30T02:30:00Z");
    await app.check();
    Object.assign(app.Alert.rows[0], change);
    // Even if moving on had failed, and it were still due.
    Object.assign(app.TripReminder.rows[0], { enabled: true, completedAt: null, nextRunAt: new Date("2026-11-30T02:30:00Z") });
    assert.equal(await app.check(), 0);
    assert.equal(app.Alert.rows.length, 1);
  }
});

// ── Checks at the same time, and checks that stop ──

test("checks at the same time send one notification", async () => {
  const app = setup();
  app.schedule("2026-11-30T03:00:00Z");
  await app.remindScheduled(30);
  await app.remindSaved({ days: [1], time: "09:00" });

  app.at("2026-11-30T02:40:00Z");
  app.log.length = 0;
  const delivered = await Promise.all(Array.from({ length: 10 }, () => app.check()));
  assert.equal(delivered.reduce((total, count) => total + count, 0), 2);
  assert.equal(app.Alert.rows.length, 2);
  // The key alone would prevent repeats. The claim means that only one check
  // even tries: each trip was read once, and each notification written once.
  const count = (name, operation) => app.log.filter((entry) => entry.name === name && entry.operation === operation).length;
  assert.deepEqual([count("SavedTrip", "findOne"), count("TripHistory", "findOne"), count("Alert", "findOneAndUpdate")], [1, 1, 2]);
  assert.deepEqual(app.failures, []);
});

test("a check that stops is picked up once its lease ends, without a repeat", async () => {
  // Each place a check can stop, and whether its notification was added.
  for (const [when, name, operation, added] of [
    ["after", "TripReminder", "findOneAndUpdate", 0],
    ["before", "Alert", "findOneAndUpdate", 0],
    ["after", "Alert", "findOneAndUpdate", 1],
    ["before", "TripReminder", "updateOne", 1],
  ]) {
    const label = `${when} ${name}.${operation}`;
    const app = setup();
    await app.remindSaved({ days: [1], time: "09:00" });
    app.at("2026-11-30T02:40:00Z");
    once(app.hooks, when, name, operation, () => { throw new Error("stopped"); });

    assert.equal(await app.check(), 0, label);
    assert.equal(app.failures.length, 1, label);
    assert.equal(app.Alert.rows.length, added, label);

    // Its lease is still held.
    app.at("2026-11-30T02:40:29Z");
    assert.equal(await app.check(), 0, label);
    assert.equal(app.Alert.rows.length, added, label);

    app.at("2026-11-30T02:40:30Z");
    assert.equal(await app.check(), 1 - added, label);
    assert.equal(app.Alert.rows.length, 1, label);
    assert.equal(iso(app.TripReminder.rows[0].nextDepartureAt), "2026-12-07T03:00:00.000Z", label);
  }
});

test("a slow check can't overwrite a newer claim", async () => {
  const app = setup();
  await app.remindSaved({ days: [1], time: "09:00" });
  app.at("2026-11-30T02:40:00Z");

  // The first check adds its notification, then waits past its lease. A
  // second finishes the job, and the reminder is moved on only once.
  let second;
  once(app.hooks, "after", "Alert", "findOneAndUpdate", async () => {
    app.at("2026-11-30T02:41:00Z");
    second = await app.check();
  });
  assert.equal(await app.check(), 1);
  assert.equal(second, 0);
  assert.equal(app.Alert.rows.length, 1);
  const [row] = app.TripReminder.rows;
  assert.deepEqual([iso(row.nextDepartureAt), row.leaseToken], ["2026-12-07T03:00:00.000Z", null]);

  // If it waits before adding one, its lease has ended, so it adds nothing.
  const waiting = setup();
  await waiting.remindSaved({ days: [1], time: "09:00" });
  waiting.at("2026-11-30T02:40:00Z");
  once(waiting.hooks, "after", "SavedTrip", "findOne", () => waiting.at("2026-11-30T02:40:30Z"));
  assert.equal(await waiting.check(), 0);
  assert.equal(waiting.Alert.rows.length, 0);
  assert.equal(await waiting.check(), 1);
});

test("a very slow check can't move a reminder back", async () => {
  const app = setup();
  await app.remindSaved({ days: [1], time: "09:00" });
  app.at("2026-11-30T02:40:00Z");

  // While the first check waits, others finish this week's and next week's.
  once(app.hooks, "after", "Alert", "findOneAndUpdate", async () => {
    app.at("2026-11-30T02:41:00Z");
    assert.equal(await app.check(), 0);
    app.at("2026-12-07T02:40:00Z");
    assert.equal(await app.check(), 1);
  });
  await app.check();
  assert.equal(iso(app.TripReminder.rows[0].nextDepartureAt), "2026-12-14T03:00:00.000Z");
  assert.equal(app.Alert.rows.length, 2);

  // Nor can it end a newer check's claim, or send under it.
  const claimed = setup();
  await claimed.remindSaved({ days: [1], time: "09:00" });
  claimed.at("2026-11-30T02:40:00Z");
  const newer = { leaseToken: "newer", leaseUntil: new Date("2026-11-30T02:41:10Z") };
  once(claimed.hooks, "after", "SavedTrip", "findOne", () => {
    claimed.at("2026-11-30T02:40:40Z");
    Object.assign(claimed.TripReminder.rows[0], newer);
  });
  assert.equal(await claimed.check(), 0);
  assert.equal(claimed.Alert.rows.length, 0);
  assert.equal(claimed.TripReminder.rows[0].leaseToken, "newer");
});

test("a new revision stops a check, even if its claim still stands", async () => {
  // Every edit also ends the claim, so this is a second layer.
  for (const moment of [["after", "SavedTrip", "findOne"], ["after", "Alert", "findOneAndUpdate"]]) {
    const app = setup();
    await app.remindSaved({ days: [1], time: "09:00" });
    app.at("2026-11-30T02:40:00Z");
    once(app.hooks, ...moment, () => { app.TripReminder.rows[0].revision += 1; });

    assert.equal(await app.check(), 0);
    assert.equal(app.Alert.rows.length, 0, moment.join(" "));
    assert.equal(iso(app.TripReminder.rows[0].nextDepartureAt), "2026-11-30T03:00:00.000Z");
  }
});

test("an edit just after a reminder was sent doesn't take it back", async () => {
  const app = setup();
  const { id: reminderId } = await app.remindSaved({ days: [1], time: "09:00" });
  app.at("2026-11-30T02:40:00Z");
  once(app.hooks, "after", "TripReminder", "updateOne", () => app.edit(reminderId, { enabled: false }));

  assert.equal(await app.check(), 1);
  assert.equal(app.Alert.rows.length, 1);
  assert.equal(app.TripReminder.rows[0].enabled, false);
});

test("an edit, pause or deletion during a check wins", async () => {
  const actions = {
    edited: (app, reminderId) => app.edit(reminderId, { weekly: { days: [5], time: "18:00" } }),
    paused: (app, reminderId) => app.edit(reminderId, { enabled: false }),
    deleted: (app, reminderId) => app.reminders.deleteReminder("owner", reminderId),
  };
  // Before it looks again, just after, and after it has added its notification.
  const moments = [
    ["after", "SavedTrip", "findOne"],
    ["after", "TripReminder", "exists"],
    ["after", "Alert", "findOneAndUpdate"],
  ];

  for (const [action, act] of Object.entries(actions)) {
    for (const moment of moments) {
      const label = `${action}, ${moment.join(" ")}`;
      const app = setup();
      const { id: reminderId } = await app.remindSaved({ days: [1], time: "09:00" });
      app.at("2026-11-30T02:40:00Z");
      // Editing reads the trip as well, so only the check's own step counts.
      once(app.hooks, ...moment, () => act(app, reminderId));

      assert.equal(await app.check(), 0, label);
      assert.equal(app.Alert.rows.length, 0, label);
      assert.deepEqual(app.failures, [], label);

      const [row] = app.TripReminder.rows;
      if (action === "deleted") assert.equal(row, undefined, label);
      if (action === "paused") assert.deepEqual([row.enabled, row.nextRunAt], [false, null], label);
      if (action === "edited") assert.equal(iso(row.nextDepartureAt), "2026-12-04T12:00:00.000Z", label);
    }
  }
});

test("deleting an account during a check leaves nothing behind", async () => {
  for (const moment of [["after", "SavedTrip", "findOne"], ["after", "TripReminder", "exists"], ["after", "Alert", "findOneAndUpdate"]]) {
    const app = setup();
    app.SavedTrip.rows.push({ _id: id(9), userId: "other", name: "Gym", ...PLACES });
    await app.remindSaved({ days: [1], time: "09:00" });
    await app.remindSaved({ days: [1], time: "09:00" }, 30, id(9), "other");
    const empty = { find: () => ({ select: async () => [] }), deleteMany: async () => ({ deletedCount: 0 }), deleteOne: async () => ({ deletedCount: 0 }) };
    const { deleteAccountData } = load("lib/account-cleanup.ts", {
      ...app.mocks,
      mongoose: { connection: { db: { collection: () => empty } } },
      ...Object.fromEntries(["AssistantConversation", "Map_route", "Place", "TrafficData", "UserProfile"].map((name) => [`@/models/${name}`, empty])),
    });

    app.at("2026-11-30T02:40:00Z");
    once(app.hooks, ...moment, () => deleteAccountData("owner", { collection: () => empty }));
    assert.equal(await app.check(), 0);
    for (const { rows } of [app.Alert, app.TripReminder, app.SavedTrip]) {
      assert.equal(rows.filter(({ userId }) => userId === "owner").length, 0, moment.join(" "));
    }
    assert.equal(await app.check("other"), 1);
  }
});

test("at most five are sent at once, and ones that fail can't block the rest", async () => {
  const app = setup();
  for (let number = 0; number < 12; number += 1) {
    app.schedule(Date.parse("2026-11-30T03:00:00Z") + number * 1000, { _id: id(100 + number) });
    await app.remindScheduled(30, id(100 + number));
  }
  app.at("2026-11-30T02:40:00Z");

  // The first five always fail. Without sorting them last, each check would
  // spend its whole turn on them.
  const broken = new Set(Array.from({ length: 5 }, (_, number) => id(100 + number)));
  app.hooks.before = (name, operation, filter) => {
    if (name === "TripHistory" && broken.has(filter._id)) throw new Error("broken");
  };
  assert.equal(await app.check(), 0);
  app.at("2026-11-30T02:41:00Z");
  assert.equal(await app.check(), 5);
  app.at("2026-11-30T02:42:00Z");
  assert.equal(await app.check(), 2);
  assert.equal(app.Alert.rows.length, 7);

  // One failure doesn't stop the others in the same check.
  const mixed = setup();
  for (const number of [0, 1, 2]) {
    mixed.schedule(Date.parse("2026-11-30T03:00:00Z") + number * 1000, { _id: id(100 + number) });
    await mixed.remindScheduled(30, id(100 + number));
  }
  mixed.at("2026-11-30T02:40:00Z");
  mixed.hooks.before = (name, operation, filter) => {
    if (name === "TripHistory" && filter._id === id(100)) throw new Error("broken");
  };
  assert.equal(await mixed.check(), 2);
  assert.equal(mixed.failures.length, 1);
});

test("with nothing due, a check is one query, and no check calls a provider", async () => {
  const app = setup();
  app.schedule("2026-11-30T03:00:00Z");
  await app.remindScheduled(30);
  await app.remindSaved({ days: [1], time: "09:00" });
  app.log.length = 0;

  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error("no provider should be called"); };
  try {
    assert.equal(await app.check(), 0);
    assert.deepEqual(app.log.map(({ name, operation }) => `${name}.${operation}`), ["TripReminder.find"]);
    assert.deepEqual(Object.keys(app.log[0].filter), ["userId", "enabled", "nextRunAt", "$or"]);

    app.at("2026-11-30T02:40:00Z");
    assert.equal(await app.check(), 2);
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = realFetch;
  }

  // Nor can it: nothing it uses talks to one.
  for (const file of ["lib/reminders.ts", "lib/reminder-sync.ts", "lib/reminder-schedule.ts", "lib/alerts.ts"]) {
    assert.doesNotMatch(read(file), /fetch\(|@\/lib\/(weather|routing|route-service|traffic-service|geocode|nominatim|provider|fare|email|assistant)/, file);
  }
  const model = read("models/TripReminder.ts");
  assert.match(model, /index\(\{ userId: 1, enabled: 1, nextRunAt: 1 \}\)/);
  assert.match(model, /index\(\{ userId: 1, kind: 1, targetId: 1 \}, \{ unique: true \}\)/);
  assert.match(model, /index\(\{ completedAt: 1 \}, \{ expireAfterSeconds: COMPLETED_RETENTION_SECONDS \}\)/);
});

// ── When trips change ──

test("a reminder goes when its trip does", async () => {
  const app = setup();
  const { id: reminderId } = await app.remindSaved({ days: [1], time: "09:00" });

  await app.sync.deleteSavedTripReminder("other", SAVED);
  assert.equal(app.TripReminder.rows.length, 1);
  await app.sync.deleteSavedTripReminder("owner", SAVED);
  await app.sync.deleteSavedTripReminder("owner", SAVED);
  assert.equal(app.TripReminder.rows.length, 0);
  assert.equal(await app.edit(reminderId, { enabled: true }), null);

  // If that failed, the next check or list removes it, and nothing is sent.
  for (const tidy of [(late) => late.check(), (late) => late.reminders.listReminders("owner", late.clock())]) {
    const late = setup();
    await late.remindSaved({ days: [1], time: "09:00" });
    late.hooks.before = (name, operation) => {
      if (name === "TripReminder" && operation === "deleteOne") throw new Error("down");
    };
    await late.sync.deleteSavedTripReminder("owner", SAVED);
    assert.deepEqual(late.failures.map(({ feature }) => feature), ["reminder-cleanup"]);
    late.hooks.before = undefined;

    late.SavedTrip.rows.length = 0;
    late.at("2026-11-30T02:40:00Z");
    await tidy(late);
    await tidy(late);
    assert.deepEqual([late.TripReminder.rows.length, late.Alert.rows.length], [0, 0]);
  }
});

test("a new start in another time zone moves the reminder", async () => {
  const app = setup("2026-11-30T12:00:00Z");
  Object.assign(app.SavedTrip.rows[0], { country: "US", timeZone: "America/New_York" });
  const { id: reminderId } = await app.remindSaved({ days: [2], time: "09:00" });
  assert.equal(app.TripReminder.rows[0].nextDepartureAt.toISOString(), "2026-12-01T14:00:00.000Z");

  await app.sync.updateSavedTripReminderZone("other", SAVED, "America/Los_Angeles", app.clock());
  await app.sync.updateSavedTripReminderZone("owner", SAVED, "America/New_York", app.clock());
  assert.equal(app.TripReminder.rows[0].revision, 1);

  // Someone edits it at the same moment. Both changes are kept.
  app.SavedTrip.rows[0].timeZone = "America/Los_Angeles";
  once(app.hooks, "before", "TripReminder", "updateOne", () => {
    Object.assign(app.TripReminder.rows[0], { leadMinutes: 60, revision: 2 });
  });
  await app.sync.updateSavedTripReminderZone("owner", SAVED, "America/Los_Angeles", app.clock());
  const [row] = app.TripReminder.rows;
  assert.deepEqual([row.weekly.timeZone, row.leadMinutes, iso(row.nextDepartureAt), iso(row.nextRunAt)],
    ["America/Los_Angeles", 60, "2026-12-01T17:00:00.000Z", "2026-12-01T16:00:00.000Z"]);

  // A paused one gets the new zone, and stays paused.
  await app.edit(reminderId, { enabled: false });
  await app.sync.updateSavedTripReminderZone("owner", SAVED, "America/Chicago", app.clock());
  assert.deepEqual([row.weekly.timeZone, row.enabled, row.nextRunAt], ["America/Chicago", false, null]);
});

test("if that update failed, a check uses the trip's own zone, and sends nothing wrong", async () => {
  const app = setup("2026-11-30T12:00:00Z");
  Object.assign(app.SavedTrip.rows[0], { country: "US", timeZone: "America/New_York" });
  await app.remindSaved({ days: [2], time: "09:00" });
  app.SavedTrip.rows[0].timeZone = "America/Los_Angeles";

  // 08:40 in New York, but 05:40 where the trip now starts.
  app.at("2026-12-01T13:40:00Z");
  assert.equal(await app.check(), 0);
  assert.equal(app.Alert.rows.length, 0);
  assert.equal(iso(app.TripReminder.rows[0].nextRunAt), "2026-12-01T16:30:00.000Z");
  app.at("2026-12-01T16:30:00Z");
  assert.equal(await app.check(), 1);
  assert.match(app.Alert.rows[0].message, /9:00 AM PST in United States/);
});

test("the list tidies up, and only its own user's", async () => {
  const app = setup();
  app.schedule("2026-11-30T09:00:00Z");
  app.schedule("2026-11-30T20:00:00Z", { _id: id(3) });
  const { id: paused } = await app.remindScheduled();
  await app.edit(paused, { enabled: false });
  await app.remindScheduled(30, id(3));
  await app.remindSaved({ days: [1], time: "20:00" });
  assert.equal((await app.reminders.listReminders("owner", app.clock())).length, 3);
  assert.equal(app.TripReminder.rows[0].completedAt, null);

  // A paused one-off whose trip has left is finished, so that it expires.
  app.at("2026-11-30T10:00:00Z");
  await app.reminders.listReminders("owner", app.clock());
  assert.deepEqual(app.TripReminder.rows.map(({ completedAt }) => iso(completedAt)), ["2026-11-30T10:00:00.000Z", null, null]);

  const [view] = await app.reminders.listReminders("owner", app.clock());
  assert.deepEqual(Object.keys(view).sort(), [
    "completedAt", "enabled", "id", "kind", "leadMinutes", "nextDepartureAt", "nextRunAt", "revision", "targetId", "weekly",
  ]);
});

// ── Notifications ──

test("links come only from a fixed list of kinds", () => {
  const { serializeAlert } = load("lib/alerts.ts", { mongoose: ids, "@/lib/mongodb": async () => {}, "@/models/Alert": {} });
  const href = (kind, targetId, rest = {}) =>
    serializeAlert({ _id: id(5), title: "t", message: "m", severity: "info", kind, targetId, ...rest }).href;

  assert.equal(href("scheduled", id(7)), `/trip-summary?tripHistoryId=${id(7)}&source=history`);
  assert.equal(href("saved", id(7)), `/?savedTrip=${id(7)}`);
  assert.equal(href("saved", id(7), { href: "https://evil.example", url: "https://evil.example" }), `/?savedTrip=${id(7)}`);
  for (const [kind, targetId] of [[undefined, undefined], ["other", id(7)], ["constructor", id(7)], ["saved", "//evil.example"], ["saved", null], [null, id(7)]]) {
    assert.equal(href(kind, targetId), null, `${kind} ${targetId}`);
  }
});

test("a reminder error never breaks the notification count", async () => {
  const reported = [];
  const order = [];
  const get = (deliverDueReminders, session = { user: { id: "user" } }) =>
    load("app/api/alerts/count/route.ts", {
      "next/server": { NextResponse: Response },
      "@/lib/auth": { auth: { api: { getSession: async () => session } } },
      "@/lib/alerts": { getAlertDigest: async () => (order.push("count"), { unreadCount: 3, latestId: "newest" }) },
      "@/lib/error-reporting": { reportFailure: (...args) => reported.push(args) },
      "@/lib/reminders": { deliverDueReminders },
    }).GET({ headers: new Headers() });

  const failed = await get(async () => { throw new Error("secret detail"); });
  assert.equal(failed.status, 200);
  assert.deepEqual(await failed.json(), { success: true, unreadCount: 3, latestId: "newest", delivered: 0 });
  assert.equal(reported.length, 1);

  // Sent first, so that they are in the count.
  order.length = 0;
  const sent = await get(async (userId) => (order.push(`send for ${userId}`), 2));
  assert.equal((await sent.json()).delivered, 2);
  assert.deepEqual(order, ["send for user", "count"]);

  order.length = 0;
  assert.equal((await get(async () => order.push("send"), null)).status, 401);
  assert.deepEqual(order, []);
});

// ── The endpoints ──

function endpoints(app, userId = "owner") {
  // Loaded once, so `instanceof` means the same class everywhere.
  const mocks = {
    ...app.mocks,
    "@/lib/reminders": app.reminders,
    "@/lib/auth": { auth: { api: { getSession: async () => (userId ? { user: { id: userId } } : null) } } },
  };
  const all = load("app/api/reminders/route.ts", mocks);
  const one = load("app/api/reminders/[reminderId]/route.ts", mocks);
  const call = async (handler, method, body, reminderId) => {
    const response = await handler(
      new Request("http://localhost/api/reminders", { method, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) }),
      { params: Promise.resolve({ reminderId }) },
    );
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    return { status: response.status, body: await response.json() };
  };

  return {
    list: () => call(all.GET, "GET"),
    post: (body) => call(all.POST, "POST", body),
    patch: (reminderId, body) => call(one.PATCH, "PATCH", body, reminderId),
    remove: (reminderId) => call(one.DELETE, "DELETE", undefined, reminderId),
  };
}

test("the endpoints need a session, check what is sent, and use the server's own values", async () => {
  // These use the real clock, so the trip is tomorrow.
  const app = setup(new Date());
  const departure = new Date(Date.now() + DAY);
  app.schedule(departure);

  const signedOut = endpoints(app, null);
  for (const response of [await signedOut.list(), await signedOut.post({}), await signedOut.patch(id(1), {}), await signedOut.remove(id(1))]) {
    assert.equal(response.status, 401);
  }
  assert.equal(app.log.length, 0);

  const api = endpoints(app);
  const valid = { kind: "saved", targetId: SAVED, leadMinutes: 30, days: [1], time: "09:00" };
  for (const body of ["not json", [], null, {}, { ...valid, kind: "other" }, { ...valid, targetId: { $ne: null } }, { ...valid, leadMinutes: 45 },
    { ...valid, leadMinutes: "30" }, { ...valid, days: [] }, { ...valid, days: { $gt: 0 } }, { ...valid, time: "9am" }]) {
    const response = await api.post(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(response.body.success, false);
  }
  assert.equal(app.TripReminder.rows.length, 0);

  // Anything the browser says about these is ignored.
  const lies = {
    userId: "other", timeZone: "Europe/London", nextRunAt: "2020-01-01T00:00:00Z", nextDepartureAt: "2020-01-01T00:00:00Z",
    weekly: { days: [0], time: "00:00", timeZone: "Europe/London" }, revision: 99, leaseToken: "x", completedAt: "2020-01-01T00:00:00Z",
  };
  const saved = await api.post({ ...valid, ...lies });
  assert.equal(saved.status, 201);
  assert.deepEqual(saved.body.reminder.weekly, { days: [1], time: "09:00", timeZone: "Asia/Dhaka" });
  assert.ok(new Date(saved.body.reminder.nextRunAt) > new Date());
  assert.deepEqual([app.TripReminder.rows[0].userId, app.TripReminder.rows[0].revision, app.TripReminder.rows[0].leaseToken], ["owner", 1, null]);

  const scheduled = await api.post({ kind: "scheduled", targetId: SCHEDULED, leadMinutes: 60, ...lies });
  assert.equal(scheduled.body.reminder.nextDepartureAt, departure.toISOString());
  assert.equal((await api.post({ kind: "scheduled", targetId: SCHEDULED, leadMinutes: 60 })).status, 409);
  assert.equal((await api.post({ ...valid, targetId: id(99) })).status, 404);

  const { id: reminderId, revision } = saved.body.reminder;
  for (const body of [{}, { expectedRevision: 1 }, { leadMinutes: 20 }, { enabled: "no" }, { days: [1] }, { time: "09:00" }, { enabled: false, expectedRevision: "1" }]) {
    assert.equal((await api.patch(reminderId, body)).status, 400, JSON.stringify(body));
  }
  const patched = await api.patch(reminderId, { ...lies, weekly: undefined, leadMinutes: 60, expectedRevision: revision });
  assert.deepEqual([patched.status, patched.body.reminder.leadMinutes, patched.body.reminder.weekly.timeZone], [200, 60, "Asia/Dhaka"]);
  assert.equal((await api.patch(reminderId, { enabled: false, expectedRevision: revision })).status, 409);

  const other = endpoints(app, "other");
  assert.deepEqual((await other.list()).body.reminders, []);
  assert.deepEqual([(await other.patch(reminderId, { enabled: false })).status, (await other.remove(reminderId)).status], [404, 404]);
  assert.equal((await api.list()).body.reminders.length, 2);
  assert.deepEqual([(await api.patch("nope", { enabled: false })).status, (await api.remove("nope")).status], [404, 404]);
  assert.deepEqual([(await api.remove(reminderId)).status, (await api.remove(reminderId)).status], [200, 404]);

  // Too late: the answer has the lead times that still work.
  app.schedule(new Date(Date.now() + 40 * MINUTE), { _id: id(4) });
  const late = await api.post({ kind: "scheduled", targetId: id(4), leadMinutes: 120 });
  assert.deepEqual([late.status, late.body.leadOptions], [400, [15, 30]]);
});

// ── The screens ──

test("the screens show the next reminder first, and say when it can be seen", () => {
  const form = read("components/reminders/ReminderForm.tsx");
  const bell = read("components/notifications/NotificationBell.tsx");
  const center = read("components/notifications/NotificationCenter.tsx");

  assert.match(form, /Shown in NoboJatra when it&apos;s open\./);
  assert.match(form, /closed or\s+in a background tab/);
  assert.match(form, /Next reminder:/);
  // The same code as the server, with the trip's zone.
  assert.match(form, /getNextWeeklyReminder\(\{ \.\.\.choice\.value, timeZone \}, lead, now\)/);
  // Only choices are sent.
  assert.doesNotMatch(form, /JSON\.stringify\([^)]*(timeZone|nextRunAt|nextDepartureAt)/);
  assert.match(form, /const choices = \{ leadMinutes: lead, \.\.\.\(choice\?\.ok \? choice\.value : \{\}\) \}/);

  assert.match(read("components/ScheduledTripsList.tsx"), /<RemindersProvider>[\s\S]*<ScheduledReminder/);
  assert.match(read("app/(main)/saved-trips/page.tsx"), /<RemindersProvider>\s*<SavedTripsManager/);
  assert.match(read("components/saved-trips/SavedTripsManager.tsx"), /<ReminderForm[^>]*kind="saved"/);

  // A reminder sent by the first check is shown, not only counted.
  assert.match(bell, /countInitializedRef\.current = true;[\s\S]{0,250}if \(delivered\) void loadAlerts\(\{ silent: true, surfaceLatest: true \}\)/);
  for (const file of [bell, center]) {
    assert.match(file, /href=\{alert\.href\}/);
    assert.match(file, /!alert\.href && "line-clamp-/);
  }
});
