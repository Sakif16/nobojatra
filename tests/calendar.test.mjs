import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { load, root } from "./support/load.mjs";

const calendar = load("lib/calendar.ts");
const { COUNTRY_CONFIG } = load("lib/country-config.ts");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

const NOW = new Date("2026-11-29T06:00:00Z");
const DAY = 86_400_000;
const ALL_ZONES = [...new Set(Object.values(COUNTRY_CONFIG).flatMap(({ timeZones }) => timeZones))];

// ── A reader that shares nothing with the code that writes the files ──

const unfold = (file) => file.replace(/\r\n /g, "").split("\r\n").filter(Boolean);
const unescape = (text) => text.replace(/\\([,;nN\\])/g, (_, char) => (/n/i.test(char) ? "\n" : char));
/** The value of a property, which may have parameters. */
function value(lines, name) {
  const line = lines.find((entry) => entry.startsWith(`${name}:`) || entry.startsWith(`${name};`));
  return line === undefined ? null : line.slice(line.indexOf(":") + 1);
}
function section(lines, name) {
  const start = lines.indexOf(`BEGIN:${name}`);
  return start < 0 ? null : lines.slice(start + 1, lines.indexOf(`END:${name}`, start));
}
const wallMs = (text) => {
  const [, y, mo, d, h, mi, s] = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)$/.exec(text).map(Number);
  return Date.UTC(y, mo - 1, d, h, mi, s);
};
const offsetMs = (text) => {
  const [, sign, hours, minutes] = /^([+-])(\d\d)(\d\d)$/.exec(text);
  return (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes)) * 60_000;
};

/** Every clock change a definition describes up to 2040, oldest first. */
function readChanges(lines) {
  const zone = section(lines, "VTIMEZONE");
  const changes = [];
  for (const name of ["STANDARD", "DAYLIGHT"]) {
    const part = section(zone, name);
    if (!part) continue;
    const start = wallMs(value(part, "DTSTART"));
    const from = offsetMs(value(part, "TZOFFSETFROM"));
    const to = offsetMs(value(part, "TZOFFSETTO"));
    const rule = value(part, "RRULE");
    if (!rule) {
      changes.push({ at: start - from, to });
      continue;
    }
    const [, month, nth] = /^FREQ=YEARLY;BYMONTH=(\d+);BYDAY=(-?\d)SU$/.exec(rule).map(Number);
    const first = new Date(start);
    for (let year = first.getUTCFullYear(); year <= 2040; year += 1) {
      const sundays = [];
      for (let day = 1; new Date(Date.UTC(year, month - 1, day)).getUTCMonth() === month - 1; day += 1) {
        if (new Date(Date.UTC(year, month - 1, day)).getUTCDay() === 0) sundays.push(day);
      }
      const wall = Date.UTC(year, month - 1, sundays.at(nth < 0 ? nth : nth - 1), first.getUTCHours(), first.getUTCMinutes());
      // The start has to be one of the rule's own dates.
      if (year === first.getUTCFullYear()) assert.equal(wall, start);
      changes.push({ at: wall - from, to });
    }
  }
  return changes.sort((a, b) => a.at - b.at);
}
const readOffset = (changes, at) => changes.findLast((change) => change.at <= at).to;

/** The zone's real offset, from the runtime's own time zone data. */
const formatters = new Map();
function realOffset(at, timeZone) {
  if (!formatters.has(timeZone)) {
    formatters.set(timeZone, new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric",
    }));
  }
  const part = Object.fromEntries(formatters.get(timeZone).formatToParts(at).map(({ type, value: text }) => [type, Number(text)]));
  return Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute) - at;
}

/** A weekly event's instants, worked out only from its file. */
function readWeekly(file, until) {
  const lines = unfold(file);
  const event = section(lines, "VEVENT");
  const changes = readChanges(lines);
  const days = /^FREQ=WEEKLY;BYDAY=([A-Z,]+)$/.exec(value(event, "RRULE"))[1].split(",");
  const start = wallMs(value(event, "DTSTART"));
  const instants = [];
  for (let wall = start; wall < until; wall += DAY) {
    if (!days.includes(["SU", "MO", "TU", "WE", "TH", "FR", "SA"][new Date(wall).getUTCDay()])) continue;
    // The offset that is in force at the instant it gives.
    const offset = changes.map(({ to }) => to).find((to) => readOffset(changes, wall - to) === to);
    instants.push(new Date(wall - offset).toISOString());
  }
  return instants;
}

const saved = (rest = {}) => ({
  id: "665f00000000000000000001", name: "Commute", originLabel: "Dhanmondi, Dhaka", destinationLabel: "Gulshan 1, Dhaka", timeZone: "Asia/Dhaka", ...rest,
});
const weekly = (timeZone, days, time, now = NOW) =>
  calendar.buildWeeklyTripFile(saved({ timeZone }), { days, time }, "https://example.test/?savedTrip=1", now);
const oneOff = (rest = {}, link = "https://example.test/trip-summary?tripHistoryId=1&source=history", now = NOW) =>
  calendar.buildScheduledTripFile({
    id: "665f00000000000000000002", originLabel: "Dhanmondi, Dhaka", destinationLabel: "Gulshan 1, Dhaka", vehicleName: "CNG Auto-rickshaw",
    departureAt: new Date("2026-12-01T03:00:00Z"), arrivalAt: new Date("2026-12-01T03:40:00Z"), ...rest,
  }, link, now);

// ── The format ──

test("every line ends with CRLF and fits in 75 bytes, without splitting a character", () => {
  const bangla = "ধানমন্ডি ক্ষেত্র স্ট্রিট, ঢাকা বিশ্ববিদ্যালয় ".repeat(8).trim();
  const family = "👨‍👩‍👧‍👦".repeat(20);
  // One visible character that is longer than a line by itself.
  const stacked = `e${"́".repeat(90)}`;

  for (const label of [bangla, family, stacked, "a".repeat(500), `${"a".repeat(62)}ক্ষ`]) {
    const file = oneOff({ originLabel: label });

    assert.equal(file.replace(/\r\n/g, "").match(/[\r\n]/), null);
    assert.ok(file.endsWith("END:VCALENDAR\r\n"));
    for (const line of file.split("\r\n")) assert.ok(Buffer.byteLength(line) <= 75, `${Buffer.byteLength(line)} bytes`);
    assert.doesNotMatch(file, /�/);
    assert.equal(unescape(value(section(unfold(file), "VEVENT"), "LOCATION")), label);
  }

  // Each wrapped piece is made of whole visible characters, at any position.
  const segmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
  const graphemes = (text) => [...segmenter.segment(text)].map(({ segment }) => segment);
  for (let shift = 0; shift < 20; shift += 1) {
    const line = "x".repeat(shift) + bangla;
    const pieces = calendar.foldLine(line).split("\r\n").map((piece, index) => (index ? piece.slice(1) : piece));
    assert.ok(pieces.length > 3);
    assert.equal(pieces.join(""), line);
    assert.deepEqual(pieces.flatMap(graphemes), graphemes(line));
  }

  // 75 bytes fit on one line, and 76 don't.
  assert.equal(calendar.foldLine("a".repeat(75)), "a".repeat(75));
  assert.equal(calendar.foldLine("a".repeat(76)), `${"a".repeat(75)}\r\n a`);
});

test("text can't break out of its field", () => {
  const label = "A\\B; C, D\r\nATTENDEE:mailto:x@example.test\rBEGIN:VEVENT\nEND\u0000\u0007\u007f";
  assert.equal(
    calendar.escapeText(label),
    "A\\\\B" + "\\" + "; C\\, D\\nATTENDEE:mailto:x@example.test\\nBEGIN:VEVENT\\nEND",
  );

  // A backslash then an "n" in a name is not a line break.
  const backslash = String.fromCharCode(92);
  const tricky = `A${backslash}nB${backslash}${backslash}, C;`;
  assert.equal(unescape(value(section(unfold(oneOff({ originLabel: tricky })), "VEVENT"), "LOCATION")), tricky);

  const names = [oneOff({ originLabel: label, destinationLabel: label, vehicleName: label }),
    calendar.buildWeeklyTripFile(saved({ name: label, originLabel: label }), { days: ["MO"], time: "08:30" }, null, NOW)];
  for (const file of names) {
    const lines = unfold(file);
    assert.equal(lines.filter((line) => line === "BEGIN:VEVENT").length, 1);
    assert.equal(lines.some((line) => line.startsWith("ATTENDEE")), false);
    // Every line is a property, and nothing else.
    for (const line of lines) assert.match(line, /^[A-Z]+(;TZID=[\w/]+)?:/);
  }
});

// ── One-off trips ──

test("a scheduled trip is at its exact time, with an alert and a link", () => {
  const event = section(unfold(oneOff()), "VEVENT");

  assert.equal(value(event, "DTSTART"), "20261201T030000Z");
  assert.equal(value(event, "DTEND"), "20261201T034000Z");
  assert.equal(value(event, "DTSTAMP"), "20261129T060000Z");
  assert.equal(value(event, "SUMMARY"), "Dhanmondi → Gulshan 1");
  assert.equal(unescape(value(event, "LOCATION")), "Dhanmondi, Dhaka");
  assert.equal(value(event, "URL"), "https://example.test/trip-summary?tripHistoryId=1&source=history");
  assert.equal(unescape(value(event, "DESCRIPTION")), [
    "From: Dhanmondi, Dhaka", "To: Gulshan 1, Dhaka", "Ride: CNG Auto-rickshaw", "The end time is an estimate.",
    "This is a plan, not a booking.", "Open in NoboJatra: https://example.test/trip-summary?tripHistoryId=1&source=history",
  ].join("\n"));
  assert.deepEqual(section(event, "VALARM"), ["ACTION:DISPLAY", "DESCRIPTION:Dhanmondi → Gulshan 1", "TRIGGER:-PT30M"]);
  assert.equal(value(event, "RRULE"), null);
});

test("without a travel estimate, a ride or an address, they are left out", () => {
  for (const arrivalAt of [null, new Date("2026-12-01T03:00:00Z"), new Date("2026-12-01T02:00:00Z")]) {
    assert.equal(value(section(unfold(oneOff({ arrivalAt })), "VEVENT"), "DTEND"), null);
  }

  const event = section(unfold(oneOff({ arrivalAt: null, vehicleName: null }, null)), "VEVENT");
  assert.equal(value(event, "URL"), null);
  assert.equal(unescape(value(event, "DESCRIPTION")), "From: Dhanmondi, Dhaka\nTo: Gulshan 1, Dhaka\nThis is a plan, not a booking.");
});

test("a trip keeps its event ID, and a later copy has a higher number", () => {
  const later = new Date(NOW.getTime() + 5000);
  const get = (file, name) => value(section(unfold(file), "VEVENT"), name);

  const first = oneOff();
  const changed = oneOff({ departureAt: new Date("2026-12-02T03:00:00Z"), arrivalAt: null }, null, later);
  assert.equal(get(first, "UID"), "scheduled-665f00000000000000000002@nobojatra");
  assert.equal(get(changed, "UID"), get(first, "UID"));
  assert.equal(Number(get(changed, "SEQUENCE")) - Number(get(first, "SEQUENCE")), 5);

  const commute = weekly("Asia/Dhaka", ["MO"], "08:30");
  assert.equal(get(commute, "UID"), "saved-665f00000000000000000001@nobojatra");
  assert.equal(get(weekly("Asia/Dhaka", ["TU"], "09:00", later), "UID"), get(commute, "UID"));
  // The largest number the format allows isn't reached this century.
  const last = oneOff({}, null, new Date("2093-12-31T00:00:00Z"));
  assert.ok(Number(get(last, "SEQUENCE")) < 2 ** 31);
});

// ── Weekly trips and clock changes ──

test("every supported zone's definition matches the real clocks for ten years", () => {
  assert.equal(ALL_ZONES.length, 31);

  for (const timeZone of ALL_ZONES) {
    const lines = calendar.buildTimeZone(timeZone, NOW);
    assert.ok(lines, timeZone);
    assert.equal(value(lines, "TZID"), timeZone);
    const changes = readChanges(lines);

    for (let at = NOW.getTime(); at < Date.UTC(2036, 11, 31); at += DAY / 2) {
      if (readOffset(changes, at) !== realOffset(at, timeZone)) assert.fail(`${timeZone} at ${new Date(at).toISOString()}`);
    }
    // To the minute, at each change.
    for (const { at, to } of changes.filter((change) => change.at > NOW.getTime() && change.at < Date.UTC(2036, 11, 31))) {
      assert.equal(realOffset(at, timeZone), to, timeZone);
      assert.equal(realOffset(at - 60_000, timeZone), readOffset(changes, at - 60_000), timeZone);
    }
  }
});

test("a zone whose rule isn't known gives no file, not a wrong one", () => {
  // Other rules, other days, half-hour changes, and the southern hemisphere.
  for (const timeZone of ["Australia/Sydney", "Australia/Lord_Howe", "America/Santiago", "Africa/Cairo", "Asia/Jerusalem", "America/Havana", "Africa/Casablanca"]) {
    assert.equal(calendar.buildTimeZone(timeZone, NOW), null, timeZone);
    assert.equal(weekly(timeZone, ["MO"], "08:30"), null, timeZone);
  }
  // Same days as London, but an hour later on the clock.
  assert.equal(calendar.buildTimeZone("Europe/Paris", NOW), null);
  // Half hours are fine when the clocks never change.
  assert.match(calendar.buildTimeZone("Asia/Kolkata", NOW).join("\n"), /TZOFFSETTO:\+0530/);
});

test("a weekly trip stays at its local time through both clock changes", () => {
  const london = readWeekly(weekly("Europe/London", ["MO"], "08:30"), Date.UTC(2027, 11, 1));
  for (const expected of [
    "2027-03-22T08:30:00.000Z", "2027-03-29T07:30:00.000Z", // forward on 28 March
    "2027-10-25T07:30:00.000Z", "2027-11-01T08:30:00.000Z", // back on 31 October
  ]) assert.ok(london.includes(expected), expected);

  const newYork = readWeekly(weekly("America/New_York", ["MO"], "08:30"), Date.UTC(2027, 11, 1));
  for (const expected of [
    "2027-03-08T13:30:00.000Z", "2027-03-15T12:30:00.000Z", // forward on 14 March
    "2027-11-01T12:30:00.000Z", "2027-11-08T13:30:00.000Z", // back on 7 November
  ]) assert.ok(newYork.includes(expected), expected);

  for (const at of readWeekly(weekly("Asia/Dhaka", ["SU", "TH"], "08:30"), Date.UTC(2027, 11, 1))) {
    assert.match(at, /T02:30:00/);
  }
  for (const at of readWeekly(weekly("America/Phoenix", ["MO"], "08:30"), Date.UTC(2027, 11, 1))) {
    assert.match(at, /T15:30:00/);
  }
});

test("a file made in summer, or on the day the clocks change, is right too", () => {
  for (const at of ["2027-07-01T12:00:00Z", "2027-03-28T00:30:00Z", "2027-03-28T01:30:00Z", "2027-10-31T00:30:00Z", "2027-10-31T01:30:00Z", "2027-12-31T23:59:00Z", "2028-01-01T00:00:00Z"]) {
    const changes = readChanges(calendar.buildTimeZone("Europe/London", new Date(at)));
    for (let time = Date.parse(at); time < Date.parse(at) + 800 * DAY; time += DAY / 4) {
      if (readOffset(changes, time) !== realOffset(time, "Europe/London")) assert.fail(`${at}: ${new Date(time).toISOString()}`);
    }
  }
});

test("the first event is the next chosen day and time where the trip starts", () => {
  const first = (days, time, timeZone = "Asia/Dhaka", now = NOW) =>
    calendar.getFirstWeeklyStart({ days, time }, timeZone, new Date(now));

  // 29 November 2026 is a Sunday, and it's 12:00 in Dhaka.
  assert.equal(first(["SU"], "12:01"), "2026-11-29T12:01");
  assert.equal(first(["SU"], "12:00"), "2026-12-06T12:00");
  assert.equal(first(["SU", "TU"], "09:00"), "2026-12-01T09:00");
  assert.equal(first(["SA"], "00:00"), "2026-12-05T00:00");
  // Already Monday in Dhaka, and still Sunday in New York.
  assert.equal(first(["MO"], "09:00", "Asia/Dhaka", "2026-11-29T20:00:00Z"), "2026-11-30T09:00");
  assert.equal(first(["SU"], "23:00", "America/New_York", "2026-11-30T03:00:00Z"), "2026-11-29T23:00");
  // Across the new year.
  assert.equal(first(["FR"], "09:00", "Europe/London", "2026-12-31T12:00:00Z"), "2027-01-01T09:00");
  // 01:30 doesn't exist in London on 28 March 2027, so it starts a week later.
  assert.equal(first(["SU"], "01:30", "Europe/London", "2027-03-27T12:00:00Z"), "2027-04-04T01:30");
  assert.equal(first(["SU"], "01:30", "Europe/London", "2027-03-21T12:00:00Z"), "2027-04-04T01:30");

  const event = section(unfold(weekly("Europe/London", ["MO", "FR"], "08:30")), "VEVENT");
  assert.ok(event.includes("DTSTART;TZID=Europe/London:20261130T083000"));
  assert.equal(value(event, "RRULE"), "FREQ=WEEKLY;BYDAY=MO,FR");
  assert.equal(value(event, "DTEND"), null);
  assert.equal(value(event, "SUMMARY"), "Commute");
  assert.equal(value(section(event, "VALARM"), "TRIGGER"), "-PT30M");
});

test("days and times are checked", () => {
  const { parseWeeklyTimes } = calendar;

  assert.deepEqual(parseWeeklyTimes("WE,MO,MO", "08:30"), { ok: true, value: { days: ["MO", "WE"], time: "08:30" } });
  assert.equal(parseWeeklyTimes("SU", "00:00").ok, true);
  assert.equal(parseWeeklyTimes("SU", "23:59").ok, true);
  for (const days of [null, "", ",", "XX", "MO,XX", "mo", "1", "MO\r\nX:Y", "MO;COUNT=1"]) {
    assert.deepEqual(parseWeeklyTimes(days, "08:30"), { ok: false, message: "Choose at least one day." }, String(days));
  }
  for (const time of [null, "", "24:00", "8:30", "08:60", "08:30:00", "08:30\r\nX:Y", "noon"]) {
    assert.deepEqual(parseWeeklyTimes("MO", time), { ok: false, message: "Choose a time." }, String(time));
  }
});

// ── The endpoints ──

async function withAddress(address, run) {
  const before = process.env.BETTER_AUTH_URL;
  if (address === null) delete process.env.BETTER_AUTH_URL;
  else process.env.BETTER_AUTH_URL = address;
  const { warn, error } = console;
  console.warn = console.error = () => {};
  try {
    return await run();
  } finally {
    Object.assign(console, { warn, error });
    if (before === undefined) delete process.env.BETTER_AUTH_URL;
    else process.env.BETTER_AUTH_URL = before;
  }
}

const summaryOf = (rest = {}) => ({
  id: "abc", originLabel: "Dhanmondi, Dhaka", destinationLabel: "Gulshan 1, Dhaka", departureMode: "scheduled", vehicle: null,
  estimatedDepartureAt: new Date(Date.now() + DAY).toISOString(), estimatedArrivalAt: null, ...rest,
});
const savedOf = (rest = {}) => ({
  id: "abc", name: "Commute", origin: { label: "Dhanmondi, Dhaka" }, destination: { label: "Gulshan 1, Dhaka" }, timeZone: "Asia/Dhaka", ...rest,
});

function ask(kind, { userId = "owner", trip, search = "?days=MO&time=08:30", address = "https://app.example.test/base", fail = false } = {}) {
  const asked = [];
  // Only the owner's ID finds the trip, as in the real queries.
  const find = async (user, id) => {
    asked.push([user, id]);
    if (fail) throw new Error("secret database detail");
    return user === "owner" && id === "abc" ? trip : null;
  };
  const route = kind === "scheduled"
    ? load("app/api/trip-input/history/[tripHistoryId]/calendar/route.ts", {
        "@/lib/auth": { auth: { api: { getSession: async () => (userId ? { user: { id: userId } } : null) } } },
        "@/lib/trip-history": { getTripSummary: find },
      })
    : load("app/api/saved-trips/[savedTripId]/calendar/route.ts", {
        "@/lib/auth": { auth: { api: { getSession: async () => (userId ? { user: { id: userId } } : null) } } },
        "@/lib/saved-trips": { getSavedTrip: find },
      });

  return withAddress(address, async () => {
    const request = new Request(`http://evil.example/x${search}`, { headers: { host: "evil.example", "x-forwarded-host": "evil.example" } });
    const response = await route.GET(request, { params: Promise.resolve({ tripHistoryId: "abc", savedTripId: "abc" }) });
    return { status: response.status, headers: response.headers, text: await response.text(), asked };
  });
}

for (const [kind, trip] of [["scheduled", summaryOf()], ["saved", savedOf()]]) {
  test(`${kind}: the owner gets a private file, and no one else does`, async () => {
    const own = await ask(kind, { trip });
    assert.equal(own.status, 200);
    assert.equal(own.headers.get("content-type"), "text/calendar; charset=utf-8");
    assert.equal(own.headers.get("content-disposition"), 'attachment; filename="nobojatra-trip.ics"');
    assert.deepEqual(own.asked, [["owner", "abc"]]);
    assert.equal(value(section(unfold(own.text), "VEVENT"), "UID"), `${kind}-abc@nobojatra`);

    const other = await ask(kind, { trip, userId: "someone-else", search: "?days=MO&time=08:30&userId=owner" });
    assert.equal(other.status, 404);
    assert.deepEqual(other.asked, [["someone-else", "abc"]]);
    assert.doesNotMatch(other.text, /Dhanmondi|VCALENDAR/);

    const signedOut = await ask(kind, { trip, userId: null });
    assert.equal(signedOut.status, 401);
    assert.deepEqual(signedOut.asked, []);

    for (const { headers } of [own, other, signedOut]) assert.equal(headers.get("cache-control"), "private, no-store");

    const failed = await ask(kind, { trip, fail: true });
    assert.equal(failed.status, 500);
    assert.doesNotMatch(failed.text, /secret/);
  });

  test(`${kind}: the link uses the server's own address, never the request's`, async () => {
    const getUrl = async (address) => value(section(unfold((await ask(kind, { trip, address })).text), "VEVENT"), "URL");
    const page = kind === "scheduled" ? "/trip-summary?tripHistoryId=abc&source=history" : "/?savedTrip=abc";

    assert.equal(await getUrl("https://app.example.test/base"), `https://app.example.test${page}`);
    assert.equal(await getUrl("http://localhost:3000"), `http://localhost:3000${page}`);
    for (const address of [null, "", "app.example.test", "javascript:alert(1)"]) {
      const { status, text } = await ask(kind, { trip, address });
      assert.equal(status, 200);
      assert.doesNotMatch(text, /URL:|Open in NoboJatra|evil/);
    }
  });
}

test("only an upcoming scheduled trip can be added", async () => {
  for (const [rest, message] of [
    [{ departureMode: "now" }, /Only scheduled trips/],
    [{ estimatedDepartureAt: null }, /Only scheduled trips/],
    [{ estimatedDepartureAt: new Date(Date.now() - 1000).toISOString() }, /has passed/],
  ]) {
    const { status, text } = await ask("scheduled", { trip: summaryOf(rest) });
    assert.equal(status, 400);
    assert.match(JSON.parse(text).message, message);
  }
});

test("a weekly event needs valid days and time, and a known zone", async () => {
  for (const search of ["", "?days=MO", "?time=08:30", "?days=XX&time=08:30", "?days=MO&time=25:00"]) {
    const { status, asked, text } = await ask("saved", { trip: savedOf(), search });
    assert.equal(status, 400, search);
    assert.match(JSON.parse(text).message, /^Choose/);
    assert.deepEqual(asked, []);
  }

  // The zone comes from the trip, whatever the browser says.
  const { text } = await ask("saved", { trip: savedOf({ timeZone: "Europe/London" }), search: "?days=MO&time=08:30&timeZone=Asia/Dhaka" });
  assert.match(text, /DTSTART;TZID=Europe\/London:/);

  const unknown = await ask("saved", { trip: savedOf({ timeZone: "Australia/Sydney" }) });
  assert.equal(unknown.status, 422);
  assert.doesNotMatch(unknown.text, /VCALENDAR/);
});

// ── The page ──

test("a failure is found before the download, and described as elsewhere", async () => {
  const { checkFile } = load("lib/request-error.ts");
  const realFetch = globalThis.fetch;
  const check = async (answer) => {
    globalThis.fetch = async () => (answer instanceof Error ? Promise.reject(answer) : answer);
    try {
      return await checkFile("/file", { type: "text/calendar", fallback: "Could not make it." }).then(() => "ok", (error) => error.failure);
    } finally {
      globalThis.fetch = realFetch;
    }
  };
  const json = (status, message) => Response.json({ success: false, message }, { status });

  assert.equal(await check(new Response("BEGIN", { headers: { "Content-Type": "text/calendar; charset=utf-8" } })), "ok");
  assert.equal((await check(json(401, "x"))).kind, "signed_out");
  assert.deepEqual([(await check(json(404, "Trip was not found."))).kind, (await check(json(404, "Trip was not found."))).message], ["not_found", "Trip was not found."]);
  assert.equal((await check(json(400, "Choose a time."))).message, "Choose a time.");
  assert.equal((await check(new TypeError("Failed to fetch"))).kind, "unavailable");

  // A success that isn't the file is still a failure, and its text isn't shown.
  const html = () => new Response("<html>secret-host</html>", { headers: { "Content-Type": "text/html" } });
  // Nor is an error the file, whatever type it says it is.
  const mislabelled = new Response("secret-host", { status: 503, headers: { "Content-Type": "text/calendar" } });
  for (const answer of [mislabelled, html(), Response.json({ success: true }), new Response("<html>secret-host</html>", { status: 502 })]) {
    const failure = await check(answer);
    assert.equal(failure.kind, "unavailable");
    assert.doesNotMatch(failure.message, /secret|html/);
  }
});

test("both screens offer it, with its limits explained", () => {
  const download = read("components/calendar/CalendarDownload.tsx");
  const form = read("components/calendar/WeeklyCalendarForm.tsx");
  const scheduled = read("components/ScheduledTripsList.tsx");
  const manager = read("components/saved-trips/SavedTripsManager.tsx");

  assert.match(scheduled, /<AddToCalendarButton tripHistoryId=\{trip\.id\}/);
  assert.match(scheduled, /<CalendarLimits/);
  assert.match(manager, /<WeeklyCalendarForm/);
  assert.match(manager, /aria-expanded=\{calendarTripId === trip\.id\}/);
  assert.match(form, /<CalendarLimits/);
  assert.match(form, /<fieldset>\s*<legend/);

  assert.match(download, /some calendar apps\s+ignore it/);
  assert.match(download, /Changing or deleting the trip in NoboJatra doesn&apos;t change the calendar event/);
  assert.ok(download.indexOf("await checkFile(") < download.indexOf("link.click()"));
  // The zone belongs to the trip, so the browser never sends one.
  assert.doesNotMatch(form, /resolvedOptions|URLSearchParams\([^)]*timeZone/);
});
