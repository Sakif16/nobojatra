"use client";

import { ArrowRight, Bell, CalendarPlus, MapPin, Pencil, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import WeeklyCalendarForm from "@/components/calendar/WeeklyCalendarForm";
import ReminderForm, { ReminderSummary } from "@/components/reminders/ReminderForm";
import { useReminders } from "@/components/reminders/RemindersProvider";
import { useCountryConfig } from "@/components/country/CountryProvider";
import type { SavedPlaceOption } from "@/components/map/PlaceAutocomplete";
import { buttonVariants } from "@/components/ui/button";
import SavedTripForm from "./SavedTripForm";
import type { SavedTripDetail } from "./types";
import PageHeader from "@/components/ui/page-header";
import ListRow from "@/components/ui/list-row";
import Panel from "@/components/ui/panel";
import { requestJson, toRequestFailure } from "@/lib/request-error";
import { useLoad } from "@/lib/use-load";
import {
  filterAndSortSavedTrips,
  SAVED_TRIP_SORT_OPTIONS,
  type SavedTripSort,
} from "@/lib/saved-trip-list";
import StatusMessage from "@/components/ui/status-message";
import EmptyState from "@/components/ui/empty-state";
import LoadError from "@/components/ui/load-error";
import { SkeletonRows } from "@/components/ui/skeleton";
import { fieldClassName } from "@/components/ui/field-styles";
import SelectField from "@/components/ui/select-field";

export type SavedTripsResponse = { trips?: SavedTripDetail[]; maxTrips?: number };

const LOAD_FALLBACK = "Something went wrong while loading your saved trips. Please try again.";
const DELETE_FALLBACK = "Could not delete this trip. Please try again.";
const NO_TRIPS: SavedTripDetail[] = [];

/**
 * The saved-trips screen: keep the trips you repeat, and open any of them in
 * the planner with its places already filled in.
 *
 * A saved trip is only a bookmark. Its route and fares are worked out by the
 * planner when it is planned, so they are current then.
 */
export default function SavedTripsManager({
  savedPlaces,
  initialTrips,
}: {
  savedPlaces: SavedPlaceOption[];
  /** The list, if the page loaded it. */
  initialTrips?: SavedTripsResponse;
}) {
  const router = useRouter();
  // The list the API returns is scoped to this country, so both the subtitle
  // and the empty state have to name it — otherwise switching country looks
  // like the saved trips were lost.
  const { serviceAreaName } = useCountryConfig();
  const { getReminder, reload: reloadReminders } = useReminders();
  const { data, failure, loading, retry, regionRef } = useLoad(
    "saved-trips",
    (signal) => requestJson<SavedTripsResponse>("/api/saved-trips", { signal, fallback: LOAD_FALLBACK }),
    LOAD_FALLBACK,
    { initial: initialTrips },
  );
  // The list as changed here since it was loaded. It belongs to that load, so
  // loading again starts from what the server has.
  const [changed, setChanged] = useState<{ from: SavedTripsResponse; trips: SavedTripDetail[] } | null>(null);
  const trips = (changed && changed.from === data ? changed.trips : data?.trips) ?? NO_TRIPS;
  // How many trips one country's list may hold; told to us by the API.
  const maxTrips = typeof data?.maxTrips === "number" ? data.maxTrips : null;
  // A failed delete. Kept apart from a failed load, so it can't hide the list.
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SavedTripSort>("newest");
  const [showForm, setShowForm] = useState(false);
  const [editingTrip, setEditingTrip] = useState<SavedTripDetail | null>(null);
  // The trip whose delete button was pressed and is waiting to be confirmed.
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null);
  // The trip whose calendar form is open.
  const [calendarTripId, setCalendarTripId] = useState<string | null>(null);
  // The trip whose reminder form is open.
  const [reminderTripId, setReminderTripId] = useState<string | null>(null);

  function changeTrips(change: (current: SavedTripDetail[]) => SavedTripDetail[]) {
    if (!data) return;
    setChanged((previous) => ({
      from: data,
      trips: change(previous?.from === data ? previous.trips : (data.trips ?? NO_TRIPS)),
    }));
  }

  async function deleteTrip(tripId: string) {
    setConfirmingDeleteId(null);
    setDeleteError(null);

    try {
      await requestJson(`/api/saved-trips/${tripId}`, { method: "DELETE", fallback: DELETE_FALLBACK });

      changeTrips((current) => current.filter((trip) => trip.id !== tripId));
      router.refresh();
      if (editingTrip?.id === tripId) {
        setEditingTrip(null);
        setShowForm(false);
      }
    } catch (error) {
      setDeleteError(toRequestFailure(error, DELETE_FALLBACK).message);
    }
  }

  // Opens the form and brings it into view once it has rendered.
  const formRef = useRef<HTMLDivElement>(null);
  const scrollToFormRef = useRef(false);

  useEffect(() => {
    if (!showForm || !scrollToFormRef.current) return;
    scrollToFormRef.current = false;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    formRef.current?.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
  }, [showForm, editingTrip]);

  function openForm() {
    scrollToFormRef.current = true;
    setShowForm(true);
  }

  const listFull = maxTrips !== null && trips.length >= maxTrips;
  const shownTrips = filterAndSortSavedTrips(trips, query, sort);

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="Saved trips" back={{ href: "/", label: "Back to planner" }} subtitle={`Your trips in ${serviceAreaName}. Open one in the planner with its places already filled in.`} actions={!showForm && (
          <button
            type="button"
            onClick={() => { setEditingTrip(null); openForm(); }}
            disabled={listFull}
            className={buttonVariants({ size: "md", className: "min-h-11" })}
          >
            <Plus className="size-4" aria-hidden />
            New saved trip
          </button>
        )} />

      {/* The limit is shown before it is hit, not discovered when a save fails. */}
      {maxTrips !== null && (
        <p className="text-xs text-muted-foreground">
          {trips.length} of {maxTrips} saved in {serviceAreaName}.
          {listFull ? " Delete one to add another." : ""}
        </p>
      )}

      {trips.length > 1 && (
        <div className="flex flex-wrap items-center gap-3">
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search by name or place"
            aria-label="Search saved trips"
            className={fieldClassName(false, "h-11 min-w-0 flex-1 basis-56 py-0")}
          />
          <label className="flex min-w-0 max-w-full items-center gap-2 text-xs text-muted-foreground">
            Sort
            <SelectField
              value={sort}
              onChange={(event) => setSort(event.target.value as SavedTripSort)}
            >
              {SAVED_TRIP_SORT_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </SelectField>
          </label>
        </div>
      )}

      {/* Scrolled to when it opens: editing a trip far down the list opened
          the form up here, out of sight. */}
      {showForm && <div ref={formRef} className="scroll-mt-(--app-header-height)">
        <SavedTripForm
          key={editingTrip?.id ?? "new"}
          initialTrip={editingTrip}
          savedPlaces={savedPlaces}
          onCancel={() => setShowForm(false)}
          onCreated={(trip) => {
            // With no list loaded there is nothing to add it to, so load it.
            if (data) changeTrips((current) => editingTrip ? current.map((item) => item.id === trip.id ? trip : item) : [trip, ...current]);
            else retry();
            router.refresh();
            // A new start can be in another time zone, which moves its reminder.
            if (editingTrip) reloadReminders();
            setEditingTrip(null);
            setShowForm(false);
          }}
        />
      </div>}

      {deleteError && <StatusMessage size="sm">{deleteError}</StatusMessage>}

      <div ref={regionRef} tabIndex={-1} className="flex flex-col gap-5 outline-none">
      {loading && <SkeletonRows label="Loading saved trips…" />}

      {failure && <LoadError failure={failure} title="Could not load your saved trips" onRetry={retry} />}

      {data && trips.length === 0 && !showForm && (
        <EmptyState
          icon={<MapPin className="size-5" />}
          title={`No saved trips in ${serviceAreaName} yet`}
          description="Save a trip you make often and plan it again in one tap. Trips saved in another country stay there — switch back to see them."
          action={<button type="button" onClick={() => { setEditingTrip(null); openForm(); }} className={buttonVariants({ variant: "outline", size: "md", className: "mt-2" })}>Save your first trip</button>}
        />
      )}

      {trips.length > 0 && shownTrips.length === 0 && (
        <EmptyState
          title={`No saved trip matches “${query.trim()}”.`}
          action={<button type="button" onClick={() => { regionRef.current?.focus({ preventScroll: true }); setQuery(""); }} className={buttonVariants({ variant: "outline", size: "md", className: "mt-2" })}>Clear search</button>}
        />
      )}

      {/* One panel of rows, like every other list, rather than a card per
          trip. */}
      {shownTrips.length > 0 && <Panel padding="sm"><ul className="space-y-1">
      {shownTrips.map((trip) => (
        <li key={trip.id}>
          <ListRow staticRow className="flex-wrap" leading={<MapPin className="size-4 text-primary" aria-hidden />} title={trip.name}
            meta={<><span className="block line-clamp-2">{trip.origin.label} → {trip.destination.label}</span><span className="block">{trip.passengerCount} passenger{trip.passengerCount === 1 ? "" : "s"}{trip.stops.length > 0 && ` · ${trip.stops.length} stop${trip.stops.length === 1 ? "" : "s"}`}{trip.avoidTolls && " · Avoids tolls"}</span>{getReminder("saved", trip.id) && <span className="block"><ReminderSummary kind="saved" targetId={trip.id} timeZone={trip.timeZone} /></span>}</>}
            trailing={<span className="flex flex-wrap items-center gap-1.5">
              <Link href={`/?savedTrip=${trip.id}`} className={buttonVariants({ variant: "outline_primary", size: "md" })}>Plan this trip <ArrowRight className="size-4" aria-hidden /></Link>
              <span className="flex items-center gap-1.5">
              <button type="button" aria-label={`Remind me: ${trip.name}`} aria-expanded={reminderTripId === trip.id} aria-controls={reminderTripId === trip.id ? `reminder-${trip.id}` : undefined} onClick={() => setReminderTripId((current) => current === trip.id ? null : trip.id)} className="rounded-md border border-border p-2 text-muted-foreground hover:bg-muted hover:text-foreground"><Bell className="size-4" aria-hidden /></button>
              <button type="button" aria-label={`Add ${trip.name} to calendar`} aria-expanded={calendarTripId === trip.id} aria-controls={calendarTripId === trip.id ? `calendar-${trip.id}` : undefined} onClick={() => setCalendarTripId((current) => current === trip.id ? null : trip.id)} className="rounded-md border border-border p-2 text-muted-foreground hover:bg-muted hover:text-foreground"><CalendarPlus className="size-4" aria-hidden /></button>
              <button type="button" aria-label={`Edit ${trip.name}`} onClick={() => { setEditingTrip(trip); openForm(); setConfirmingDeleteId(null); }} className="rounded-md border border-border p-2 text-muted-foreground hover:bg-muted hover:text-foreground"><Pencil className="size-4" aria-hidden /></button>
              <button type="button" aria-label={`Delete ${trip.name}`} aria-expanded={confirmingDeleteId === trip.id} onClick={() => setConfirmingDeleteId((current) => current === trip.id ? null : trip.id)} className="rounded-md border border-border p-2 text-muted-foreground hover:bg-muted hover:text-destructive-text"><Trash2 className="size-4" aria-hidden /></button>
              </span>
            </span>} />

          {reminderTripId === trip.id && (
            <div className="mx-3 mb-3">
              <ReminderForm id={`reminder-${trip.id}`} kind="saved" targetId={trip.id} tripName={trip.name} timeZone={trip.timeZone} departureAt={null} />
            </div>
          )}

          {calendarTripId === trip.id && (
            <WeeklyCalendarForm id={`calendar-${trip.id}`} savedTripId={trip.id} tripName={trip.name} timeZone={trip.timeZone} />
          )}

          {/* Deleting cannot be undone, so the bin only asks. The trip goes
              when this is confirmed. */}
          {confirmingDeleteId === trip.id && (
            <div className="mx-3 mb-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3">
              <p className="text-xs text-foreground">
                Delete <span className="font-semibold">{trip.name}</span>? This cannot be undone.
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmingDeleteId(null)}
                  className={buttonVariants({ variant: "outline", size: "sm" })}
                >
                  Keep it
                </button>
                <button
                  type="button"
                  onClick={() => void deleteTrip(trip.id)}
                  className={buttonVariants({ variant: "destructive", size: "sm" })}
                >
                  Delete trip
                </button>
              </div>
            </div>
          )}
        </li>
      ))}
      </ul></Panel>}
      </div>
    </div>
  );
}
