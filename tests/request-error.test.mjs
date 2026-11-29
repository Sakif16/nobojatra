import assert from "node:assert/strict";
import test from "node:test";

import { load } from "./support/load.mjs";

// Loaded once, so every `instanceof` below means the same class.
const readJson = load("lib/read-json.ts");
const requests = load("lib/request-error.ts", { "@/lib/read-json": readJson });

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const html = (status, headers = {}) =>
  new Response("<html>nginx: upstream secret-host failed</html>", { status, headers: { "content-type": "text/html", ...headers } });

/** Makes one request, with fetch answering or throwing as told. */
async function request(answer, { onLine = true } = {}) {
  const previous = { fetch: globalThis.fetch, navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator") };
  globalThis.fetch = async () => {
    if (answer instanceof Response) return answer;
    throw answer;
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine } });

  try {
    return await requests.requestJson("/api/thing", { fallback: "Could not load it." }).then(
      (data) => ({ data }),
      (error) => ({ error, failure: error.failure }),
    );
  } finally {
    globalThis.fetch = previous.fetch;
    if (previous.navigator) Object.defineProperty(globalThis, "navigator", previous.navigator);
    else delete globalThis.navigator;
  }
}

test("a success is returned as it is", async () => {
  assert.deepEqual((await request(json({ success: true, trips: [1] }))).data, { success: true, trips: [1] });
});

test("each failure says what happened and whether trying again could help", async () => {
  const no = (message) => ({ success: false, message });
  const cases = [
    [json(no("Authentication required."), 401), "signed_out", /signed out/, false],
    [json(no("Trip was not found."), 404), "not_found", /^Trip was not found\.$/, false],
    [json(no("That search is too long."), 400), "invalid", /^That search is too long\.$/, false],
    [json(no("Changed in another tab."), 409), "invalid", /another tab/, false],
    [json(no("Place search is temporarily unavailable."), 502), "unavailable", /^Place search is temporarily/, true],
    [json({}, 500), "unavailable", /^Could not load it\.$/, true],
    // A 200 that does not say it succeeded.
    [json({ trips: [] }), "unavailable", /^Could not load it\.$/, true],
    [json(null), "unavailable", /^Could not load it\.$/, true],
  ];

  for (const [answer, kind, message, canRetry] of cases) {
    const { error, failure } = await request(answer);
    assert.ok(error instanceof requests.RequestError);
    assert.equal(failure.kind, kind);
    assert.match(failure.message, message);
    assert.equal(error.message, failure.message);
    assert.equal(failure.canRetry, canRetry, kind);
  }
});

test("a lost connection is never shown as the browser's own error", async () => {
  const offline = await request(new TypeError("Failed to fetch"), { onLine: false });
  assert.equal(offline.failure.kind, "offline");
  assert.equal(offline.failure.canRetry, true);

  const unreachable = await request(new TypeError("Failed to fetch"));
  assert.equal(unreachable.failure.kind, "unavailable");
  assert.equal(unreachable.failure.canRetry, true);

  const timeout = await request(new DOMException("signal timed out", "TimeoutError"));
  assert.equal(timeout.failure.kind, "unavailable");
  assert.equal(timeout.failure.canRetry, true);

  for (const { failure } of [offline, unreachable, timeout]) {
    assert.doesNotMatch(failure.message, /Failed to fetch|signal/);
  }
});

test("a cancelled request stays an AbortError, so callers can ignore it", async () => {
  const { error } = await request(new DOMException("Aborted", "AbortError"));
  assert.equal(error.name, "AbortError");
  assert.equal(error instanceof requests.RequestError, false);
});

test("text that is not the app's own is never shown", async () => {
  const answers = [
    html(502),
    html(404),
    html(403),
    html(200),
    json({ message: "nginx: upstream secret-host failed" }, 500),
    json({ error: "secret-host" }, 400),
    new Response('{"success":fal', { status: 500, headers: { "content-type": "application/json" } }),
  ];

  for (const answer of answers) {
    const { failure } = await request(answer);
    assert.ok(failure.message.length > 0);
    assert.doesNotMatch(failure.message, /secret-host|nginx|html|JSON|Unexpected token/);
  }

  // A missing page from the host is not a missing trip.
  assert.equal((await request(html(404))).failure.kind, "unavailable");
  // Its other statuses still mean what they say.
  assert.equal((await request(html(401))).failure.kind, "signed_out");
  assert.equal((await request(html(429, { "retry-after": "5" }))).failure.retryAfter, 5);

  const long = await request(json({ success: false, message: "x".repeat(5000) }, 400));
  assert.equal(long.failure.message.length, 300);
});

test("a limit can be retried only when the server says when", async () => {
  const waits = await request(json({ success: false, message: "Too many searches." }, 429, { "retry-after": "12" }));
  assert.deepEqual(
    [waits.failure.kind, waits.failure.message, waits.failure.canRetry, waits.failure.retryAfter],
    ["limited", "Too many searches.", true, 12],
  );

  // The daily budget: waiting a moment will not bring it back.
  const spent = await request(json({ success: false, message: "The demo has reached today's limit for place search." }, 429));
  assert.equal(spent.failure.canRetry, false);
  assert.equal(spent.failure.retryAfter, null);
  assert.match(spent.failure.message, /today's limit/);
});

test("Retry-After is read as seconds or a date, and ignored otherwise", () => {
  const now = Date.parse("2026-11-29T10:00:00Z");

  assert.equal(requests.parseRetryAfter("30", now), 30);
  assert.equal(requests.parseRetryAfter(" 0 ", now), 0);
  assert.equal(requests.parseRetryAfter("Sun, 29 Nov 2026 10:00:45 GMT", now), 45);
  assert.equal(requests.parseRetryAfter("Sun, 29 Nov 2026 09:00:00 GMT", now), 0);
  for (const value of [null, "", "soon", "-5", "1.5"]) assert.equal(requests.parseRetryAfter(value, now), null, String(value));
});

test("the request ID comes from the body or header, and only if it looks like one", async () => {
  const id = "a65b9864-bbba-4ef5-867f-1ca710fa4387";
  const failed = { success: false, message: "Please try again." };

  assert.equal((await request(json({ ...failed, requestId: id }, 500))).failure.requestId, id);
  assert.equal((await request(json(failed, 500, { "x-request-id": id }))).failure.requestId, id);
  assert.equal((await request(html(502, { "x-request-id": id }))).failure.requestId, id);
  assert.equal((await request(json({ ...failed, requestId: "<b>not an id</b>" }, 500))).failure.requestId, null);
});

test("any other error gets the screen's own words", () => {
  const { toRequestFailure } = requests;

  assert.equal(toRequestFailure(new Error("internal detail"), "Could not load it.").message, "Could not load it.");
  assert.equal(toRequestFailure("odd", "Could not load it.").message, "Could not load it.");
  assert.match(toRequestFailure(new readJson.UnexpectedResponseError(502), "x").message, /not responding/);
});
