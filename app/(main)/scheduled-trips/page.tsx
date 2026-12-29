import type { Metadata } from "next";
import { redirect } from "next/navigation";
import ScheduledTripsList from "@/components/ScheduledTripsList";
import type { RemindersResponse } from "@/components/reminders/RemindersProvider";
import { loadForPage } from "@/lib/page-data";
import { listReminders } from "@/lib/reminders";
import { getRequestSession } from "@/lib/request-context";
import { getScheduledTrips } from "@/lib/trip-history";

export const metadata: Metadata = { title: "Scheduled trips" };

export default async function ScheduledTripsPage() {
  const session = await getRequestSession();

  if (!session) {
    redirect("/signin");
  }

  const [trips, initialReminders] = await Promise.all([
    getScheduledTrips(session.user.id),
    loadForPage<RemindersResponse>("reminders", async () => ({ reminders: await listReminders(session.user.id) })),
  ]);

  return <ScheduledTripsList trips={trips} initialReminders={initialReminders} />;
}
