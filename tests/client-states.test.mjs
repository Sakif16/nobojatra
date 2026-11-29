import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { load, root } from "./support/load.mjs";

const response = (body, { status = 200, type = "application/json" } = {}) =>
  new Response(body, { status, headers: type ? { "content-type": type } : {} });

test("a reply that is not JSON becomes a readable error, not a parser message", async () => {
  const { readJson, UnexpectedResponseError } = load("lib/read-json.ts");

  assert.deepEqual(await readJson(response('{"success":true}')), { success: true });
  // An API error is still JSON and is handed to the caller as it is.
  assert.deepEqual(await readJson(response('{"message":"No"}', { status: 400 })), { message: "No" });

  // What a proxy or the host sends when the app itself did not answer.
  const cases = [
    [response("<!DOCTYPE html><html>502 Bad Gateway</html>", { status: 502, type: "text/html" }), /not responding properly/],
    [response("<html>Sign in</html>", { status: 200, type: "text/html" }), /unexpected response/],
    [response("", { status: 504, type: null }), /not responding properly/],
    // Labelled JSON but cut off part way.
    [response('{"success":tr', { status: 200 }), /unexpected response/],
  ];

  for (const [reply, message] of cases) {
    await assert.rejects(readJson(reply), (error) => {
      assert.equal(error instanceof UnexpectedResponseError, true);
      assert.match(error.message, message);
      assert.doesNotMatch(error.message, /Unexpected token|JSON/);
      return true;
    });
  }
});

test("the browser's API calls go through the safe reader where the message is shown", () => {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

  for (const file of [
    "components/map/MapDashboardSection.tsx",
    "lib/routing.ts",
    "lib/geocode.ts",
    "components/saved-trips/SavedTripForm.tsx",
    "components/saved-trips/SavedTripsManager.tsx",
    "components/notifications/NotificationBell.tsx",
    "app/(main)/profile/profile-form.tsx",
  ]) {
    // requestJson reads its answers with readJson.
    assert.match(read(file), /readJson<|requestJson[<(]/, file);
  }
  assert.match(read("lib/request-error.ts"), /await readJson</);

  // Saving a profile always releases its button, whatever came back.
  const profile = read("app/(main)/profile/profile-form.tsx");
  assert.match(profile, /finally \{\s*setIsSaving\(false\);/);
  assert.match(profile, /finally \{\s*setIsDeleting\(false\);/);
});

test("every route has a loading, error and not-found state to fall back on", () => {
  for (const file of ["app/(main)/loading.tsx", "app/(main)/error.tsx", "app/global-error.tsx", "app/not-found.tsx"]) {
    assert.equal(fs.existsSync(path.join(root, file)), true, file);
  }

  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  // Error boundaries must be client components, and offer a way to retry.
  for (const file of ["app/(main)/error.tsx", "app/global-error.tsx"]) {
    assert.match(read(file), /^"use client";/);
    assert.match(read(file), /onClick=\{retry\}/);
  }
  // The raw error text is logged, not shown.
  assert.doesNotMatch(read("app/(main)/error.tsx"), /\{error\.message\}/);
});

test("a failed load offers to try again, and only a 404 says not found", () => {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

  for (const file of [
    "components/TripSummary.tsx",
    "components/FareResults.tsx",
    "components/TripHistoryList.tsx",
    "components/saved-trips/SavedTripsManager.tsx",
  ]) {
    const screen = read(file);
    assert.match(screen, /useLoad\(/, file);
    assert.match(screen, /<LoadError[\s\S]*?onRetry=\{retry\}/, file);
    // Focus has somewhere to go when the button is replaced.
    assert.match(screen, /ref=\{regionRef\} tabIndex=\{-1\}/, file);
  }
  assert.match(read("components/notifications/NotificationCenter.tsx"), /<LoadError[^>]*onRetry=\{retry\}/);

  const summary = read("components/TripSummary.tsx");
  assert.equal(summary.match(/Trip not found/g).length, 1);
  assert.match(summary, /notFoundTitle="Trip not found"/);

  const loadError = read("components/ui/load-error.tsx");
  assert.match(loadError, /const notFound = failure\.kind === "not_found"/);
  assert.match(loadError, /role="alert"/);
  // Its heading already says so.
  assert.match(loadError, /failure\.kind === "offline"\s+\? "Check your connection, then try again\."/);
  // Fares that failed to load say nothing about whether the trip has a map.
  assert.match(read("components/FareResults.tsx"), /failure \? 'The map could not be loaded\.'/);
  assert.match(loadError, /\{failure\.canRetry && \(/);
});

test("results belong to the request they answer", () => {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  const hook = read("lib/use-load.ts");

  assert.match(hook, /outcome\?\.request === request \? outcome : null/);
  assert.equal(hook.match(/if \(controller\.signal\.aborted\) return;/g).length, 2);
  assert.match(hook, /return \(\) => controller\.abort\(\)/);

  // History's totals come from the current filters' answer, and a failure is
  // not reported as having no plans.
  const history = read("components/TripHistoryList.tsx");
  assert.match(history, /const summary = data\?\.summary \?\? null/);
  assert.match(history, /failure\s+\? 'Your saved plans could not be shown\.'/);
  assert.match(history, />Clear filters</);

  // A failed delete is separate from a failed load, so the list stays.
  const saved = read("components/saved-trips/SavedTripsManager.tsx");
  assert.match(saved, /\{deleteError && <StatusMessage/);
  assert.match(saved, /setDeleteError\(toRequestFailure\(error, DELETE_FALLBACK\)\.message\)/);
});

test("place search says when nothing matches, and passes on the server's message", () => {
  const search = fs.readFileSync(path.join(root, "components/map/PlaceAutocomplete.tsx"), "utf8");

  assert.match(search, /No places found for “\{value\.trim\(\)\}”\. Try a nearby area or a different spelling\./);
  // Not for text that has changed since.
  assert.match(search, /noMatchFor === value/);
  assert.match(search, /setError\(toRequestFailure\(err, PLACE_SEARCH_FALLBACK\)\.message\)/);
});

test("the browser's own error text is never shown", () => {
  const { getErrorMessage } = load("lib/request-error.ts");

  assert.equal(getErrorMessage(new Error("Pick an origin."), "Could not save."), "Pick an origin.");
  assert.equal(getErrorMessage("odd", "Could not save."), "Could not save.");
  assert.doesNotMatch(getErrorMessage(new TypeError("Failed to fetch"), "Could not save."), /Failed to fetch/);

  const files = fs.readdirSync(path.join(root, "components"), { recursive: true }).filter((file) => file.endsWith(".tsx"));
  for (const file of files) {
    assert.doesNotMatch(
      fs.readFileSync(path.join(root, "components", file), "utf8"),
      /instanceof Error\s*\?\s*\w+\.message/,
      file,
    );
  }
});

test("every page says when the device is offline, without resending anything", () => {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  const bar = read("components/layout/OfflineBar.tsx");

  assert.match(read("app/layout.tsx"), /<OfflineBar \/>/);
  assert.match(bar, /role="status"/);
  assert.match(bar, /addEventListener\("online"/);
  assert.match(bar, /addEventListener\("offline"/);
  assert.doesNotMatch(bar, /fetch\(/);
});
