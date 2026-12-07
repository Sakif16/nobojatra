"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { X } from "lucide-react";
import AssistantWeatherCard from "@/components/assistant/AssistantWeatherCard";
import RouteFinderForm, { type RouteFormValues } from "./RouteFinderForm";
import PlanAgainCards, { type FrequentTripCard } from "@/components/home/PlanAgainCards";
import RouteResults from "./RouteResults";
import { useCountry } from "@/components/country/CountryProvider";
import { useServerFeatures } from "@/components/features/FeatureProvider";
import RouteDetailCard from "./RouteDetailCard";
import PlannerFarePreview from "./PlannerFarePreview";
import { useAssistantPlanner } from "./AssistantPlannerProvider";
import MapShell, { MAP_OVERLAY_RESERVE } from "@/components/layout/MapShell";
import { SkeletonRows } from "@/components/ui/skeleton";
import Panel from "@/components/ui/panel";
import { buttonVariants } from "@/components/ui/button";
import type { SavedPlaceOption } from "./PlaceAutocomplete";
import {
  fetchRoutes,
  TRAFFIC_LEVEL_LABELS,
  updateTripHistorySelectedRoute,
  type RouteResult,
  type TripTrafficResult,
} from "@/lib/routing";
import { createPlannerTrafficCache } from "@/lib/planner-traffic";
import type {
  TripLocation,
  TripValidationErrors,
  ValidatedTripInput,
} from "@/lib/trip-input";
import { describeAccessGap } from "@/lib/route-access";
import { describeTollDetour } from "@/lib/route-comparison";
import { formatTripDateTime } from "@/lib/trip-time";
import { canRequestTraffic, describeTrafficUnavailable } from "@/lib/feature-messages";
import { readJson } from "@/lib/read-json";
import { getErrorMessage } from "@/lib/request-error";
import StatusMessage from "@/components/ui/status-message";
import type { RestoredPlannerTrip } from "@/lib/planner-restore";

type RouteSaveStatus =
  | "idle"
  | "saving"
  | "saved"
  | "saved_vehicle_cleared"
  | "error";

type TrafficDeparture = {
  departureMode: "now" | "scheduled";
  /** The departure instant the server resolved from the form's local time. */
  scheduledAt: string | null;
  /** The IANA zone at the origin, which that instant is shown in. */
  timeZone: string;
};

type TripValidationResponse =
  | {
      success: true;
      data: ValidatedTripInput;
    }
  | {
      success: false;
      errors: TripValidationErrors;
    };

type Props = {
  plannerHeader?: React.ReactNode;
  defaultPassengerCount?: number;
  defaultDepartureMode?: RouteFormValues["departureMode"];
  /** Feature information shown below Plan Again. */
  aside?: React.ReactNode;
  /** Home/Work/custom shortcuts shown when origin or destination is empty. */
  savedPlaces?: SavedPlaceOption[];
  /**
   * Frequent trips shown as "Plan Again" cards below the planner. They are
   * rendered here so a card click runs the search directly as an event,
   * rather than being relayed through a parent prop and an effect.
   */
  frequentTrips?: FrequentTripCard[];
  /**
   * A trip to open the form with, filled in but not yet searched — a saved
   * trip chosen with "Plan this trip".
   */
  initialTrip?: RouteFormValues | null;
  initialResults?: RestoredPlannerTrip | null;
  showFarePreview?: boolean;
  restoreError?: boolean;
};

function getFirstValidationError(errors: TripValidationErrors) {
  const firstStopError = errors.stops?.find(Boolean);

  return (
    errors.origin ??
    errors.destination ??
    firstStopError ??
    errors.passengerCount ??
    errors.departureMode ??
    errors.scheduledAt ??
    errors.avoidTolls ??
    "Please check your trip details."
  );
}

const RouteMap = dynamic(() => import("./RouteMap"), {
  ssr: false,
  loading: () => (
    <div className="flex h-full w-full items-center justify-center bg-(--map-background) text-sm text-muted-foreground">
      Loading map…
    </div>
  ),
});

/**
 * The planner, remounted whenever the country changes.
 *
 * A plan belongs to one country: its places sit inside that service area and
 * its routes, fares and trip record were made for it. Switching country keeps
 * this component on screen (the switcher refreshes server data in place), so
 * without the key a Dhaka search would stay up under a UK planner, with a fare
 * button still pointing at the Dhaka trip. Starting clean is the one state
 * that cannot be inconsistent.
 */
export default function MapDashboardSection(props: Props) {
  const country = useCountry();
  const { tripFocus } = useAssistantPlanner();
  // A link to another stored trip (the assistant's "Open in planner", for
  // one) can arrive while the planner is already on screen. Its state is
  // only read from the restored trip when it mounts, so a new trip starts a
  // new planner too.
  const restored = props.initialResults;
  const revision = restored && tripFocus?.tripHistoryId === restored.tripHistoryId && tripFocus.routeId === restored.selectedRouteId
    ? tripFocus.revision
    : 0;
  const restoring = restored
    ? `${restored.tripHistoryId}:${restored.selectedRouteId}:${revision}`
    : props.restoreError ? "restore-error" : props.defaultDepartureMode ?? "now";

  return <Planner key={`${country}:${restoring}`} {...props} />;
}

function Planner({
  plannerHeader,
  defaultPassengerCount,
  defaultDepartureMode,
  aside,
  savedPlaces,
  frequentTrips,
  initialTrip,
  initialResults,
  showFarePreview,
  restoreError,
}: Props) {
  const country = useCountry();
  const { tripFocus, weatherFocus, setWeatherFocus, trafficFocus, setTrafficFocus } = useAssistantPlanner();
  const restored = initialResults?.country === country ? initialResults : null;
  const features = useServerFeatures();
  const router = useRouter();
  const [origin, setOrigin] = useState<TripLocation | null>(restored?.values.origin ?? null);
  const [destination, setDestination] = useState<TripLocation | null>(restored?.values.destination ?? null);
  const [stops, setStops] = useState<TripLocation[]>(restored?.values.stops ?? []);
  const [routes, setRoutes] = useState<RouteResult[]>(restored?.routes ?? []);
  const [traffic, setTraffic] = useState<TripTrafficResult | null>(null);
  const [trafficLoading, setTrafficLoading] = useState(false);
  const [trafficError, setTrafficError] = useState<string | null>(restored ? "Traffic has not been refreshed for this restored route. Travel times are estimates without live traffic." : null);
  const [trafficDeparture, setTrafficDeparture] =
    useState<TrafficDeparture | null>(restored ? { departureMode: restored.values.departureMode, scheduledAt: restored.scheduledAt, timeZone: restored.timeZone } : null);
  const trafficRequestRef = useRef(0);
  const trafficCacheRef = useRef<ReturnType<typeof createPlannerTrafficCache> | null>(null);
  const [activeRouteId, setActiveRouteId] = useState<string | null>(restored?.selectedRouteId ?? null);
  const [searchSequence, setSearchSequence] = useState(0);
  const [routeChanged, setRouteChanged] = useState(false);
  const [passengerCount, setPassengerCount] = useState(restored?.values.passengerCount ?? 1);
  // Whether the routes on screen were found avoiding tolls.
  const [avoidedTolls, setAvoidedTolls] = useState(restored?.values.avoidTolls ?? false);
  const [editingTrip, setEditingTrip] = useState(false);
  const [tripHistoryId, setTripHistoryId] = useState<string | null>(restored?.tripHistoryId ?? null);
  const [historyMessage, setHistoryMessage] = useState<string | null>(restored ? "Restored from trip history" : null);
  const [routeSaveStatus, setRouteSaveStatus] = useState<RouteSaveStatus>("idle");
  // The route search the screen is waiting on. A search that is replaced or
  // made irrelevant is aborted, and its answer ignored if it still arrives.
  const searchRef = useRef<AbortController | null>(null);
  const plannerTopRef = useRef<HTMLDivElement>(null);
  // Route choices are stored one at a time, in the order they were clicked.
  const routeSelectRef = useRef(0);
  const routeSaveQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(restoreError ? "This trip or route could not be restored in the current country." : null);
  // The revision keys the form, so every Plan Again click remounts it with
  // that trip, even when a trip was already restored.
  const [restoredTrip, setRestoredTrip] = useState<{
    values: RouteFormValues;
    revision: number;
  } | null>(restored ? { values: restored.values, revision: 0 } : initialTrip ? { values: initialTrip, revision: 0 } : null);

  // Leaving the planner or changing country drops the search and its traffic.
  useEffect(() => () => {
    searchRef.current?.abort();
    trafficCacheRef.current?.abort();
    trafficRequestRef.current += 1;
  }, []);

  const openedFromAssistant = restored !== null
    && tripFocus?.tripHistoryId === restored.tripHistoryId
    && tripFocus.routeId === restored.selectedRouteId;
  const checkSelectedTraffic = useEffectEvent(() => {
    const route = routes.find((option) => option.id === activeRouteId);
    if (route && trafficDeparture) void loadRouteTraffic(route, routes, trafficDeparture);
  });
  useEffect(() => {
    if (!openedFromAssistant) return;
    const requestId = trafficRequestRef.current;
    const timer = window.setTimeout(() => {
      if (requestId === trafficRequestRef.current) checkSelectedTraffic();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [openedFromAssistant]);

  async function handleRouteSelect(routeId: string) {
    setWeatherFocus(null);
    setTrafficFocus(null);
    if (routeId !== activeRouteId) setRouteChanged(true);
    setActiveRouteId(routeId);

    const selectedRoute = routes.find((route) => route.id === routeId);
    if (selectedRoute && trafficDeparture) {
      void loadRouteTraffic(selectedRoute, routes, trafficDeparture);
    }

    if (!tripHistoryId) return;

    const selectId = routeSelectRef.current + 1;
    routeSelectRef.current = selectId;
    setHistoryMessage(null);
    setRouteSaveStatus("saving");

    // Two quick clicks used to send two writes that could land in either
    // order, storing a route other than the one left highlighted. Each write
    // now waits for the one before it, and a click that has since been
    // replaced is not written at all.
    const save = routeSaveQueueRef.current
      .catch(() => undefined)
      .then(() =>
        routeSelectRef.current === selectId
          ? updateTripHistorySelectedRoute(tripHistoryId, routeId)
          : null
      );
    routeSaveQueueRef.current = save;

    try {
      const saved = await save;
      if (routeSelectRef.current !== selectId) return;
      setRouteSaveStatus(saved?.vehicleChoiceCleared ? "saved_vehicle_cleared" : "saved");
    } catch (err) {
      console.warn("Unable to update selected route:", err);
      if (routeSelectRef.current !== selectId) return;
      setRouteSaveStatus("error");
    }
  }

  /**
   * Drops everything a search produced, and any search still on its way.
   *
   * Results are only ever shown for the inputs that produced them: this runs
   * before a new search starts and whenever the form is edited.
   */
  function clearResults() {
    setWeatherFocus(null);
    setTrafficFocus(null);
    searchRef.current?.abort();
    searchRef.current = null;
    trafficCacheRef.current?.abort();
    trafficCacheRef.current = null;
    trafficRequestRef.current += 1;
    routeSelectRef.current += 1;
    setLoading(false);
    setError(null);
    setOrigin(null);
    setDestination(null);
    setStops([]);
    setRoutes([]);
    setAvoidedTolls(false);
    setActiveRouteId(null);
    setTraffic(null);
    setTrafficLoading(false);
    setTrafficError(null);
    setTrafficDeparture(null);
    setTripHistoryId(null);
    setHistoryMessage(null);
    setRouteSaveStatus("idle");
  }

  async function loadRouteTraffic(
    route: RouteResult,
    routeOptions: RouteResult[],
    departure: TrafficDeparture
  ) {
    const requestId = trafficRequestRef.current + 1;
    trafficRequestRef.current = requestId;
    setTrafficError(null);

    // Nothing to ask for: the route's time stays the car-route estimate.
    if (!canRequestTraffic(country, features)) {
      setTraffic(null);
      setTrafficLoading(false);
      setTrafficError(
        `${describeTrafficUnavailable(country, features)} Travel times are estimates without traffic.`
      );
      return;
    }

    const trafficCache = trafficCacheRef.current ??= createPlannerTrafficCache(routeOptions, departure);
    const cached = trafficCache.getCached(route.id);
    setTraffic(cached ?? null);
    setTrafficLoading(!cached);
    if (cached) return;

    try {
      const routeTraffic = await trafficCache.load(route);
      if (trafficRequestRef.current === requestId) {
        setTraffic(routeTraffic);
      }
      void trafficCache.preload();
    } catch (trafficErr) {
      if (trafficRequestRef.current === requestId) {
        setTrafficError(
          getErrorMessage(trafficErr, "Live traffic is unavailable for this route.")
        );
      }
    } finally {
      if (trafficRequestRef.current === requestId) {
        setTrafficLoading(false);
      }
    }
  }

  async function findRoutes(values: RouteFormValues) {
    setEditingTrip(false);
    clearResults();

    // Whichever search was started last owns the screen. An earlier one that
    // answers late — two Plan Again cards clicked in a row — is discarded.
    const search = new AbortController();
    searchRef.current = search;
    setLoading(true);

    try {
      const validationResponse = await fetch("/api/trip-input/validate", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        signal: search.signal,
        body: JSON.stringify({
          origin: values.origin,
          destination: values.destination,
          stops: values.stops,
          passengerCount: values.passengerCount,
          avoidTolls: values.avoidTolls,
          departureMode: values.departureMode,
          scheduledLocal: values.scheduledLocal,
          country,
        }),
      });

      const validation =
        await readJson<TripValidationResponse>(validationResponse);

      if (!validationResponse.ok || !validation.success) {
        throw new Error(
          validation.success
            ? "Please check your trip details."
            : getFirstValidationError(validation.errors)
        );
      }

      const originPt = validation.data.origin;
      const destPt = validation.data.destination;
      const stopPts = validation.data.stops;

      const result = await fetchRoutes(originPt, destPt, stopPts, {
        passengerCount: validation.data.passengerCount,
        avoidTolls: validation.data.avoidTolls,
        departureMode: validation.data.departureMode,
        scheduledAt: validation.data.scheduledAt ?? null,
        signal: search.signal,
      });

      if (search.signal.aborted) return;

      setOrigin(originPt);
      setDestination(destPt);
      setStops(stopPts);
      setPassengerCount(validation.data.passengerCount);
      setRoutes(result.routes);
      setAvoidedTolls(validation.data.avoidTolls);
      setSearchSequence((sequence) => sequence + 1);
      setRouteChanged(false);
      setTripHistoryId(result.tripHistoryId);
      setHistoryMessage(
        result.tripHistoryId ? "Saved to trip history" : null
      );
      const firstRoute = result.routes[0] ?? null;
      const departure = {
        departureMode: validation.data.departureMode,
        scheduledAt: validation.data.scheduledAt ?? null,
        timeZone: validation.data.timeZone,
      } satisfies TrafficDeparture;
      setActiveRouteId(firstRoute?.id ?? null);
      setTrafficDeparture(departure);
      if (firstRoute) void loadRouteTraffic(firstRoute, result.routes, departure);
    } catch (err) {
      // A replaced search has nothing to report; its replacement owns the UI.
      if (search.signal.aborted) return;
      setError(getErrorMessage(err, "Failed to find routes"));
    } finally {
      if (searchRef.current === search) {
        searchRef.current = null;
        setLoading(false);
      }
    }
  }

  function handleSubmit(values: RouteFormValues) {
    void findRoutes(values);
  }

  // "Plan Again": refill the form with the trip and re-run the search.
  //
  // The cards sit below the full-height map, so the search they start runs
  // off-screen. Scroll back up to the planner, where its results appear.
  function handlePlanAgain(values: RouteFormValues) {
    setRestoredTrip((previous) => ({
      values,
      revision: (previous?.revision ?? 0) + 1,
    }));
    void findRoutes(values);
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    plannerTopRef.current?.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
  }

  const hasResults = origin !== null && destination !== null && routes.length > 0;

  // Read off the route being shown: each alternative meets the road at its own
  // point. The labels are this user's own, joined here rather than on the
  // server, where routes are cached without them.
  const shownRoute = routes.find((route) => route.id === activeRouteId) ?? routes[0];
  const waypointLabels = [origin?.label, ...stops.map((stop) => stop.label), destination?.label];
  const accessNotes = (shownRoute?.accessGaps ?? []).map((gap) =>
    describeAccessGap(gap, waypointLabels)
  );
  const detourWarning = shownRoute && origin && destination
    ? describeTollDetour(shownRoute, [origin, ...stops, destination], avoidedTolls)
    : null;

  // Use the active route for fare params, falling back to the first route.
  const fareRoute =
    routes.find((r) => r.id === activeRouteId) ?? routes[0] ?? null;
  const preview = tripFocus?.preview;
  const seedFares = preview && preview.tripHistoryId === tripHistoryId && preview.routeId === fareRoute?.id && !preview.faresUnavailable
    ? preview.rides
    : undefined;

  function handleViewFares() {
    if (!fareRoute || !tripHistoryId) return;
    const params = new URLSearchParams({
      tripHistoryId,
      routeId: fareRoute.id,
    });
    router.push(`/fares?${params.toString()}`);
  }

  return (
    <>
      {/* Plan Again scrolls back to here. The margin keeps it below the
          sticky navbar. */}
      <div ref={plannerTopRef} aria-hidden="true" className="scroll-mt-(--app-header-height)" />
      <MapShell
        mapId="planner-map"
        sidebar={ <>
          {plannerHeader}
          <RouteFinderForm
            key={restoredTrip ? `restored-${restoredTrip.revision}` : "fresh"}
            onSubmit={handleSubmit}
            onInputChange={clearResults}
            loading={loading}
            defaultPassengerCount={defaultPassengerCount}
            defaultDepartureMode={defaultDepartureMode}
            initialValues={restoredTrip?.values ?? null}
            submitLabel="Find best route"
            savedPlaces={savedPlaces}
            collapsed={hasResults && !editingTrip}
            onEdit={() => setEditingTrip(true)}
            // Only while the results still match the form: any edit clears
            // them, and then there is no summary to go back to.
            onDoneEditing={hasResults && editingTrip ? () => setEditingTrip(false) : undefined}
          />

          {error && <StatusMessage>{error}</StatusMessage>}

          {loading && <SkeletonRows label="Finding route options..." />}

          {hasResults && (
            <>
              {trafficDeparture?.scheduledAt && (
                <p className="px-3 text-xs text-muted-foreground">
                  Departing{" "}
                  {formatTripDateTime(
                    trafficDeparture.scheduledAt,
                    trafficDeparture.timeZone
                  )}
                </p>
              )}

              <RouteResults
                key={searchSequence}
                routes={routes}
                activeRouteId={activeRouteId}
                onSelect={handleRouteSelect}
                savedMessage={historyMessage}
                routeSaveStatus={routeSaveStatus}
                traffic={traffic}
                trafficLoading={trafficLoading}
                trafficError={trafficError}
                accessNotes={accessNotes}
                avoidTolls={avoidedTolls}
                detourWarning={detourWarning}
              />
            </>
          )}
        </> }
        map={
            <RouteMap
              square
              choreographed
              routeChanged={routeChanged}
              overlayReserve={trafficFocus ? MAP_OVERLAY_RESERVE : hasResults ? (showFarePreview ? { ...MAP_OVERLAY_RESERVE, height: 470 } : MAP_OVERLAY_RESERVE) : null}
              weatherFocus={weatherFocus}
              trafficPreview={trafficFocus}
              onClearWeather={() => setWeatherFocus(null)}
              country={country}
              origin={origin}
              destination={destination}
              stops={stops}
              routes={routes}
              activeRouteId={activeRouteId}
              onSelectRoute={handleRouteSelect}
              traffic={traffic}
              trafficLoading={trafficLoading}
            />
        }
        overlay={trafficFocus ? (
            <section aria-label="Traffic route details">
              <Panel className="bg-card shadow-lg">
                <div className="flex items-start justify-between gap-2">
                  <h2 className="text-sm font-semibold text-foreground">
                    {trafficFocus.origin.label.split(",")[0]} → {trafficFocus.destination.label.split(",")[0]}
                  </h2>
                  <button type="button" aria-label="Dismiss traffic route" onClick={() => setTrafficFocus(null)} className={buttonVariants({ variant: "ghost", size: "icon", className: "size-11" })}>
                    <X aria-hidden="true" />
                  </button>
                </div>
                <p className="text-sm text-foreground">{TRAFFIC_LEVEL_LABELS[trafficFocus.congestionLevel]} · {trafficFocus.travelMinutes} min estimated</p>
                {trafficFocus.departure && <p className="mt-1 text-xs text-muted-foreground">Departing {trafficFocus.departure}</p>}
                <p className="mt-2 text-xs text-muted-foreground">TomTom · Checked {trafficFocus.checkedAt}</p>
              </Panel>
            </section>
          ) : weatherFocus ? (
            <Panel className="bg-card">
              <AssistantWeatherCard key={weatherFocus.revision} card={weatherFocus.card} embedded onDismiss={() => setWeatherFocus(null)} />
            </Panel>
          ) : hasResults && origin && destination && shownRoute ? (
              <RouteDetailCard
                key={searchSequence}
                route={shownRoute}
                origin={origin.label}
                destination={destination.label}
                passengers={passengerCount}
                traffic={traffic}
                trafficLoading={trafficLoading}
                trafficError={trafficError}
                liveTrafficAvailable={canRequestTraffic(country, features)}
                onRetryTraffic={trafficDeparture ? () => void loadRouteTraffic(shownRoute, routes, trafficDeparture) : undefined}
                departure={trafficDeparture?.scheduledAt ? formatTripDateTime(trafficDeparture.scheduledAt, trafficDeparture.timeZone) : null}
                accessNote={accessNotes[0]}
                canViewFares={Boolean(tripHistoryId)}
                onViewFares={handleViewFares}
                farePreview={showFarePreview && tripHistoryId && fareRoute ? (
                  <PlannerFarePreview key={`${tripHistoryId}:${fareRoute.id}`} tripHistoryId={tripHistoryId} routeId={fareRoute.id} country={country} seed={seedFares} />
                ) : undefined}
              />
          ) : null}
      />
      {frequentTrips && (
        <div className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
          <PlanAgainCards trips={frequentTrips} onPlanAgain={handlePlanAgain} />
        </div>
      )}
      {aside && <div className="mx-auto w-full max-w-7xl px-4 pb-8 sm:px-6 lg:px-8">{aside}</div>}
    </>
  );
}
