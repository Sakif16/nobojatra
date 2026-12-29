import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { createUsageStore, load, root } from "./support/load.mjs";
import { collection, id, once } from "./support/memory-db.mjs";

const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const { buildWeatherNote } = load("lib/weather-note.ts");

const ids = { Types: { ObjectId: { isValid: (value) => /^[a-f0-9]{24}$/.test(String(value)) } } };
const SAVED = id(1);
const SCHEDULED = id(2);
const NOW = "2026-11-30T02:40:00Z";
const DEPARTURE = "2026-11-30T03:00:00Z";
const START = { label: "Dhanmondi, Dhaka", lat: 23.7465, lng: 90.376 };
const TRIP = { userId: "owner", origin: START, destination: { label: "Gulshan 1, Dhaka" }, country: "BD", timeZone: "Asia/Dhaka" };

/** A current reading as OpenWeather sends it: heavy rain and strong wind. */
const STORM = { dt: Date.parse("2026-11-30T02:35:00Z") / 1000, main: { temp: 27 }, wind: { speed: 10 }, visibility: 5000, rain: { "1h": 9 } };
const CALM = { ...STORM, wind: { speed: 1 }, visibility: 10_000, rain: undefined };
const STORM_NOTE = "Near your start at Nov 30, 8:35 AM GMT+6: heavy rain and strong wind.";

/** The real reminder, weather and limit code, over one database and a provider. */
function setup({ provider = () => Response.json(STORM), usage = createUsageStore(), trips = true } = {}) {
  const hooks = {};
  const log = [];
  const TripReminder = collection("TripReminder", {
    hooks, log,
    unique: ["userId", "kind", "targetId"],
    defaults: { enabled: true, revision: 1, leaseToken: null, leaseUntil: null, completedAt: null, weekly: null },
  });
  const Alert = collection("Alert", { hooks, log, unique: ["userId", "dedupeKey"], defaults: { readAt: null, snoozedUntil: null } });
  const SavedTrip = collection("SavedTrip", { hooks, log });
  const TripHistory = collection("TripHistory", { hooks, log });
  if (trips) {
    SavedTrip.rows.push({ _id: SAVED, name: "Commute", ...TRIP });
    TripHistory.rows.push({ _id: SCHEDULED, departureMode: "scheduled", scheduledAt: new Date(DEPARTURE), ...TRIP });
  }

  const failures = [];
  const calls = [];
  const base = {
    mongoose: ids,
    "@/lib/mongodb": async () => {},
    "@/lib/error-reporting": {
      reportFailure: (feature, provider, error) => (failures.push({ feature, provider, error }), "request"),
      withRequestLogging: (feature, provider, handler) => handler,
    },
    "@/models/TripReminder": TripReminder,
    "@/models/Alert": Alert,
    "@/models/SavedTrip": SavedTrip,
    "@/models/TripHistory": TripHistory,
    "@/models/ProviderUsage": usage,
  };
  // Loaded once, so lib/weather recognises the error for a spent limit.
  const mocks = { ...base, "@/lib/provider-budget": load("lib/provider-budget.ts", base) };
  const state = { now: new Date(NOW) };
  const clock = () => new Date(state.now);
  const weather = load("lib/reminder-weather.ts", mocks);
  const reminders = load("lib/reminders.ts", mocks);

  /** Runs with the provider in place of the network. */
  const withProvider = async (work) => {
    const previous = { fetch: globalThis.fetch, key: process.env.OPENWEATHER_API_KEY, warn: console.warn };
    process.env.OPENWEATHER_API_KEY = "test-key";
    console.warn = () => {};
    globalThis.fetch = async (url, init) => {
      calls.push(new URL(url));
      return provider(new URL(url), init);
    };
    try {
      return await work();
    } finally {
      globalThis.fetch = previous.fetch;
      console.warn = previous.warn;
      if (previous.key === undefined) delete process.env.OPENWEATHER_API_KEY;
      else process.env.OPENWEATHER_API_KEY = previous.key;
    }
  };

  return {
    hooks, log, failures, calls, mocks, state, clock, usage, reminders, weather, withProvider,
    TripReminder, Alert, SavedTrip, TripHistory,
    /** Adds a reminder's notification, as a check would. */
    notify(rest = {}) {
      const _id = id(500 + Alert.rows.length);
      Alert.rows.push({
        _id, userId: "owner", title: "Leave in 20 minutes", message: "Departs.", severity: "info", readAt: null, snoozedUntil: null,
        createdAt: new Date(NOW), dedupeKey: `reminder:${_id}`, kind: "scheduled", targetId: SCHEDULED,
        weatherCheck: "pending", departureAt: new Date(DEPARTURE), ...rest,
      });
      return _id;
    },
    check: (alertId, userId = "owner") => withProvider(() => weather.addReminderWeather(userId, alertId, clock)),
  };
}

const used = (usage, provider) =>
  [...usage.counts].filter(([key]) => key.startsWith(`${provider}:`)).reduce((total, [, count]) => total + count, 0);

// ── What a note says ──

test("a note mentions only what stands out", () => {
  const note = (rest = {}) =>
    buildWeatherNote({
      kind: "forecast", temperatureCelsius: 25, precipitationMmPerHour: 0, windKmh: 5, visibilityMeters: 10_000,
      observedAt: "2026-11-30T02:35:00.000Z", ...rest,
    }, "Asia/Dhaka");
  const forecast = (list) => `Forecast around your departure: ${list}. It can change.`;

  for (const rest of [{}, { precipitationMmPerHour: 2 }, { windKmh: 30 }, { visibilityMeters: 2000 }, { visibilityMeters: null }]) {
    assert.equal(note(rest), null, JSON.stringify(rest));
  }
  for (const [rest, list] of [
    [{ precipitationMmPerHour: 2.1 }, "rain"],
    [{ precipitationMmPerHour: 7.5 }, "rain"],
    [{ precipitationMmPerHour: 7.6 }, "heavy rain"],
    [{ windKmh: 30.1 }, "strong wind"],
    [{ windKmh: 45 }, "strong wind"],
    [{ windKmh: 45.1 }, "very strong wind"],
    [{ visibilityMeters: 1999 }, "low visibility"],
    [{ visibilityMeters: 1000 }, "low visibility"],
    [{ visibilityMeters: 999 }, "very low visibility"],
    [{ visibilityMeters: 0 }, "very low visibility"],
    [{ precipitationMmPerHour: 8, windKmh: 40 }, "heavy rain and strong wind"],
    [{ precipitationMmPerHour: 8, windKmh: 50, visibilityMeters: 500 }, "heavy rain, very strong wind and very low visibility"],
    // Readings add snow to rain, so near freezing it doesn't say which.
    [{ precipitationMmPerHour: 8, temperatureCelsius: 3 }, "heavy rain or snow"],
    [{ precipitationMmPerHour: 3, temperatureCelsius: -5 }, "rain or snow"],
    [{ precipitationMmPerHour: 3, temperatureCelsius: 3.1 }, "rain"],
  ]) {
    assert.equal(note(rest), forecast(list), JSON.stringify(rest));
  }
});

test("a current reading says when it was taken, and isn't called a forecast", () => {
  const note = buildWeatherNote({
    kind: "current", temperatureCelsius: 27, precipitationMmPerHour: 9, windKmh: 36, visibilityMeters: 5000,
    observedAt: "2026-11-30T02:35:00.000Z",
  }, "Asia/Dhaka");
  assert.equal(note, STORM_NOTE);
  assert.doesNotMatch(note, /forecast|now/i);
});

// ── Turning it on ──

test("it is off unless it is turned on, and other edits keep the choice", async () => {
  const app = setup();
  app.state.now = new Date("2026-11-30T00:00:00Z");
  const create = (rest) => app.reminders.createReminder("owner", { kind: "scheduled", targetId: SCHEDULED, leadMinutes: 30, weekly: null, ...rest }, app.clock());
  const edit = (reminder, patch) => app.reminders.updateReminder("owner", reminder.id, patch, app.clock());

  const off = await create({});
  assert.equal(off.weatherNote, false);
  // As on reminders from before this existed.
  delete app.TripReminder.rows[0].weatherNote;
  assert.equal((await app.reminders.listReminders("owner", app.clock()))[0].weatherNote, false);
  await app.reminders.deleteReminder("owner", off.id);

  const on = await create({ weatherNote: true });
  assert.equal(on.weatherNote, true);
  assert.equal((await edit(on, { leadMinutes: 60 })).weatherNote, true);
  assert.equal((await edit(on, { enabled: false })).weatherNote, true);
  assert.equal((await edit(on, { weatherNote: false })).weatherNote, false);
  assert.equal((await edit(on, { weatherNote: true, enabled: true })).weatherNote, true);

  for (const file of ["app/api/reminders/route.ts", "app/api/reminders/[reminderId]/route.ts"]) {
    assert.match(read(file), /weatherNote !== undefined\) \{\s*if \(typeof weatherNote !== "boolean"\)|weatherNote !== undefined && typeof weatherNote !== "boolean"/, file);
  }
});

// ── Never in the notification check ──

test("sending a reminder only marks it, and calls no provider", async () => {
  for (const weatherNote of [true, false]) {
    const app = setup();
    app.state.now = new Date("2026-11-30T00:00:00Z");
    await app.reminders.createReminder("owner", { kind: "scheduled", targetId: SCHEDULED, leadMinutes: 30, weekly: null, weatherNote }, app.clock());
    app.state.now = new Date(NOW);

    assert.equal(await app.withProvider(() => app.reminders.deliverDueReminders("owner", app.clock)), 1);
    assert.equal(app.calls.length, 0);
    assert.equal(app.usage.counts.size, 0);

    const [alert] = app.Alert.rows;
    assert.equal(alert.weatherNote, undefined);
    assert.deepEqual([alert.weatherCheck, alert.departureAt?.toISOString()], weatherNote ? ["pending", "2026-11-30T03:00:00.000Z"] : [undefined, undefined]);
  }
});

test("nothing the notification check uses can reach the weather", () => {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    // Any kind of import: with names, without, when called, or required.
    for (const [, name] of read(file).matchAll(/(?:from|import|import\(|require\()\s*["']@\/((?:lib|models)\/[^"']+)["']/g)) visit(`${name}.ts`);
  };

  visit("app/api/alerts/count/route.ts");
  assert.ok(seen.has("lib/reminders.ts") && seen.has("models/TripReminder.ts"));
  for (const file of ["lib/weather.ts", "lib/reminder-weather.ts", "lib/provider-budget.ts"]) assert.equal(seen.has(file), false, file);

  // The check itself is only made by its own endpoint.
  const users = [];
  const search = (folder) => {
    for (const entry of fs.readdirSync(path.join(root, folder), { withFileTypes: true })) {
      const file = `${folder}/${entry.name}`;
      if (entry.isDirectory()) search(file);
      else if (/\.tsx?$/.test(file) && read(file).includes('from "@/lib/reminder-weather"')) users.push(file);
    }
  };
  for (const folder of ["app", "lib", "components"]) search(folder);
  assert.deepEqual(users, ["app/api/alerts/[alertId]/weather/route.ts"]);
});

// ── One check ──

test("a reminder gets one check, and keeps its note", async () => {
  for (const [kind, targetId] of [["scheduled", SCHEDULED], ["saved", SAVED]]) {
    const app = setup();
    const alertId = app.notify({ kind, targetId });

    const alert = await app.check(alertId);
    assert.deepEqual([alert.id, alert.weatherNote, alert.weatherPending], [alertId, STORM_NOTE, false]);
    assert.equal((await app.check(alertId)).weatherNote, STORM_NOTE);

    assert.equal(app.calls.length, 1);
    const [url] = app.calls;
    assert.deepEqual([url.pathname.split("/").pop(), url.searchParams.get("lat"), url.searchParams.get("lon")], ["weather", "23.7465", "90.376"]);
    assert.deepEqual([used(app.usage, "weather_notes"), used(app.usage, "openweather")], [1, 1]);
    assert.deepEqual(app.failures, []);
    // Every step is limited to this user, including saving the note.
    assert.ok(app.log.some(({ name, operation }) => name === "Alert" && operation === "updateOne"));
    for (const { name, operation, filter } of app.log) assert.equal(filter.userId, "owner", `${name}.${operation}`);
  }
});

test("requests at the same moment make one check", async () => {
  const app = setup();
  const alertId = app.notify();
  const answers = await app.withProvider(() =>
    Promise.all(Array.from({ length: 10 }, () => app.weather.addReminderWeather("owner", alertId, app.clock))));

  assert.ok(answers.every((alert) => alert.id === alertId));
  assert.equal(app.calls.length, 1);
  assert.equal(used(app.usage, "weather_notes"), 1);
  assert.equal(app.Alert.rows[0].weatherNote, STORM_NOTE);
});

test("a later departure uses the forecast nearest to it", async () => {
  const step = (time, rest) => ({ ...CALM, dt: Date.parse(time) / 1000, ...rest });
  const app = setup({
    provider: () => Response.json({ list: [step("2026-11-30T03:00:00Z", { wind: { speed: 20 } }), step("2026-11-30T06:00:00Z", { rain: { "3h": 30 } })] }),
  });
  const alertId = app.notify({ departureAt: new Date("2026-11-30T04:35:00Z") });

  // 30 mm over three hours is 10 an hour.
  assert.equal((await app.check(alertId)).weatherNote, "Forecast around your departure: heavy rain. It can change.");
  assert.deepEqual(app.calls.map((url) => url.pathname.split("/").pop()), ["forecast"]);
});

test("when nothing stands out there is no note, and no second check", async () => {
  const app = setup({ provider: () => Response.json(CALM) });
  const alertId = app.notify();
  for (const alert of [await app.check(alertId), await app.check(alertId)]) {
    assert.deepEqual([alert.weatherNote, alert.weatherPending], [null, false]);
  }
  assert.equal(app.calls.length, 1);
});

test("a check that fails leaves the reminder as it was, and isn't repeated", async () => {
  const providers = {
    "no connection": () => { throw new TypeError("fetch failed"); },
    "a timeout": () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); },
    "an error": () => new Response("secret provider text", { status: 500 }),
    "a refusal": () => new Response("", { status: 401 }),
    "a page that isn't JSON": () => new Response("<html>"),
    "missing values": () => Response.json({ main: {}, wind: {} }),
  };

  for (const [name, provider] of Object.entries(providers)) {
    const app = setup({ provider });
    const alertId = app.notify();
    const before = structuredClone(app.Alert.rows[0]);

    const alert = await app.check(alertId);
    assert.deepEqual([alert.title, alert.message, alert.weatherNote, alert.weatherPending], [before.title, before.message, null, false], name);
    assert.deepEqual(app.Alert.rows, [{ ...before, weatherCheck: "done" }], name);
    await app.check(alertId);
    assert.equal(app.calls.length, 1, name);
    assert.deepEqual(app.failures.map(({ feature }) => feature), ["reminder-weather"], name);
    assert.doesNotMatch(JSON.stringify(alert), /secret/);
  }
});

// ── Limits ──

test("notes stop at 100 a day, and can't go past OpenWeather's own limit", async () => {
  const { PROVIDER_DAILY_BUDGETS } = load("lib/provider-budget.ts", { "@/lib/mongodb": async () => {}, "@/models/ProviderUsage": {} });
  assert.deepEqual([PROVIDER_DAILY_BUDGETS.weather_notes, PROVIDER_DAILY_BUDGETS.openweather], [100, 800]);

  const today = new Date().toISOString().slice(0, 10);
  for (const [counts, allowed] of [
    [{ weather_notes: 99 }, 1],
    [{ weather_notes: 100 }, 0],
    [{ openweather: 799 }, 1],
    [{ openweather: 800 }, 0],
  ]) {
    const usage = createUsageStore();
    for (const [provider, count] of Object.entries(counts)) usage.counts.set(`${provider}:${today}`, count);
    const app = setup({ usage });
    const alert = await app.check(app.notify());

    assert.equal(app.calls.length, allowed, JSON.stringify(counts));
    assert.equal(alert.weatherNote, allowed ? STORM_NOTE : null);
    assert.equal(app.failures.length, 1 - allowed);
  }
});

test("a check that can't be counted isn't made, and other features still work", async () => {
  const broken = { findOneAndUpdate: () => ({ lean: async () => { throw new Error("database unavailable"); } }) };
  const app = setup({ usage: { ...broken, counts: new Map() } });
  const alert = await app.check(app.notify());
  assert.deepEqual([alert.weatherNote, app.calls.length, app.failures.length], [null, 0, 1]);

  await app.withProvider(() => app.mocks["@/lib/provider-budget"].spendProviderBudget("openweather"));
  await assert.rejects(app.mocks["@/lib/provider-budget"].spendProviderBudget("openweather", 1, { required: true }), /unavailable/);
});

// ── Whose, and when ──

test("there is no check unless it is wanted, in time, and the person's own", async () => {
  const cases = {
    "it was off": { weatherCheck: undefined, departureAt: undefined },
    "it was dismissed": { readAt: new Date(NOW) },
    "the trip is leaving now": { departureAt: new Date(NOW) },
    "the trip has left": { departureAt: new Date("2026-11-30T02:39:00Z") },
    "it isn't a reminder": { kind: undefined, targetId: undefined },
    "its trip is gone": { targetId: id(99) },
    "its trip is another kind": { kind: "saved" },
  };
  for (const [name, rest] of Object.entries(cases)) {
    const app = setup();
    const alertId = app.notify(rest);
    const alert = await app.check(alertId);
    assert.deepEqual([alert.id, alert.weatherNote, app.calls.length, app.usage.counts.size], [alertId, null, 0, 0], name);
  }

  // Another person's, even with its ID, and even if it points to their trip.
  const app = setup();
  const alertId = app.notify();
  const before = structuredClone(app.Alert.rows);
  assert.equal(await app.check(alertId, "other"), null);
  assert.equal(await app.check("nope"), null);
  assert.equal(await app.check(id(999)), null);
  assert.deepEqual(app.Alert.rows, before);
  for (const [kind, targetId] of [["scheduled", SCHEDULED], ["saved", SAVED]]) {
    const theirs = app.notify({ userId: "other", kind, targetId });
    assert.equal((await app.check(theirs, "other")).weatherNote, null, kind);
  }
  assert.equal(app.calls.length, 0);
  for (const { name, operation, filter } of app.log) assert.ok(filter.userId, `${name}.${operation}`);

  // A start without usable coordinates.
  const unusable = setup();
  unusable.TripHistory.rows[0].origin = { label: "Dhanmondi", lat: "23.7", lng: null };
  assert.equal((await unusable.check(unusable.notify())).weatherNote, null);
  // It doesn't use up one of the day's checks either.
  assert.deepEqual([unusable.calls.length, unusable.usage.counts.size, unusable.failures.length], [0, 0, 0]);
});

test("a page is asked to check only while a check could still be made", () => {
  const { serializeAlert } = load("lib/alerts.ts", { mongoose: ids, "@/lib/mongodb": async () => {}, "@/models/Alert": {} });
  const pending = (rest) =>
    serializeAlert({ _id: id(5), title: "t", message: "m", severity: "info", weatherCheck: "pending", departureAt: new Date(DEPARTURE), ...rest }, new Date(NOW)).weatherPending;

  assert.equal(pending({}), true);
  for (const rest of [{ weatherCheck: "done" }, { weatherCheck: undefined }, { departureAt: undefined }, { departureAt: new Date(NOW) }, { readAt: new Date(NOW) }]) {
    assert.equal(pending(rest), false, JSON.stringify(rest));
  }
});

test("a notification deleted during its check stays deleted", async () => {
  const app = setup();
  const alertId = app.notify();
  // As when the account is deleted at that moment.
  once(app.hooks, "before", "Alert", "updateOne", () => { app.Alert.rows.length = 0; });
  assert.equal(await app.check(alertId), null);
  assert.equal(app.Alert.rows.length, 0);
});

// ── The endpoint and the page ──

test("the endpoint needs a session, and answers even when the check fails", async () => {
  const ask = async (app, userId, alertId) => {
    const { POST } = load("app/api/alerts/[alertId]/weather/route.ts", {
      ...app.mocks,
      "@/lib/reminder-weather": { addReminderWeather: (...args) => app.weather.addReminderWeather(...args, app.clock) },
      "@/lib/auth": { auth: { api: { getSession: async () => (userId ? { user: { id: userId } } : null) } } },
    });
    const response = await app.withProvider(() =>
      POST(new Request("http://localhost/x?userId=owner", { method: "POST", body: JSON.stringify({ userId: "owner", lat: 1, lng: 1 }) }), { params: Promise.resolve({ alertId }) }));
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    return { status: response.status, body: await response.json() };
  };

  const app = setup();
  const alertId = app.notify();
  assert.equal((await ask(app, null, alertId)).status, 401);
  assert.equal((await ask(app, "other", alertId)).status, 404);
  assert.equal(app.calls.length, 0);

  const own = await ask(app, "owner", alertId);
  assert.deepEqual([own.status, own.body.success, own.body.alert.weatherNote], [200, true, STORM_NOTE]);
  // The place is the trip's own, whatever was sent.
  assert.equal(app.calls[0].searchParams.get("lat"), "23.7465");

  const failing = setup({ provider: () => new Response("", { status: 503 }) });
  const failed = await ask(failing, "owner", failing.notify());
  assert.deepEqual([failed.status, failed.body.alert.weatherNote], [200, null]);
});

test("the page shows the reminder first, and says what a missing note means", () => {
  const bell = read("components/notifications/NotificationBell.tsx");
  const center = read("components/notifications/NotificationCenter.tsx");
  const form = read("components/reminders/ReminderForm.tsx");

  // Shown, then asked about, and not waited for.
  const load = bell.slice(bell.indexOf("const loadAlerts = useCallback("), bell.indexOf("const refreshCount = useCallback("));
  assert.ok(load.indexOf("showToast(newest)") > 0 && load.indexOf("showToast(newest)") < load.indexOf("void addWeather(alert)"));
  assert.doesNotMatch(bell, /await addWeather/);
  const refresh = bell.slice(bell.indexOf("const refreshCount = useCallback("), bell.indexOf("useEffect(() => {\n    let lastPolledAt"));
  assert.doesNotMatch(refresh, /weather/i);
  for (const file of [bell, center]) assert.match(file, /\{weatherNote && \(?[\s\S]{0,120}<CloudRain[^>]*aria-hidden/);

  assert.match(form, /useState\(reminder\?\.weatherNote \?\? false\)/);
  assert.match(form, /No note doesn't mean good weather/);
  assert.match(form, /WEATHER_NOT_SET_UP_MESSAGE/);
});
