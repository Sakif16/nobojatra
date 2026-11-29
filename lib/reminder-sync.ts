import "server-only";

import { reportFailure } from "@/lib/error-reporting";
import dbConnect from "@/lib/mongodb";
import { getNextWeeklyReminder, type WeeklyDeparture } from "@/lib/reminder-schedule";
import TripReminder from "@/models/TripReminder";

/**
 * Keeps reminders in step with the saved trips they are for.
 *
 * The trip has already changed when these run, so a failure is reported and
 * not thrown: the change did happen. Nothing is sent wrongly because of it.
 * Every check reads the trip again, and lib/reminders.ts removes reminders
 * whose trip is gone.
 */

const MAX_ATTEMPTS = 3;

/** Safe to repeat, so deleting a trip again finishes a job that failed. */
export async function deleteSavedTripReminder(userId: string, savedTripId: string) {
  try {
    await dbConnect();
    await TripReminder.deleteOne({ userId, kind: "saved", targetId: savedTripId });
  } catch (error) {
    reportFailure("reminder-cleanup", "mongodb", error);
  }
}

/** A trip that now starts in another time zone leaves at that zone's time. */
export async function updateSavedTripReminderZone(
  userId: string,
  savedTripId: string,
  timeZone: string,
  now: Date = new Date(),
) {
  try {
    await dbConnect();

    // Someone may edit the reminder at the same moment. Their edit is kept,
    // and this one is made on top of it.
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const reminder = (await TripReminder.findOne({ userId, kind: "saved", targetId: savedTripId }).lean()) as {
        _id: unknown;
        weekly?: WeeklyDeparture | null;
        leadMinutes: number;
        enabled: boolean;
        revision: number;
      } | null;

      if (!reminder?.weekly || reminder.weekly.timeZone === timeZone) return;

      const { days, time } = reminder.weekly;
      const weekly = { days, time, timeZone };
      const departureAt = reminder.enabled ? getNextWeeklyReminder(weekly, reminder.leadMinutes, now) : null;
      const result = await TripReminder.updateOne(
        { _id: reminder._id, userId, revision: reminder.revision, enabled: reminder.enabled },
        {
          $set: {
            weekly,
            nextDepartureAt: departureAt,
            nextRunAt: departureAt ? new Date(departureAt.getTime() - reminder.leadMinutes * 60_000) : null,
            leaseToken: null,
            leaseUntil: null,
          },
          $inc: { revision: 1 },
        },
      );

      if (result.matchedCount > 0) return;
    }

    throw new Error("The reminder kept changing.");
  } catch (error) {
    reportFailure("reminder-zone", "mongodb", error);
  }
}
