import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { root } from "./support/load.mjs";

const form = fs.readFileSync(path.join(root, "components/map/RouteFinderForm.tsx"), "utf8");

test("stops are keyed by an id of their own, not by position", () => {
  assert.match(form, /key=\{stop\.id\}/);
  assert.doesNotMatch(form, /stops\.map\(\(stop, i\) => \(\s*<div\s*key=\{i\}/);
  // Every stop is given one: restored trips and newly added stops alike.
  assert.match(form, /id: `restored-\$\{index\}`/);
  assert.match(form, /const id = `stop-\$\{nextStopIdRef\.current\}`/);
});

test("the origin and destination can be swapped", () => {
  assert.match(form, /Swap origin and destination/);
  assert.match(form, /setOrigin\(destination\);\s*setOriginLabel\(destinationLabel\);\s*setDestination\(origin\);\s*setDestinationLabel\(originLabel\);/);
});

test("the schedule limits follow the clock, and a passed time is refused on submit", () => {
  // No longer fixed at the form's first render.
  assert.doesNotMatch(form, /const \[mountedAt\] = useState/);
  assert.match(form, /onFocus=\{\(\) => setClock\(Date\.now\(\)\)\}/);
  assert.match(form, /scheduledTime < getScheduleBounds\(Date\.now\(\), timeZones\)\.min/);
  assert.match(form, /That departure time has passed/);
});

test("finding the current location gives up, and says why it failed", () => {
  assert.match(form, /\{ timeout: GEOLOCATION_TIMEOUT_MS, maximumAge: GEOLOCATION_MAX_AGE_MS \}/);
  assert.match(form, /error\.code === error\.TIMEOUT/);
  assert.match(form, /error\.code === error\.PERMISSION_DENIED/);
  assert.match(form, /took too long/);
});

test("an empty stop is marked where it is", () => {
  assert.match(form, /showStopErrors && stop\.place === null && \(\s*<p role="alert"/);
  assert.match(form, /Choose a place for stop \{i \+ 1\}/);
});

const autocomplete = fs.readFileSync(path.join(root, "components/map/PlaceAutocomplete.tsx"), "utf8");
const planner = fs.readFileSync(path.join(root, "components/map/MapDashboardSection.tsx"), "utf8");
const card = fs.readFileSync(path.join(root, "components/map/RouteDetailCard.tsx"), "utf8");

test("place search runs only on text typed into a focused field", () => {
  // A picked place, a restored trip or a photo match writes the field from
  // outside; searching that re-opened the list and searched on page load.
  assert.match(autocomplete, /!focused \|\| value !== typedValue/);
  assert.match(autocomplete, /setTypedValue\(e\.target\.value\)/);
  // Saved places and search results are picked through one choose(), by
  // click or Enter, and it clears the typed text before handing the place on.
  assert.equal(autocomplete.match(/onSelect\(/g)?.length, 1);
  assert.match(autocomplete, /function choose\(place: PlaceResult\) \{\s*setTypedValue\(null\);\s*onSelect\(place\);/);
  assert.equal(autocomplete.match(/choose\(options\[activeOption\]\.place\)/g)?.length, 1);
  assert.equal(autocomplete.match(/choose\(option\.place\)/g)?.length, 1);
});

test("Plan Again brings the planner back into view", () => {
  assert.match(planner, /plannerTopRef\.current\?\.scrollIntoView\(/);
  assert.match(planner, /prefers-reduced-motion: reduce/);
});

test("an unchanged trip opened with Edit can be folded back", () => {
  assert.match(planner, /onDoneEditing=\{hasResults && editingTrip \?/);
  assert.match(form, /onDoneEditing && \(/);
  assert.match(form, /\(collapsed \? editButtonRef : doneButtonRef\)\.current\?\.focus\(\)/);
});

test("the route card does not call missing live traffic a failure", () => {
  assert.match(card, /liveTrafficAvailable && trafficError\s*\?\s*"Traffic unavailable"\s*:\s*"No live traffic"/);
  assert.match(planner, /liveTrafficAvailable=\{canRequestTraffic\(country, features\)\}/);
});
