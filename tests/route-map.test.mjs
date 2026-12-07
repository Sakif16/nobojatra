import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { load, root } from "./support/load.mjs";

const map = fs.readFileSync(path.join(root, "components/map/RouteMap.tsx"), "utf8");
const placeMarker = fs.readFileSync(path.join(root, "components/map/PlaceWeatherMarker.tsx"), "utf8");
const css = fs.readFileSync(path.join(root, "app/globals.css"), "utf8");

test("escapeHtml preserves text when interpolated into HTML", () => {
  const { escapeHtml } = load("lib/escape-html.ts");

  assert.equal(
    escapeHtml(`<img src=x onerror="alert('x')">`),
    "&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt;",
  );
  assert.equal(escapeHtml("Fish & Chips `shop`"), "Fish &amp; Chips &#96;shop&#96;");
  assert.equal(escapeHtml(3), "3");
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml("Dhanmondi 27"), "Dhanmondi 27");
});

test("each marker names its place, as text", () => {
  assert.match(map, /role=\{isRoundTrip \? "Origin and destination" : "Origin"\}/);
  assert.match(map, /role="Destination"/);
  assert.match(placeMarker, /aria-label=\{name \? `\$\{role\}: \$\{name\}` : role\}/);
  assert.match(placeMarker, /<Popover.Title[^>]*>\{name \|\| role\}<\/Popover.Title>/);
  assert.match(placeMarker, /className="planner-pin-name">\{name\}/);
});

test("numbered stops use the shared place card with their own location and access notes", () => {
  const stopMarker = map.match(/<PlaceWeatherMarker\s+key=\{`stop-[\s\S]*?\/>/)?.[0];
  assert.ok(stopMarker);
  assert.match(stopMarker, /point=\{stop\}/);
  assert.match(stopMarker, /role=\{`Stop \$\{stopNumber\}`\}/);
  assert.match(stopMarker, /pinLabel=\{stopNumber\}/);
  assert.match(stopMarker, /accessNotes=\{accessNotesFor\(stopNumber\)\}/);
});

test("the map can be brought back to the route, and refits when a stop changes", () => {
  assert.match(map, /Fit route/);
  assert.match(map, /setFitRequest\(\(request\) => request \+ 1\)/);
  assert.match(map, /\[origin\.lat, origin\.lng, destination\.lat, destination\.lng, stops, routes, fitRequest, trafficPreview\]/);
});

test("only the providers whose tiles are on screen are credited", () => {
  // The base map credits its provider and OpenStreetMap data.
  assert.match(map, /MAPBOX_TOKEN \? `\$\{MAPBOX_ATTRIBUTION\} \$\{OSM_ATTRIBUTION\}` : OSM_ATTRIBUTION/);
  // The traffic overlay carries its own credit, shown only while it is on.
  assert.match(map, /attribution=\{MAPBOX_TOKEN \? MAPBOX_ATTRIBUTION : TOMTOM_ATTRIBUTION\}/);
  assert.match(map, /tomtom\.com/);
  assert.match(map, /https:\/\/tile\.openstreetmap\.org\/\{z\}\/\{x\}\/\{y\}\.png/);
  assert.match(map, /mapbox\/streets-v12\/tiles\/256\/\{z\}\/\{x\}\/\{y\}/);
});

test("only the OpenStreetMap basemap is darkened and zoom controls stay visible", () => {
  assert.match(map, /zoomControl\s*\n/);
  assert.doesNotMatch(map, /carto|place-labels/i);
  assert.match(map, /className=\{MAPBOX_TOKEN \? undefined : "osm-basemap-tiles"\}/);
  assert.match(css, /\.osm-basemap-tiles \.leaflet-tile \{\s*filter: invert\(1\)/);
  assert.doesNotMatch(map, /\bdetectRetina(\s*=|[ \t]*\n)/);
});

test("the map is not rebuilt between searches and uses its basemap background", () => {
  // A key on the map container destroyed and rebuilt it on every search.
  assert.doesNotMatch(map, /<MapContainer\s+key=/);
  // Leaflet's own empty-map colour is #ddd; the planner map overrides it.
  assert.match(css, /\.planner-map \.leaflet-container \{\s*background: var\(--map-background\);/);
});

test("the map stays on the trip's country", () => {
  assert.match(map, /COUNTRY_CONFIG\[country\]\.bounds/);
  assert.match(map, /map\.setMaxBounds\(bounds\)/);
  assert.match(map, /map\.setMinZoom\(/);
  assert.match(map, /maxBoundsViscosity=\{1\}/);
  assert.match(map, /noWrap/);
});

test("a fitted route stays clear of the floating card", () => {
  assert.match(map, /paddingBottomRight/);
  for (const page of ["components/map/MapDashboardSection.tsx", "components/FareResults.tsx"]) {
    const source = fs.readFileSync(path.join(root, page), "utf8");
    assert.match(source, /overlayReserve=\{/, page);
  }
});
