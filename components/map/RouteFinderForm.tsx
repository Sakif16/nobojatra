"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Camera,
  LocateFixed,
  Minus,
  Plus,
  Search,
  X,
} from "lucide-react";
import PlaceAutocomplete, { type SavedPlaceOption } from "./PlaceAutocomplete";
import ImageLocationModal from "./ImageLocationModal";
import AvoidTollsField from "./AvoidTollsField";
import type { PlaceResult } from "@/lib/geocode";
import { reverseGeocode } from "@/lib/geocode";
import {
  DEFAULT_STOP_DWELL_MINUTES,
  MAX_STOP_DWELL_MINUTES,
  MIN_STOP_DWELL_MINUTES,
  SCHEDULE_WINDOW_DAYS,
  getServiceAreaName,
  isInsideServiceArea,
} from "@/lib/trip-input";
import { COUNTRY_CONFIG, hasTollInfo } from "@/lib/country-config";
import { formatLocalDateTime } from "@/lib/trip-time";
import { useCountry } from "@/components/country/CountryProvider";
import { Button, buttonVariants } from "@/components/ui/button";
import Chip from "@/components/ui/chip";
import SelectField from "@/components/ui/select-field";
import StatusMessage from "@/components/ui/status-message";
import { fieldClassName } from "@/components/ui/field-styles";
import { isConfigured } from "@/lib/env";
import { cn } from "@/lib/utils";

type RouteStopValue = PlaceResult & {
  dwellMinutes?: number;
};

export type RouteFormValues = {
  origin: PlaceResult;
  destination: PlaceResult;
  stops: RouteStopValue[];
  passengerCount: number;
  avoidTolls: boolean;
  departureMode: "now" | "scheduled";
  /**
   * The scheduled departure as a wall-clock time at the origin
   * ("2026-09-20T09:00"). It names no zone: the server reads it in the
   * origin's zone, never in this browser's.
   */
  scheduledLocal: string | null;
};

type StopField = {
  /**
   * Stays with the stop when it is moved or another is removed. Rows are keyed
   * on it: keyed by position, moving a stop left the inputs where they were and
   * swapped their contents, so the cursor and an open suggestion list stayed
   * behind on the wrong stop.
   */
  id: string;
  label: string;
  place: PlaceResult | null;
  dwellMinutes: number;
};

type Props = {
  onSubmit: (values: RouteFormValues) => void;
  /**
   * Called when a trip input changes after the form first rendered: a place
   * picked or cleared, a stop, the passenger count, or the departure. Results
   * already on screen were made for the old inputs and no longer apply.
   */
  onInputChange?: () => void;
  loading?: boolean;
  submitLabel?: string;
  loadingLabel?: string;
  /** Comes from the signed-in user's saved travel defaults. */
  defaultPassengerCount?: number;
  /** Departure mode for a new trip with no restored details. */
  defaultDepartureMode?: RouteFormValues["departureMode"];
  /** Replays a trip picked from a "Plan Again" card. */
  initialValues?: RouteFormValues | null;
  /** Home/Work/custom shortcuts shown when origin or destination is empty. */
  savedPlaces?: SavedPlaceOption[];
  collapsed?: boolean;
  onEdit?: () => void;
  /**
   * Given while the form was opened with Edit and nothing has changed yet:
   * shows a Done button that folds it back into the summary.
   */
  onDoneEditing?: () => void;
};

const MIN_PASSENGERS = 1;
const MAX_PASSENGERS = 8;
const MAX_STOPS = 6;
const SCHEDULE_DEFAULT_LEAD_MS = 60 * 60 * 1000;
const CURRENT_LOCATION_LABEL = "Current location";
const GEOLOCATION_TIMEOUT_MS = 10_000;
const GEOLOCATION_MAX_AGE_MS = 60_000;

// Stretches to the field's own height rather than hard-coding one, so the
// button stays square with the input if the field padding ever changes.
const cameraButtonClassName =
  "flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground";

// Remove, move up and move down on each stop: WCAG 2.5.8 asks for 24px, and
// a finger needs about 44px.
const stopControlClassName = "text-muted-foreground disabled:opacity-30 pointer-coarse:size-11";

/**
 * The earliest and latest times the picker offers, as clock times in the
 * country being planned in rather than on this browser's clock — someone
 * planning a Dhaka trip from London is choosing a Dhaka time.
 *
 * A country with several zones cannot know the trip's zone until the server
 * has seen the origin, so the range runs from the earliest clock reading among
 * them to the latest. The server applies the exact limit in the origin's zone.
 */
function getScheduleBounds(nowMs: number, timeZones: string[]) {
  // "YYYY-MM-DDTHH:mm" strings sort in time order.
  const clockReadings = (instantMs: number) =>
    timeZones.map((zone) => formatLocalDateTime(new Date(instantMs), zone)).sort();

  return {
    min: clockReadings(nowMs + 60 * 1000)[0],
    max: clockReadings(nowMs + SCHEDULE_WINDOW_DAYS * 24 * 60 * 60 * 1000).at(-1) as string,
    // An hour ahead on the latest of those clocks, so the prefilled time is
    // still in the future in every zone by the time the form is submitted.
    initial: clockReadings(nowMs + SCHEDULE_DEFAULT_LEAD_MS).at(-1) as string,
  };
}

export default function RouteFinderForm({
  onSubmit,
  onInputChange,
  loading,
  submitLabel = "Find Best Route",
  loadingLabel = "Finding routes…",
  defaultPassengerCount = 2,
  defaultDepartureMode = "now",
  initialValues,
  savedPlaces,
  collapsed = false,
  onEdit,
  onDoneEditing,
}: Props) {
  const country = useCountry();
  // Public model URLs are frozen into the client bundle at build time.
  const photoSearchAvailable = isConfigured(process.env.NEXT_PUBLIC_TM_MODEL_URL);
  const [originLabel, setOriginLabel] = useState(
    initialValues?.origin.label ?? ""
  );
  const [origin, setOrigin] = useState<PlaceResult | null>(
    initialValues?.origin ?? null
  );

  const [destinationLabel, setDestinationLabel] = useState(
    initialValues?.destination.label ?? ""
  );
  const [destination, setDestination] = useState<PlaceResult | null>(
    initialValues?.destination ?? null
  );

  const [passengers, setPassengers] = useState(
    initialValues?.passengerCount ?? defaultPassengerCount
  );
  const canAvoidTolls = hasTollInfo(country);
  const [avoidTolls, setAvoidTolls] = useState(canAvoidTolls && (initialValues?.avoidTolls ?? false));
  const [mode, setMode] = useState<"now" | "schedule">(
    (initialValues?.departureMode ?? defaultDepartureMode) === "scheduled" ? "schedule" : "now"
  );
  const [scheduledTime, setScheduledTime] = useState(
    initialValues?.scheduledLocal ?? ""
  );

  const nextStopIdRef = useRef(0);
  const [stops, setStops] = useState<StopField[]>(
    initialValues?.stops.map((place, index) => ({
      id: `restored-${index}`,
      label: place.label,
      place,
      dwellMinutes:
        typeof place.dwellMinutes === "number"
          ? place.dwellMinutes
          : DEFAULT_STOP_DWELL_MINUTES,
    })) ?? []
  );
  const [locating, setLocating] = useState(false);
  const [locationPrompt, setLocationPrompt] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  // Which field the photo-identification modal is currently filling. One
  // shared modal instead of one per field, so only one can ever be open.
  const [imageTarget, setImageTarget] = useState<"origin" | "destination" | null>(
    null
  );

  // The moment the schedule limits are worked out from. Read again whenever
  // the schedule is opened or its field is focused: fixed at the form's first
  // render, a form left open for ten minutes offered a time already past.
  const [clock, setClock] = useState(() => Date.now());
  // Marks each stop with no place chosen, once a search has been attempted.
  const [showStopErrors, setShowStopErrors] = useState(false);
  const { label: countryLabel, timeZones } = COUNTRY_CONFIG[country];
  const scheduleBounds = useMemo(() => getScheduleBounds(clock, timeZones), [clock, timeZones]);
  const scheduleZoneHint =
    timeZones.length === 1
      ? `${countryLabel} time`
      : "Local time at the pickup point";

  async function useCurrentLocation() {
    setLocationPrompt(null);
    setFormError(null);

    if (!navigator.geolocation) {
      setLocationPrompt("Location is not available. Enter your origin manually.");
      return;
    }

    setLocating(true);
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        const { latitude, longitude } = pos.coords;

        // Catch this here rather than at submit: it saves a reverse-geocode
        // call and tells the user why their location was not accepted.
        if (!isInsideServiceArea({ lat: latitude, lng: longitude }, country)) {
          const areaName = getServiceAreaName(country);
          setLocationPrompt(
            `You appear to be outside ${areaName}. Routes are only planned inside ${areaName} — enter your origin manually.`
          );
          setLocating(false);
          return;
        }

        // The coordinates are enough to plan with, so the field is filled now
        // and the address replaces its name when that arrives.
        const found = { lat: latitude, lng: longitude, label: CURRENT_LOCATION_LABEL };
        setOrigin(found);
        setOriginLabel(found.label);

        try {
          const label = await reverseGeocode(latitude, longitude);
          // Only where this place still is: the user may have typed another
          // one, or swapped the two ends, while the address was looked up.
          const namePlace = (place: PlaceResult | null) => (place === found ? { ...found, label } : place);
          const nameField = (text: string) => (text === found.label ? label : text);
          setOrigin(namePlace);
          setOriginLabel(nameField);
          setDestination(namePlace);
          setDestinationLabel(nameField);
        } catch {
          setLocationPrompt(
            "We found your coordinates, but could not name the address."
          );
        }

        setLocating(false);
      },
      (error) => {
        // Each failure needs a different remedy, so each gets its own message.
        setLocationPrompt(
          error.code === error.TIMEOUT
            ? "Finding your location took too long. Try again, or enter your origin manually."
            : error.code === error.PERMISSION_DENIED
              ? "Location permission was denied. Enter your origin manually."
              : "Your location could not be determined. Enter your origin manually."
        );
        setLocating(false);
      },
      // Without a timeout a weak signal calls neither callback, and the button
      // sits on "Locating…" for good. A fix from the last minute is accepted,
      // which usually answers at once.
      { timeout: GEOLOCATION_TIMEOUT_MS, maximumAge: GEOLOCATION_MAX_AGE_MS }
    );
  }

  function swapEnds() {
    setFormError(null);
    setOrigin(destination);
    setOriginLabel(destinationLabel);
    setDestination(origin);
    setDestinationLabel(originLabel);
  }

  function handleImagePlace(place: PlaceResult) {
    if (imageTarget === "origin") {
      setOrigin(place);
      setOriginLabel(place.label);
    } else if (imageTarget === "destination") {
      setDestination(place);
      setDestinationLabel(place.label);
    }

    setFormError(null);
    setImageTarget(null);
  }

  function addStop() {
    setFormError(null);
    if (stops.length >= MAX_STOPS) return;
    nextStopIdRef.current += 1;
    const id = `stop-${nextStopIdRef.current}`;
    setStops((s) => [
      ...s,
      { id, label: "", place: null, dwellMinutes: DEFAULT_STOP_DWELL_MINUTES },
    ]);
  }

  function removeStop(index: number) {
    setStops((s) => s.filter((_, i) => i !== index));
  }

  function updateStopLabel(index: number, label: string) {
    setFormError(null);
    setStops((s) =>
      s.map((st, i) => (i === index ? { ...st, label, place: null } : st))
    );
  }

  function selectStopPlace(index: number, place: PlaceResult) {
    setStops((s) =>
      s.map((st, i) => (i === index ? { ...st, place, label: place.label } : st))
    );
  }

  function updateStopDwell(index: number, dwellMinutes: number) {
    setFormError(null);
    const bounded = Math.max(
      MIN_STOP_DWELL_MINUTES,
      Math.min(MAX_STOP_DWELL_MINUTES, dwellMinutes)
    );

    setStops((s) =>
      s.map((st, i) => (i === index ? { ...st, dwellMinutes: bounded } : st))
    );
  }

  function moveStop(index: number, direction: -1 | 1) {
    setStops((currentStops) => {
      const nextIndex = index + direction;
      if (nextIndex < 0 || nextIndex >= currentStops.length) {
        return currentStops;
      }

      const nextStops = [...currentStops];
      const stop = nextStops[index];
      if (!stop) return currentStops;

      nextStops.splice(index, 1);
      nextStops.splice(nextIndex, 0, stop);
      return nextStops;
    });
  }

  const validStops = stops.reduce<RouteStopValue[]>((selectedStops, stop) => {
    if (!stop.place) return selectedStops;

    selectedStops.push({
      ...stop.place,
      dwellMinutes: stop.dwellMinutes,
    });

    return selectedStops;
  }, []);

  // Reports edits, not the initial values: a form restored by Plan Again
  // mounts already filled in, and its search is the one being run. Comparing
  // against the last values seen, rather than skipping the first run, also
  // holds when React runs a mount effect twice in development.
  const inputChangeRef = useRef(onInputChange);
  const lastInputsRef = useRef<unknown[] | null>(null);

  useEffect(() => {
    inputChangeRef.current = onInputChange;
  });

  useEffect(() => {
    const inputs = [origin, destination, stops, passengers, avoidTolls, mode, scheduledTime];
    const previous = lastInputsRef.current;
    lastInputsRef.current = inputs;

    if (previous && inputs.some((input, index) => input !== previous[index])) {
      inputChangeRef.current?.();
    }
  }, [origin, destination, stops, passengers, avoidTolls, mode, scheduledTime]);

  // Edit and Done each hide the button that was pressed, which would drop
  // keyboard focus to the page. Focus moves to the button that replaces it.
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const doneButtonRef = useRef<HTMLButtonElement>(null);
  const moveFocusRef = useRef(false);

  useEffect(() => {
    if (!moveFocusRef.current) return;
    moveFocusRef.current = false;
    (collapsed ? editButtonRef : doneButtonRef).current?.focus();
  }, [collapsed]);

  const hasIncompleteStops = stops.some((stop) => stop.place === null);
  const canSubmit =
    origin !== null &&
    destination !== null &&
    !loading &&
    (mode === "now" || Boolean(scheduledTime));

  function handleSubmit() {
    setFormError(null);

    if (!origin || !destination) {
      setFormError("Choose both origin and destination from suggestions.");
      return;
    }

    if (hasIncompleteStops) {
      // Each empty stop is marked where it is; with six stops the user should
      // not have to hunt for the one that is missing a place.
      setShowStopErrors(true);
      setFormError("Choose a place for every stop or remove empty stops.");
      return;
    }

    setShowStopErrors(false);

    // The limits on the field are only hints, and may be minutes old. This is
    // the check against the clock as it is now.
    if (
      mode === "schedule" &&
      scheduledTime &&
      scheduledTime < getScheduleBounds(Date.now(), timeZones).min
    ) {
      setClock(Date.now());
      setFormError("That departure time has passed. Choose a later one.");
      return;
    }

    if (mode === "schedule" && !scheduledTime) {
      setFormError("Choose a scheduled departure time.");
      return;
    }

    onSubmit({
      origin,
      destination,
      stops: validStops,
      passengerCount: passengers,
      avoidTolls,
      departureMode: mode === "schedule" ? "scheduled" : "now",
      scheduledLocal: mode === "schedule" && scheduledTime ? scheduledTime : null,
    });
  }

  return (
    <div className="w-full">
      {collapsed && (
        <div className="flex items-center gap-3 rounded-xl border border-border bg-background/50 p-3">
          <p className="min-w-0 flex-1 text-sm text-foreground">
            <span className="block truncate font-medium">{originLabel.split(",")[0]} → {destinationLabel.split(",")[0]}</span>
            <span className="text-xs text-muted-foreground">{passengers} passenger{passengers === 1 ? "" : "s"} · {mode === "now" ? "Now" : "Scheduled"}{stops.length > 0 ? ` · ${stops.length} stop${stops.length === 1 ? "" : "s"}` : ""}{avoidTolls ? " · Avoiding tolls" : ""}</span>
          </p>
          <button ref={editButtonRef} type="button" onClick={() => { moveFocusRef.current = true; onEdit?.(); }} className="rounded-lg border border-border px-3 py-1.5 text-sm text-foreground hover:bg-muted">Edit</button>
        </div>
      )}
      <div hidden={collapsed} className="space-y-4">
      {onDoneEditing && (
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm font-medium text-foreground">Edit trip</p>
          <button ref={doneButtonRef} type="button" onClick={() => { moveFocusRef.current = true; onDoneEditing(); }} className="rounded-lg border border-border px-3 py-1.5 text-sm text-foreground hover:bg-muted">Done</button>
        </div>
      )}
      {/* Origin and destination sit on a shared rail, echoing a dot-to-square
          pickup/dropoff pair. */}
      <div className="relative space-y-2">
        <span
          aria-hidden
          className="absolute top-6 bottom-6 left-[21px] w-px bg-border"
        />
        <div className="relative flex items-stretch">
          <div className="min-w-0 flex-1">
            <PlaceAutocomplete
              label="Origin"
              placeholder="Enter location"
              className="bg-background/60 pr-20"
              value={originLabel}
              icon={
                <span className="block size-2.5 rounded-full border-2 border-foreground" />
              }
              savedPlaces={savedPlaces}
              onChange={(v) => {
                setFormError(null);
                setOriginLabel(v);
                setOrigin(null);
              }}
              onSelect={(place) => {
                setOrigin(place);
                setOriginLabel(place.label);
              }}
            />
          </div>
          <button
            type="button"
            onClick={() => setImageTarget("origin")}
            aria-label="Identify origin from a photo"
            disabled={!photoSearchAvailable}
            aria-describedby={!photoSearchAvailable ? "photo-search-unavailable" : undefined}
            title={photoSearchAvailable ? "Identify from a photo" : "Photo search is not set up"}
            className={cn(cameraButtonClassName, "absolute right-8 top-1/2 -translate-y-1/2 disabled:opacity-50 disabled:cursor-not-allowed")}
          >
            <Camera size={16} />
          </button>
          <Search size={16} aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
        </div>

        <div className="relative flex items-stretch">
          <div className="min-w-0 flex-1">
            <PlaceAutocomplete
              label="Destination"
              placeholder="Enter destination"
              className="bg-background/60 pr-20"
              value={destinationLabel}
              icon={<span className="block size-2.5 bg-foreground" />}
              savedPlaces={savedPlaces}
              onChange={(v) => {
                setFormError(null);
                setDestinationLabel(v);
                setDestination(null);
              }}
              onSelect={(place) => {
                setDestination(place);
                setDestinationLabel(place.label);
              }}
            />
          </div>
          <button
            type="button"
            onClick={() => setImageTarget("destination")}
            aria-label="Identify destination from a photo"
            disabled={!photoSearchAvailable}
            aria-describedby={!photoSearchAvailable ? "photo-search-unavailable" : undefined}
            title={photoSearchAvailable ? "Identify from a photo" : "Photo search is not set up"}
            className={cn(cameraButtonClassName, "absolute right-8 top-1/2 -translate-y-1/2 disabled:opacity-50 disabled:cursor-not-allowed")}
          >
            <Camera size={16} />
          </button>
          <Search size={16} aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
        </div>
      </div>

      {!photoSearchAvailable && (
        <p id="photo-search-unavailable" role="status" className="text-sm text-muted-foreground">
          Photo search is not set up. Search for a place by name instead.
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <button
          type="button"
          onClick={useCurrentLocation}
          disabled={locating}
          className="-my-3 flex items-center gap-1.5 py-3 text-sm font-medium text-primary transition-colors hover:text-primary/80 disabled:opacity-50"
        >
          <LocateFixed size={15} />
          {locating ? "Locating…" : "Use current location"}
        </button>
        {/* The return journey: the same two places the other way round. */}
        <button
          type="button"
          onClick={swapEnds}
          disabled={!origin && !destination && !originLabel && !destinationLabel}
          className="-my-3 flex items-center gap-1.5 py-3 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground disabled:cursor-not-allowed disabled:opacity-45"
        >
          <ArrowUpDown size={15} />
          <span aria-hidden="true">Swap</span><span className="sr-only">Swap origin and destination</span>
        </button>
      </div>
      {locationPrompt && (
        <p className="rounded-xl bg-accent px-3 py-2 text-sm text-accent-foreground">
          {locationPrompt}
        </p>
      )}

      <div className="flex min-h-12 items-center justify-between gap-3 rounded-xl border border-input bg-background/60 px-3 py-1.5">
        <span className="text-sm font-medium text-foreground">Passengers</span>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => setPassengers((p) => Math.max(MIN_PASSENGERS, p - 1))} disabled={passengers <= MIN_PASSENGERS} aria-label="Remove a passenger" className="flex size-8 items-center justify-center rounded-lg border border-border text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"><Minus size={14} /></button>
          <span className="w-4 text-center text-sm font-medium text-foreground" aria-live="polite">{passengers}</span>
          <button type="button" onClick={() => setPassengers((p) => Math.min(MAX_PASSENGERS, p + 1))} disabled={passengers >= MAX_PASSENGERS} aria-label="Add a passenger" className="flex size-8 items-center justify-center rounded-lg border border-border text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"><Plus size={14} /></button>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <SelectField aria-label="Departure time" value={mode} onChange={(event) => {
          const nextMode = event.target.value as "now" | "schedule";
          if (nextMode === "schedule") {
            const now = Date.now();
            setClock(now);
            if (!scheduledTime) setScheduledTime(getScheduleBounds(now, timeZones).initial);
          }
          setMode(nextMode);
        }}>
          <option value="now">Leave now</option>
          <option value="schedule">Schedule</option>
        </SelectField>
        <Chip buttonProps={{ onClick: addStop, disabled: stops.length >= MAX_STOPS }} className="flex h-11 min-w-0 items-center justify-between gap-2 rounded-xl border-input bg-background/60 px-3 text-sm font-medium text-foreground">
          Stops ({stops.length}/{MAX_STOPS}) <Plus size={14} aria-hidden="true" className="shrink-0 text-muted-foreground" />
        </Chip>
      </div>

      {canAvoidTolls && <AvoidTollsField checked={avoidTolls} onChange={setAvoidTolls} />}

      {mode === "schedule" && (
        <div className="space-y-1.5">
          <input
            type="datetime-local"
            aria-describedby="schedule-zone-hint"
            value={scheduledTime}
            onChange={(e) => setScheduledTime(e.target.value)}
            onFocus={() => setClock(Date.now())}
            min={scheduleBounds.min}
            max={scheduleBounds.max}
            className={fieldClassName(false, "scheme-dark")}
          />
          <p id="schedule-zone-hint" className="px-1 text-xs text-muted-foreground">
            {scheduleZoneHint}
          </p>
        </div>
      )}

      <div>
        {/* Each row wraps on narrow screens: the search field, the wait stepper
            and the reorder controls together exceed a phone's width, so the
            controls drop to a second line rather than squeezing the field to
            nothing. min-w-0 on the field wrapper is what lets it shrink at all
            — an input has an intrinsic width that would otherwise hold the row
            open. */}
        <div className="space-y-2">
          {stops.map((stop, i) => (
            <div
              key={stop.id}
              className={cn(
                "flex flex-wrap items-center gap-2 rounded-xl border bg-secondary/40 px-3 py-2",
                showStopErrors && stop.place === null ? "border-destructive" : "border-input"
              )}
            >
              <span className="flex size-6 flex-shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-medium text-secondary-foreground">
                {i + 1}
              </span>
              <div className="min-w-0 flex-1 basis-40">
                <PlaceAutocomplete
                  label={`Stop ${i + 1}`}
                  appearance="inline"
                  placeholder={`Stop ${i + 1} - search place`}
                  value={stop.label}
                  onChange={(v) => updateStopLabel(i, v)}
                  onSelect={(place) => selectStopPlace(i, place)}
                />
              </div>
              <div className="ml-auto flex flex-shrink-0 items-center gap-1">
                <label className="mr-1 flex h-8 flex-shrink-0 items-center gap-1 rounded-lg border border-border bg-background/50 px-2 text-xs text-muted-foreground focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/50 pointer-coarse:h-11">
                  <span>Wait</span>
                  <input
                    type="number"
                    min={MIN_STOP_DWELL_MINUTES}
                    max={MAX_STOP_DWELL_MINUTES}
                    value={stop.dwellMinutes}
                    onChange={(event) =>
                      updateStopDwell(i, Number(event.target.value))
                    }
                    // The label above draws the focus ring for the whole stepper.
                    className="w-10 bg-transparent text-center text-foreground focus-visible:outline-none"
                    aria-label={`Wait time at stop ${i + 1}`}
                  />
                  <span>min</span>
                </label>
                {/* 32px targets, 44px on touch screens, side by side so a tap
                    on "up" cannot land on "down". */}
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => moveStop(i, -1)}
                  disabled={i === 0}
                  aria-label={`Move stop ${i + 1} up`}
                  className={stopControlClassName}
                >
                  <ArrowUp aria-hidden="true" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => moveStop(i, 1)}
                  disabled={i === stops.length - 1}
                  aria-label={`Move stop ${i + 1} down`}
                  className={stopControlClassName}
                >
                  <ArrowDown aria-hidden="true" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => removeStop(i)}
                  aria-label={`Remove stop ${i + 1}`}
                  className={stopControlClassName}
                >
                  <X aria-hidden="true" />
                </Button>
              </div>
              {/* Beside the stop it is about, on a line of its own. */}
              {showStopErrors && stop.place === null && (
                <p role="alert" className="w-full text-xs text-destructive-text">
                  Choose a place for stop {i + 1} from the suggestions, or remove it.
                </p>
              )}
            </div>
          ))}
        </div>
      </div>

      {formError && <StatusMessage>{formError}</StatusMessage>}

      <button
        type="button"
        onClick={handleSubmit}
        disabled={!canSubmit}
        className={buttonVariants({ size: "form" })}
      >
        {loading ? loadingLabel : submitLabel}
      </button>

      </div>

      <ImageLocationModal
        open={imageTarget !== null}
        onClose={() => setImageTarget(null)}
        onConfirm={handleImagePlace}
      />
    </div>
  );
}
