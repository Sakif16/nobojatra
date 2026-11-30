import { Schema, model, models } from "mongoose";
import { LEAD_MINUTES } from "@/lib/reminder-schedule";

/** How long a finished one-off reminder is kept. */
const COMPLETED_RETENTION_SECONDS = 30 * 24 * 60 * 60;

/**
 * A reminder someone turned on for a scheduled or saved trip.
 *
 * `nextRunAt` is all a check looks at. It is set only while the reminder is
 * on. It holds no places: those are read from the trip when it is sent.
 *
 * Two fields keep checks that run at the same time apart (see
 * lib/reminders.ts). `leaseToken` says which check is sending it. `revision`
 * goes up with every edit, so a check that started earlier can't undo one.
 */
const TripReminderSchema = new Schema(
  {
    userId: { type: String, required: true },
    kind: { type: String, enum: ["scheduled", "saved"], required: true },
    /** A TripHistory or SavedTrip, depending on `kind`. */
    targetId: { type: Schema.Types.ObjectId, required: true },
    leadMinutes: { type: Number, enum: [...LEAD_MINUTES], required: true },
    /** When a saved trip leaves. Null for a scheduled trip, which has its own time. */
    weekly: {
      type: new Schema(
        {
          /** 0 is Sunday. */
          days: { type: [Number], required: true },
          /** "08:30", on a clock where the trip starts. */
          time: { type: String, required: true },
          timeZone: { type: String, required: true },
        },
        { _id: false },
      ),
      default: null,
    },
    /** Whether to check the weather once, after it is sent. Absent on older ones, which don't. */
    weatherNote: { type: Boolean, default: false },
    enabled: { type: Boolean, default: true },
    nextDepartureAt: { type: Date, default: null },
    nextRunAt: { type: Date, default: null },
    revision: { type: Number, default: 1 },
    leaseToken: { type: String, default: null },
    leaseUntil: { type: Date, default: null },
    /** When a one-off finished. Weekly reminders never set it. */
    completedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

// One reminder for each trip.
TripReminderSchema.index({ userId: 1, kind: 1, targetId: 1 }, { unique: true });
// A user's due reminders, looked up by every notification check.
TripReminderSchema.index({ userId: 1, enabled: 1, nextRunAt: 1 });
// Everyone's due reminders, for the scheduler that is on hold (4c).
TripReminderSchema.index({ enabled: 1, nextRunAt: 1 });
// A date that is null never expires.
TripReminderSchema.index({ completedAt: 1 }, { expireAfterSeconds: COMPLETED_RETENTION_SECONDS });

export default models.TripReminder || model("TripReminder", TripReminderSchema);
