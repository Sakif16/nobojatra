import type { Metadata } from "next";
import { redirect } from "next/navigation";
import RemindersProvider from "@/components/reminders/RemindersProvider";
import PageContainer from "@/components/ui/page-container";
import type { RemindersResponse } from "@/components/reminders/RemindersProvider";
import SavedTripsManager, { type SavedTripsResponse } from "@/components/saved-trips/SavedTripsManager";
import { resolveCountry } from "@/lib/country-config";
import { loadForPage } from "@/lib/page-data";
import { listReminders } from "@/lib/reminders";
import { getRequestProfile, getRequestSession } from "@/lib/request-context";
import { listSavedTrips, MAX_SAVED_TRIPS } from "@/lib/saved-trips";
import { filterPlacesInServiceArea } from "@/lib/trip-input";

export const metadata: Metadata = { title: "Saved trips" };

type SavedPlaceDoc = {
  label: string;
  place: { label: string; lat: number; lng: number };
};

/**
 * Saved trips: the trips a user repeats, each one a tap away from the planner.
 *
 * The trips, their reminders and the saved places are read here, so the list
 * arrives with the page.
 */
export default async function SavedTripsPage() {
  const session = await getRequestSession();

  if (!session) {
    redirect("/signin");
  }

  const profile = await getRequestProfile(session.user.id);

  const country = resolveCountry((profile as { country?: unknown } | null)?.country);

  // Scoped to the active country: a Dhaka shortcut offered to someone planning
  // in London only leads to a validation error.
  const savedPlaces: SavedPlaceDoc[] = filterPlacesInServiceArea(
    Array.isArray(profile?.savedPlaces)
      ? profile.savedPlaces.map((sp: SavedPlaceDoc) => ({
          label: sp.label,
          place: { label: sp.place.label, lat: sp.place.lat, lng: sp.place.lng },
        }))
      : [],
    country,
  );

  const [initialTrips, initialReminders] = await Promise.all([
    loadForPage<SavedTripsResponse>("saved-trips", async () => ({
      trips: await listSavedTrips(session.user.id, country),
      maxTrips: MAX_SAVED_TRIPS,
    })),
    loadForPage<RemindersResponse>("reminders", async () => ({ reminders: await listReminders(session.user.id) })),
  ]);

  return (
    <PageContainer>
      <RemindersProvider initial={initialReminders}>
        <SavedTripsManager savedPlaces={savedPlaces} initialTrips={initialTrips} />
      </RemindersProvider>
    </PageContainer>
  );
}
