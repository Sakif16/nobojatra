"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  AttributionControl,
  MapContainer,
  TileLayer,
  Polyline,
  useMap,
} from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { Maximize2, TrafficCone } from "lucide-react";
import AssistantWeatherCard from "@/components/assistant/AssistantWeatherCard";
import { useServerFeatures } from "@/components/features/FeatureProvider";
import { COUNTRY_CONFIG, type CountryCode } from "@/lib/country-config";
import type { TrafficRouteCard } from "@/lib/assistant/types";
import { canRequestTraffic } from "@/lib/feature-messages";
import { describeAccessGap } from "@/lib/route-access";
import PlaceWeatherMarker from "./PlaceWeatherMarker";
import type { MappedWeather, WeatherFocus } from "./AssistantPlannerProvider";
import {
  INACTIVE_ROUTE_COLOR,
  TRAFFIC_LEVEL_COLORS,
  TRAFFIC_LEVEL_LABELS,
  getTrafficSampleIndices,
  type LatLng,
  type RouteResult,
  type TripTrafficResult,
} from "@/lib/routing";

const ROUTE_STROKES = [
  { layer: "glow", color: "var(--route-accent)", weight: 14, opacity: 0.25 },
  { layer: "body", color: "var(--route-accent)", weight: 6, opacity: 0.9 },
  { layer: "core", color: "#fff0d9", weight: 2, opacity: 0.9 },
] as const;

function RouteStroke({ positions, stroke, trafficColor, delay = 0, duration }: {
  positions: RouteResult["coords"];
  stroke: (typeof ROUTE_STROKES)[number];
  trafficColor?: string;
  delay?: number;
  duration?: number;
}) {
  const line = useRef<L.Polyline | null>(null);
  useEffect(() => {
    if (duration === undefined) return;
    const element = line.current?.getElement() as SVGPathElement | undefined;
    element?.setAttribute("pathLength", "1");
    element?.style.setProperty("--planner-delay", `${delay}ms`);
    element?.style.setProperty("--planner-duration", `${duration}ms`);
  }, [positions, delay, duration]);
  const { layer, ...options } = stroke;
  return (
    <Polyline ref={line} positions={positions} interactive={false} pathOptions={{
      ...options,
      color: trafficColor && layer === "core"
        ? `color-mix(in srgb, ${trafficColor}, white 60%)`
        : trafficColor ?? stroke.color,
      opacity: trafficColor && layer === "glow" ? 0.5 : stroke.opacity,
      lineCap: "round",
      lineJoin: "round",
      className: `${duration === undefined ? "planner-traffic-preview" : "planner-route planner-route-segment"} planner-route-${layer}`,
    }} />
  );
}

function SelectedRoute({ coords, traffic, delay, duration }: {
  coords: RouteResult["coords"];
  traffic: TripTrafficResult | null;
  delay: number;
  duration: number;
}) {
  // Use the same paths before and after traffic arrives, so changing their
  // colors never restarts or interrupts the selection animation.
  const segments = useMemo(() => {
    const indices = getTrafficSampleIndices({ coords });
    const sections = indices.slice(1).map((endIndex, index) => {
      const positions = coords.slice(indices[index], endIndex + 1);
      const meters = positions.slice(1).reduce(
        (sum, point, i) => sum + L.latLng(positions[i]).distanceTo(point),
        0,
      );
      return { positions, meters };
    });
    const totalMeters = sections.reduce((sum, section) => sum + section.meters, 0);
    const timedSections = [];
    let progress = 0;
    for (const { positions, meters } of sections) {
      const fraction = totalMeters > 0 ? meters / totalMeters : 1 / sections.length;
      timedSections.push({ positions, start: progress, fraction });
      progress += fraction;
    }
    return timedSections;
  }, [coords]);

  // Draw the halo for every section beneath the body and core layers.
  return ROUTE_STROKES.flatMap((stroke) => segments.map((segment, index) => {
    const leg = traffic?.legs[index];
    return (
      <RouteStroke
        key={`${stroke.layer}-${index}`}
        positions={segment.positions}
        stroke={stroke}
        trafficColor={leg && TRAFFIC_LEVEL_COLORS[leg.congestionLevel]}
        delay={delay + duration * segment.start}
        duration={duration * segment.fraction}
      />
    );
  }));
}

const MAPBOX_TOKEN = process.env.NEXT_PUBLIC_MAPBOX_TOKEN;

// Each layer credits the provider whose tiles it shows, and only that one.
// Leaflet adds a layer's credit when the layer is added and removes it with
// the layer, so the traffic credit appears only while the overlay is on.
const OSM_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
const MAPBOX_ATTRIBUTION = '&copy; <a href="https://www.mapbox.com/about/maps/">Mapbox</a>';
const TOMTOM_ATTRIBUTION = '&copy; <a href="https://www.tomtom.com/">TomTom</a>';

/** Space kept clear around a fitted route, in pixels. */
const FIT_PADDING = 48;

/** The size of a card floating over the map's bottom-right corner. */
type MapOverlayReserve = { width: number; height: number };

type Props = {
  square?: boolean;
  choreographed?: boolean;
  routeChanged?: boolean;
  /**
   * The country the trip is in. Decides whether the traffic overlay and
   * legend are offered at all — where there is no live traffic the overlay
   * tiles are blank, which looks like clear roads — and how far the map can
   * be zoomed out and panned.
   */
  country: CountryCode;
  origin?: LatLng | null;
  destination?: LatLng | null;
  stops: LatLng[];
  routes: RouteResult[];
  activeRouteId: string | null;
  onSelectRoute?: (id: string) => void;
  traffic?: TripTrafficResult | null;
  trafficLoading?: boolean;
  /**
   * A card the page floats over the map's bottom-right corner on wide
   * screens. Fitting the route keeps it out from under the card.
   */
  overlayReserve?: MapOverlayReserve | null;
  weatherFocus?: WeatherFocus | null;
  onClearWeather?: () => void;
  trafficPreview?: TrafficRouteCard | null;
};

function TrafficLegend({
  traffic,
  loading,
}: {
  traffic: TripTrafficResult | null | undefined;
  loading: boolean | undefined;
}) {
  return (
    <div className="pointer-events-none absolute top-3 right-3 z-1000 flex flex-col gap-1.5 rounded-xl border border-border bg-card px-3 py-2 text-xs shadow-sm">
      {loading ? (
        <span className="text-muted-foreground">Checking live traffic…</span>
      ) : (
        <>
          <span className="font-medium text-foreground">Route traffic</span>
          {(["low", "moderate", "high"] as const).map((level) => (
            <span key={level} className="flex items-center gap-1.5 text-muted-foreground">
              <span
                className="inline-block h-1.5 w-4 rounded-full"
                style={{ background: TRAFFIC_LEVEL_COLORS[level] }}
              />
              {level === "high" ? "Heavy or severe traffic" : TRAFFIC_LEVEL_LABELS[level]}
            </span>
          ))}
          {traffic?.isPeakHour && (
            <span className="mt-0.5 border-t border-border pt-1 font-medium text-primary">
              {/* Read off the traffic result, not the active profile: a stored
                  trip keeps the country it was planned in. */}
              {COUNTRY_CONFIG[traffic.country].label} peak-hour departure
            </span>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Padding for fitting the route. On wide screens a page may float a card over
 * the map's bottom-right corner; the route gives up a strip on one side so it
 * never ends under the card — the right side or the bottom, whichever leaves
 * it more room. Below `lg` the card sits under the map, so nothing is kept.
 */
function fitPadding(map: L.Map, reserve: MapOverlayReserve | null | undefined): L.FitBoundsOptions {
  const edge = L.point(FIT_PADDING, FIT_PADDING);

  if (!reserve || !window.matchMedia("(min-width: 1024px)").matches) {
    return { paddingTopLeft: edge, paddingBottomRight: edge };
  }

  const { x: width, y: height } = map.getSize();
  const roomIfRightKept = (width - reserve.width) * height;
  const roomIfBottomKept = width * (height - reserve.height);

  return {
    paddingTopLeft: edge,
    paddingBottomRight:
      roomIfRightKept >= roomIfBottomKept
        ? L.point(FIT_PADDING + reserve.width, FIT_PADDING)
        : L.point(FIT_PADDING, FIT_PADDING + reserve.height),
  };
}

/*
 * Below lg the map sits in the page's scroll and is nearly as wide as a
 * phone, so a one-finger swipe on it panned the map and never scrolled the
 * page: the results under it were hard to reach. On a narrow touch screen one
 * finger now scrolls the page and two fingers move and zoom the map. With
 * dragging off, Leaflet's own stylesheet relaxes the container's
 * touch-action to pan-x pan-y, and its pinch handler pans with the fingers.
 * Wider or mouse-driven screens keep one-finger dragging.
 */
const TWO_FINGER_QUERY = "(max-width: 1023.98px) and (pointer: coarse)";

function TwoFingerPan({ onHint }: { onHint: (show: boolean) => void }) {
  const map = useMap();

  useEffect(() => {
    const query = window.matchMedia(TWO_FINGER_QUERY);
    const container = map.getContainer();
    let hideTimer: ReturnType<typeof setTimeout> | undefined;

    function apply() {
      if (query.matches) map.dragging.disable();
      else map.dragging.enable();
      onHint(false);
    }
    // A one-finger swipe that scrolls the page shows the hint, so a user who
    // meant to move the map learns how.
    function handleTouchMove(event: TouchEvent) {
      if (!query.matches) return;
      clearTimeout(hideTimer);
      if (event.touches.length !== 1) {
        onHint(false);
        return;
      }
      onHint(true);
      hideTimer = setTimeout(() => onHint(false), 1500);
    }

    apply();
    query.addEventListener("change", apply);
    container.addEventListener("touchmove", handleTouchMove, { passive: true });
    return () => {
      clearTimeout(hideTimer);
      query.removeEventListener("change", apply);
      container.removeEventListener("touchmove", handleTouchMove);
    };
  }, [map, onHint]);

  return null;
}

function FitBounds({
  origin,
  destination,
  stops,
  routes,
  fitRequest,
  reserve,
  trafficPreview,
}: { origin: LatLng; destination: LatLng; stops: LatLng[]; routes: RouteResult[];
  /** Bumped by the "Fit route" button to refit after the user has panned away. */
  fitRequest: number;
  reserve: MapOverlayReserve | null | undefined;
  trafficPreview?: TrafficRouteCard | null;
}) {
  const map = useMap();
  // Read at fit time rather than refitting when it changes: a card appearing
  // (a vehicle being picked) should not move a map the user is looking at.
  const reserveRef = useRef(reserve);

  useEffect(() => {
    reserveRef.current = reserve;
  });

  useEffect(() => {
    const points: [number, number][] = [
      [origin.lat, origin.lng],
      [destination.lat, destination.lng],
      ...stops.map((s): [number, number] => [s.lat, s.lng]),
      ...routes.flatMap((r) => r.coords),
      ...(trafficPreview?.segments.flatMap((segment) => segment.coords) ?? []),
    ];
    if (points.length === 0) return;
    const bounds = L.latLngBounds(points);
    // Capped so a very short trip is not shown at street-corner zoom.
    map.fitBounds(bounds, { ...fitPadding(map, reserveRef.current), maxZoom: 16 });
    // Re-run whenever the route set or any waypoint changes, and when the user
    // asks for the route back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [origin.lat, origin.lng, destination.lat, destination.lng, stops, routes, fitRequest, trafficPreview]);

  return null;
}

/**
 * Keeps the map on the country being planned in: it cannot be panned away
 * from it, or zoomed out past the level that shows all of it. Without this the
 * map zoomed out to a repeating world with empty space above and below it.
 * Recomputed when the map is resized, since the zoom that fits the country
 * depends on the map's size.
 */
function CountryLimits({ country }: { country: CountryCode }) {
  const map = useMap();

  useEffect(() => {
    const { west, south, east, north } = COUNTRY_CONFIG[country].bounds;
    const bounds = L.latLngBounds([south, west], [north, east]).pad(0.1);
    const applyMinZoom = () => map.setMinZoom(Math.max(2, map.getBoundsZoom(bounds, false)));

    map.setMaxBounds(bounds);
    applyMinZoom();
    map.on("resize", applyMinZoom);

    return () => {
      map.off("resize", applyMinZoom);
    };
  }, [country, map]);

  return null;
}

function FocusWeather({ card }: { card: MappedWeather }) {
  const map = useMap();
  useEffect(() => {
    map.setView([card.map.lat, card.map.lng], Math.max(13, map.getMinZoom()), { animate: false });
  }, [card, map]);
  return null;
}

/**
 * Renders its children as a Leaflet control, so it stacks with the zoom
 * buttons in the same corner instead of being placed by hand beside them.
 * Clicks and scrolls on it stay with the control rather than reaching the map.
 */
function MapControl({ position, children }: { position: L.ControlPosition; children: ReactNode }) {
  const map = useMap();
  const [element] = useState(() => {
    const div = L.DomUtil.create("div", "leaflet-bar planner-map-control");
    L.DomEvent.disableClickPropagation(div);
    L.DomEvent.disableScrollPropagation(div);
    return div;
  });

  useEffect(() => {
    const control = new L.Control({ position });
    control.onAdd = () => element;
    control.addTo(map);

    return () => {
      control.remove();
    };
  }, [element, map, position]);

  return createPortal(children, element);
}

const NO_STOPS: LatLng[] = [];
const NO_ROUTES: RouteResult[] = [];

export default function RouteMap({
  square = false,
  choreographed = false,
  routeChanged = false,
  country: plannerCountry,
  origin: plannedOrigin,
  destination: plannedDestination,
  stops: plannedStops,
  routes: plannedRoutes,
  activeRouteId,
  onSelectRoute,
  traffic,
  trafficLoading,
  overlayReserve,
  weatherFocus,
  onClearWeather,
  trafficPreview,
}: Props) {
  const [showTrafficTiles, setShowTrafficTiles] = useState(false);
  const [fitRequest, setFitRequest] = useState(0);
  const [twoFingerHint, setTwoFingerHint] = useState(false);
  const country = trafficPreview?.country ?? plannerCountry;
  const origin: LatLng | null | undefined = trafficPreview?.origin ?? plannedOrigin;
  const destination: LatLng | null | undefined = trafficPreview?.destination ?? plannedDestination;
  const stops = trafficPreview ? NO_STOPS : plannedStops;
  const routes = trafficPreview ? NO_ROUTES : plannedRoutes;
  const weather = weatherFocus?.card;
  // Off where the country has no live traffic, and where this server has no
  // traffic key: the overlay would only load blank tiles.
  const trafficAvailable = canRequestTraffic(country, useServerFeatures());
  const hasTrip = Boolean(origin && destination);
  const isRoundTrip = Boolean(origin && destination && destination.lat === origin.lat && destination.lng === origin.lng);
  const activeRoute =
    routes.find((r) => r.id === activeRouteId) ?? routes[0] ?? null;

  const destinationIndex = stops.length + 1;
  const waypointLabels = [origin, ...stops, destination].map((point) => point?.label ?? point?.name);
  function accessNotesFor(...indices: number[]) {
    return (activeRoute?.accessGaps ?? [])
      .filter((gap) => indices.includes(gap.waypointIndex))
      .map((gap) => describeAccessGap(gap, waypointLabels));
  }

  // /api/tiles/tomtom/[z]/[x]/[y] proxies TomTom's traffic tiles server-side
  // so the API key never reaches the browser — used whenever no Mapbox
  // token (a token designed to be public) is configured.
  const trafficTileUrl = MAPBOX_TOKEN
    ? `https://api.mapbox.com/styles/v1/mapbox/traffic-day-v2/tiles/{z}/{x}/{y}?access_token=${MAPBOX_TOKEN}`
    : `/api/tiles/tomtom/{z}/{x}/{y}`;

  const hasMultipleAlternatives = routes.length > 1 && (activeRoute?.legs.length ?? 0) <= 1;

  const routeTraffic = trafficAvailable && !trafficLoading && traffic?.country === country && activeRoute &&
    getTrafficSampleIndices(activeRoute).length === traffic.legs.length + 1
    ? traffic
    : null;

  return (
    /*
     * `isolate` is load-bearing, not cosmetic. Leaflet's stylesheet gives its
     * panes and controls z-indexes from 200 up to 1000, and this wrapper had no
     * stacking context of its own — so those values competed directly with the
     * rest of the page and won against anything below 1000. The photo-location
     * modal (z-50) opened *behind* the map because of it, and the navbar (z-40)
     * and notification toasts (z-70) were one map away from the same bug.
     *
     * Isolating here rather than at each call site keeps the guarantee with the
     * component that owns the Leaflet instance: every map gets it for free.
     */
    <div className="planner-map relative isolate h-full w-full">
      {/* One map for the component's whole life. It used to be keyed on
          whether a trip was shown, so every search and every edit to the
          form destroyed it and built a new one — reloading every tile and
          flashing the empty map each time. A new trip now just refits it;
          a cleared trip leaves the view where it was. */}
      <MapContainer
        center={origin && destination ? [origin.lat, origin.lng] : COUNTRY_CONFIG[country].defaultMapView.center}
        zoom={origin && destination ? 13 : COUNTRY_CONFIG[country].defaultMapView.zoom}
        zoomControl
        // Placed bottom-left below, so the chat button in the bottom-right
        // corner never covers the map credits the tile providers require.
        attributionControl={false}
        scrollWheelZoom
        maxBoundsViscosity={1}
        style={{
          height: "100%",
          width: "100%",
          borderRadius: square ? 0 : "1rem",
          background: MAPBOX_TOKEN ? "#f2efe9" : undefined,
        }}
      >
        {/* Mapbox Streets also uses OpenStreetMap data, so it credits both. */}
        <TileLayer
          attribution={MAPBOX_TOKEN ? `${MAPBOX_ATTRIBUTION} ${OSM_ATTRIBUTION}` : OSM_ATTRIBUTION}
          className={MAPBOX_TOKEN ? undefined : "osm-basemap-tiles"}
          noWrap
          // Keep a ring of loaded tiles around the view, and load new ones
          // once a zoom settles rather than at every step of it: fewer empty
          // tiles to show through while moving.
          keepBuffer={6}
          updateWhenZooming={false}
          url={
            MAPBOX_TOKEN
              ? `https://api.mapbox.com/styles/v1/mapbox/streets-v12/tiles/256/{z}/{x}/{y}?access_token=${MAPBOX_TOKEN}`
              : "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
          }
        />

        {/* Traffic tile overlay (Mapbox or TomTom) */}
        {hasTrip && trafficAvailable && trafficTileUrl && showTrafficTiles && (
          <TileLayer
            attribution={MAPBOX_TOKEN ? MAPBOX_ATTRIBUTION : TOMTOM_ATTRIBUTION}
            url={trafficTileUrl}
            opacity={0.9}
            noWrap
          />
        )}

        {/* Alternative (non-active) routes render faded, active route on top */}
        {hasTrip && hasMultipleAlternatives &&
          routes
            .filter((r) => r.id !== activeRoute?.id)
            .map((r) => (
              <Polyline
                key={r.id}
                positions={r.coords}
                pathOptions={{
                  color: INACTIVE_ROUTE_COLOR,
                  weight: 4,
                  opacity: 0.45,
                  dashArray: "8 8",
                }}
                eventHandlers={{
                  click: () => onSelectRoute?.(r.id),
                }}
              />
            ))}

        {hasTrip && activeRoute && (
          <SelectedRoute
            key={activeRoute.id}
            coords={activeRoute.coords}
            traffic={routeTraffic}
            delay={choreographed && !routeChanged ? 350 : 0}
            duration={choreographed && routeChanged ? 550 : 750}
          />
        )}
        {trafficPreview && ROUTE_STROKES.flatMap((stroke) => trafficPreview.segments.map(({ coords, congestionLevel }, index) => (
          <RouteStroke
            key={`${stroke.layer}-${index}`}
            positions={coords}
            stroke={stroke}
            trafficColor={TRAFFIC_LEVEL_COLORS[congestionLevel]}
          />
        )))}

        {origin && destination && <PlaceWeatherMarker
          key={`origin-${country}-${origin.lat}-${origin.lng}`}
          point={origin}
          role={isRoundTrip ? "Origin and destination" : "Origin"}
          pinLabel="A"
          country={country}
          animationDelay={choreographed ? 150 : 0}
          accessNotes={isRoundTrip ? accessNotesFor(0, destinationIndex) : accessNotesFor(0)}
        />}
        {origin && destination && stops.map((stop, index) => {
          const stopNumber = index + 1;
          return (
            <PlaceWeatherMarker
              key={`stop-${stopNumber}-${country}-${stop.lat}-${stop.lng}`}
              point={stop}
              role={`Stop ${stopNumber}`}
              pinLabel={stopNumber}
              country={country}
              animationDelay={choreographed ? 150 + stopNumber * 80 : stopNumber * 70}
              accessNotes={accessNotesFor(stopNumber)}
            />
          );
        })}
        {/* A round trip ends where it starts. Drawing "B" there would cover
            "A", so the one marker stands for both. */}
        {origin && destination && !isRoundTrip && (
          <PlaceWeatherMarker
            key={`destination-${country}-${destination.lat}-${destination.lng}`}
            point={destination}
            role="Destination"
            pinLabel="B"
            country={country}
            animationDelay={choreographed ? 150 + destinationIndex * 80 : destinationIndex * 70}
            accessNotes={accessNotesFor(destinationIndex)}
          />
        )}

        <AttributionControl position="bottomleft" />
        <TwoFingerPan onHint={setTwoFingerHint} />
        <CountryLimits country={weather?.map.country ?? country} />
        {weatherFocus && weather && (
          <>
            <FocusWeather card={weather} />
            <PlaceWeatherMarker
              key={`weather-${weatherFocus.revision}`}
              point={{ lat: weather.map.lat, lng: weather.map.lng, label: weather.location }}
              role={weather.language === "bn" ? "আবহাওয়া" : "Weather"}
              pinLabel="weather"
              country={weather.map.country}
              animationDelay={0}
              accessNotes={[]}
              details={<AssistantWeatherCard card={weather} embedded />}
            />
          </>
        )}
        {!weather && origin && destination && <FitBounds
          origin={origin}
          destination={destination}
          stops={stops}
          routes={routes}
          fitRequest={fitRequest}
          reserve={overlayReserve}
          trafficPreview={trafficPreview}
        />}

        {/* Under the zoom buttons. Once the user pans or zooms away there was
            no way back to the whole route short of searching again. */}
        {hasTrip && <MapControl position="topleft">
          <button
            type="button"
            onClick={() => { onClearWeather?.(); setFitRequest((request) => request + 1); }}
            aria-label="Fit route"
            title="Fit route"
          >
            <Maximize2 size={15} aria-hidden="true" />
          </button>
        </MapControl>}

        {hasTrip && trafficAvailable && <MapControl position="topleft">
          <button
            type="button"
            onClick={() => setShowTrafficTiles((s) => !s)}
            aria-pressed={showTrafficTiles}
            className="planner-map-control-label"
          >
            <TrafficCone size={14} aria-hidden="true" /> Traffic
          </button>
        </MapControl>}
      </MapContainer>

      {/* Above the tiles and route, under Leaflet's controls (z-index 800+). */}
      <div
        aria-hidden="true"
        className={`pointer-events-none absolute inset-0 z-[700] flex items-center justify-center bg-background/60 px-6 text-center text-sm font-medium text-foreground transition-opacity duration-200 ${square ? "" : "rounded-2xl"} ${twoFingerHint ? "opacity-100" : "opacity-0"}`}
      >
        Use two fingers to move the map
      </div>

      {hasTrip && (trafficPreview || routeTraffic || (trafficAvailable && showTrafficTiles && trafficLoading)) && (
        <TrafficLegend traffic={trafficPreview ? null : traffic} loading={!trafficPreview && trafficLoading} />
      )}
    </div>
  );
}
