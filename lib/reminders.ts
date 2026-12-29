import "server-only";

import { randomUUID } from "node:crypto";
import { Types } from "mongoose";

import { createReminderAlert, withdrawReminderAlert } from "@/lib/alerts";
import { getCountryConfig, getTripTimeZone } from "@/lib/country-config";
import { reportFailure } from "@/lib/error-reporting";
import dbConnect from "@/lib/mongodb";
import {
  formatMinutes,
  formatTimeLeft,
  getNextWeeklyDeparture,
  getNextWeeklyReminder,
  getRunAt,
  getUsableLeads,
  MAX_ACTIVE_REMINDERS,
  type LeadMinutes,
  type ReminderKind,
  type ReminderView,
  type WeeklyChoice,
  type WeeklyDeparture,
} from "@/lib/reminder-schedule";
import { formatTripDateTime } from "@/lib/trip-time";
import SavedTrip from "@/models/SavedTrip";
import TripHistory from "@/models/TripHistory";
import TripReminder from "@/models/TripReminder";

/**
 * Reminders, shown as notifications while the app is open.
 *
 * Nothing runs on its own. The bell's check, once a minute, also sends that
 * user's due reminders. It reads and writes this app's database and never
 * calls a provider.
 *
 * Checks overlap, with two tabs open for one, and can stop at any point. So:
 *  - one check claims a reminder at a time, with a lease that runs out if it
 *    stops;
 *  - the notification has a key for that reminder, departure and lead time,
 *    and a unique index, so sending it again does nothing;
 *  - every later write needs the same lease and revision, so a slow check
 *    can't undo an edit or a newer claim.
 */

const LEASE_MS = 30_000;
const MAX_PER_CHECK = 5;
const MAX_LISTED = 200;

/** An error with a message that is safe to show. */
export class ReminderError extends Error {
  constructor(
    readonly statusCode: number,
    readonly userMessage: string,
    /** The lead times that would still work, when the chosen one is too late. */
    readonly leadOptions?: LeadMinutes[],
  ) {
    super(userMessage);
    this.name = "ReminderError";
  }
}

type StoredReminder = {
  _id: unknown;
  kind: ReminderKind;
  targetId: unknown;
  leadMinutes: LeadMinutes;
  weekly?: WeeklyDeparture | null;
  weatherNote?: unknown;
  enabled: boolean;
  nextDepartureAt?: Date | null;
  nextRunAt?: Date | null;
  completedAt?: Date | null;
  revision: number;
};

function serializeReminder(record: StoredReminder): ReminderView {
  const toIso = (value: Date | null | undefined) => (value ? new Date(value).toISOString() : null);

  return {
    id: String(record._id),
    kind: record.kind,
    targetId: String(record.targetId),
    leadMinutes: record.leadMinutes,
    weekly: record.weekly
      ? { days: [...record.weekly.days], time: record.weekly.time, timeZone: record.weekly.timeZone }
      : null,
    weatherNote: record.weatherNote === true,
    enabled: record.enabled,
    nextDepartureAt: toIso(record.nextDepartureAt),
    nextRunAt: toIso(record.nextRunAt),
    completedAt: toIso(record.completedAt),
    revision: record.revision,
  };
}

// ── The trip a reminder is for ──

type Target = {
  /** A saved trip's name. */
  name: string | null;
  originLabel: string;
  destinationLabel: string;
  countryLabel: string;
  timeZone: string;
  /** Null for a saved trip. */
  departureAt: Date | null;
};

type StoredTrip = {
  name?: string;
  origin?: { label?: unknown };
  destination?: { label?: unknown };
  country?: unknown;
  timeZone?: unknown;
  scheduledAt?: Date | null;
};

/** Always by owner as well as ID, so no one can be reminded of another's trip. */
async function findTarget(userId: string, kind: ReminderKind, targetId: string): Promise<Target | null> {
  if (!Types.ObjectId.isValid(targetId)) return null;

  const record = (kind === "saved"
    ? await SavedTrip.findOne({ _id: targetId, userId }).select("name origin destination country timeZone").lean()
    : await TripHistory.findOne({ _id: targetId, userId, departureMode: "scheduled" })
        .select("origin destination country timeZone scheduledAt")
        .lean()) as StoredTrip | null;

  if (!record) return null;

  const departureAt = kind === "scheduled" && record.scheduledAt ? new Date(record.scheduledAt) : null;
  if (kind === "scheduled" && (!departureAt || Number.isNaN(departureAt.getTime()))) return null;

  const label = (place: StoredTrip["origin"], fallback: string) =>
    typeof place?.label === "string" && place.label ? place.label : fallback;

  return {
    name: kind === "saved" && record.name ? record.name : null,
    originLabel: label(record.origin, "the start"),
    destinationLabel: label(record.destination, "the destination"),
    countryLabel: getCountryConfig(record.country).label,
    timeZone: getTripTimeZone(record.timeZone, record.country),
    departureAt,
  };
}

// ── Turning reminders on, and changing them ──

type Timing = { weekly: WeeklyDeparture | null; nextDepartureAt: Date; nextRunAt: Date };

/** Works out the next run from the trip itself, or says why there isn't one. */
function getTiming(
  target: Target,
  choice: WeeklyChoice | null,
  leadMinutes: LeadMinutes,
  now: Date,
): Timing {
  if (!target.departureAt) {
    if (!choice) throw new ReminderError(400, "Choose at least one day.");

    const weekly = { days: choice.days, time: choice.time, timeZone: target.timeZone };
    const departureAt = getNextWeeklyReminder(weekly, leadMinutes, now);
    if (!departureAt) throw new ReminderError(400, "Choose another time.");

    return { weekly, nextDepartureAt: departureAt, nextRunAt: getRunAt(departureAt, leadMinutes) };
  }

  const { departureAt } = target;
  if (departureAt <= now) throw new ReminderError(400, "This trip's departure time has passed.");

  const options = getUsableLeads(departureAt, now);

  if (options.length === 0) {
    throw new ReminderError(400, "This trip leaves too soon for a reminder.", []);
  }
  if (!options.includes(leadMinutes)) {
    throw new ReminderError(
      400,
      `It's too late for a reminder ${formatMinutes(leadMinutes)} before. You can still choose ${options.map(formatMinutes).join(" or ")}.`,
      options,
    );
  }

  return { weekly: null, nextDepartureAt: departureAt, nextRunAt: getRunAt(departureAt, leadMinutes) };
}

const limitReached = () =>
  new ReminderError(409, `You can have up to ${MAX_ACTIVE_REMINDERS} active reminders. Pause or delete one first.`);
const changedElsewhere = () =>
  new ReminderError(409, "This reminder was changed elsewhere. Reload and try again.");

/** One-offs that have left don't count: they are only waiting to be finished. */
function countActive(userId: string, now: Date) {
  return TripReminder.countDocuments({
    userId,
    enabled: true,
    $or: [{ kind: "saved" }, { nextDepartureAt: { $gt: now } }],
  });
}

export async function createReminder(
  userId: string,
  input: {
    kind: ReminderKind;
    targetId: string;
    leadMinutes: LeadMinutes;
    weekly: WeeklyChoice | null;
    weatherNote?: boolean;
  },
  now: Date = new Date(),
): Promise<ReminderView> {
  await dbConnect();
  // One reminder per trip depends on its index, so wait until that exists.
  await TripReminder.init();

  const { kind, targetId, leadMinutes, weatherNote = false } = input;
  const [target, active] = await Promise.all([findTarget(userId, kind, targetId), countActive(userId, now)]);
  if (!target) throw new ReminderError(404, "Trip was not found.");

  const timing = getTiming(target, input.weekly, leadMinutes, now);
  if (active >= MAX_ACTIVE_REMINDERS) throw limitReached();

  let record: StoredReminder;

  try {
    record = (await TripReminder.create({ userId, kind, targetId, leadMinutes, weatherNote, ...timing })) as StoredReminder;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === 11000) {
      throw new ReminderError(409, "This trip already has a reminder. Reload to change it.");
    }
    throw error;
  }

  // Two requests can both pass the check above. Counting again afterwards
  // means the limit holds, even if both are then refused.
  if ((await countActive(userId, now)) > MAX_ACTIVE_REMINDERS) {
    await TripReminder.deleteOne({ _id: record._id, userId });
    throw limitReached();
  }

  return serializeReminder(record);
}

export type ReminderPatch = {
  leadMinutes?: LeadMinutes;
  weekly?: WeeklyChoice;
  weatherNote?: boolean;
  enabled?: boolean;
  /** The revision the caller last saw. */
  expectedRevision?: number;
};

/** Null if it isn't this user's, or doesn't exist. */
export async function updateReminder(
  userId: string,
  reminderId: string,
  patch: ReminderPatch,
  now: Date = new Date(),
): Promise<ReminderView | null> {
  if (!Types.ObjectId.isValid(reminderId)) return null;

  await dbConnect();

  const current = (await TripReminder.findOne({ _id: reminderId, userId }).lean()) as StoredReminder | null;
  if (!current) return null;

  if (patch.expectedRevision !== undefined && patch.expectedRevision !== current.revision) {
    throw changedElsewhere();
  }

  const enabled = patch.enabled ?? current.enabled;
  const leadMinutes = patch.leadMinutes ?? current.leadMinutes;
  const choice = current.kind === "saved" ? (patch.weekly ?? current.weekly ?? null) : null;
  let changes: Record<string, unknown>;

  if (enabled) {
    const target = await findTarget(userId, current.kind, String(current.targetId));
    if (!target) throw new ReminderError(404, "Trip was not found.");

    changes = { ...getTiming(target, choice, leadMinutes, now), completedAt: null };
    if (!current.enabled && (await countActive(userId, now)) >= MAX_ACTIVE_REMINDERS) throw limitReached();
  } else {
    // Pausing always works, even if the trip has gone.
    changes = {
      nextDepartureAt: null,
      nextRunAt: null,
      ...(choice && current.weekly ? { weekly: { ...choice, timeZone: current.weekly.timeZone } } : {}),
    };
  }

  const updated = (await TripReminder.findOneAndUpdate(
    { _id: reminderId, userId, revision: current.revision },
    {
      $set: {
        ...changes,
        ...(patch.weatherNote === undefined ? {} : { weatherNote: patch.weatherNote }),
        enabled,
        leadMinutes,
        leaseToken: null,
        leaseUntil: null,
      },
      $inc: { revision: 1 },
    },
    { returnDocument: "after" },
  ).lean()) as StoredReminder | null;

  if (!updated) throw changedElsewhere();

  if (enabled && !current.enabled && (await countActive(userId, now)) > MAX_ACTIVE_REMINDERS) {
    await TripReminder.updateOne(
      { _id: reminderId, userId, revision: updated.revision },
      { $set: { enabled: false, nextDepartureAt: null, nextRunAt: null }, $inc: { revision: 1 } },
    );
    throw limitReached();
  }

  return serializeReminder(updated);
}

export async function deleteReminder(userId: string, reminderId: string) {
  if (!Types.ObjectId.isValid(reminderId)) return false;

  await dbConnect();

  return (await TripReminder.deleteOne({ _id: reminderId, userId })).deletedCount > 0;
}

/**
 * This user's reminders. It also tidies up: ones whose trip is gone are
 * removed, and paused ones whose trip has left are finished, so they expire.
 * Both are safe to repeat.
 */
export async function listReminders(
  userId: string,
  now: Date = new Date(),
  { cleanup = true }: { cleanup?: boolean } = {},
): Promise<ReminderView[]> {
  await dbConnect();

  const records = (await TripReminder.find({ userId })
    .sort({ updatedAt: -1 })
    .limit(MAX_LISTED)
    .lean()) as StoredReminder[];
  if (records.length === 0) return [];

  const idsOf = (kind: ReminderKind) =>
    records.filter((record) => record.kind === kind).map((record) => record.targetId);
  const [savedTrips, scheduledTrips] = (await Promise.all([
    SavedTrip.find({ _id: { $in: idsOf("saved") }, userId }).select("_id").lean(),
    TripHistory.find({ _id: { $in: idsOf("scheduled") }, userId }).select("_id scheduledAt").lean(),
  ])) as Array<Array<{ _id: unknown; scheduledAt?: Date | null }>>;

  const saved = new Set(savedTrips.map(({ _id }) => String(_id)));
  const scheduled = new Map(scheduledTrips.map((trip) => [String(trip._id), trip.scheduledAt]));
  const hasTrip = ({ kind, targetId }: StoredReminder) =>
    (kind === "saved" ? saved : scheduled).has(String(targetId));

  if (cleanup) {
    const orphans = records.filter((record) => !hasTrip(record)).map(({ _id }) => _id);
    const left = records
      .filter((record) => {
        const departureAt = record.kind === "scheduled" ? scheduled.get(String(record.targetId)) : null;
        return !record.enabled && !record.completedAt && departureAt && new Date(departureAt) <= now;
      })
      .map(({ _id }) => _id);

    if (orphans.length > 0) await TripReminder.deleteMany({ _id: { $in: orphans }, userId });
    if (left.length > 0) {
      await TripReminder.updateMany(
        { _id: { $in: left }, userId, enabled: false, completedAt: null },
        { $set: { completedAt: now } },
      );
    }
  }

  return records.filter(hasTrip).map(serializeReminder);
}

// ── Sending ──

/**
 * Sends one claimed reminder. True if this check added its notification.
 * `guard` matches only while this check's claim stands and nothing was edited.
 */
async function sendReminder(
  userId: string,
  reminder: StoredReminder,
  guard: Record<string, unknown>,
  clock: () => Date,
) {
  const targetId = String(reminder.targetId);
  const target = await findTarget(userId, reminder.kind, targetId);

  if (!target) {
    await TripReminder.deleteOne(guard);
    return false;
  }

  const now = clock();
  // The trip's own zone, in case its start changed and updating this failed.
  const weekly = reminder.weekly
    ? { days: reminder.weekly.days, time: reminder.weekly.time, timeZone: target.timeZone }
    : null;
  let departureAt = reminder.nextDepartureAt ? new Date(reminder.nextDepartureAt) : null;

  // Never late: a departure that has passed is skipped. A weekly reminder
  // moves to its next one, which may be due already.
  if (!departureAt || departureAt <= now || weekly?.timeZone !== reminder.weekly?.timeZone) {
    departureAt = weekly ? getNextWeeklyDeparture(weekly, now) : null;
  }

  const due = departureAt !== null && getRunAt(departureAt, reminder.leadMinutes) <= now;
  let alertId: string | null = null;

  if (departureAt && due) {
    // It may have been edited, paused or deleted since it was claimed.
    if (!(await TripReminder.exists({ ...guard, enabled: true, leaseUntil: { $gt: clock() } }))) return false;

    const route = `${target.originLabel} → ${target.destinationLabel}`;
    alertId = await createReminderAlert({
      userId,
      kind: reminder.kind,
      targetId,
      // The lead time is part of the key, so someone reminded an hour before
      // can still change it to 15 minutes and be reminded again.
      dedupeKey: `reminder:${String(reminder._id)}:${departureAt.toISOString()}:${reminder.leadMinutes}`,
      title: `Leave in ${formatTimeLeft(departureAt, clock())}`,
      // "12 minutes" goes out of date, so the time itself comes first.
      message: `Departs ${formatTripDateTime(departureAt, target.timeZone)} in ${target.countryLabel}. ${target.name ? `${target.name}: ` : ""}${route}`,
      // Only a mark. The page asks for the check afterwards, so this never
      // waits for a provider (see lib/reminder-weather.ts).
      weatherFor: reminder.weatherNote === true ? departureAt : null,
    });
  }

  const next = weekly && departureAt && due ? getNextWeeklyDeparture(weekly, departureAt) : weekly ? departureAt : null;
  const finished = await TripReminder.updateOne(guard, {
    $set: {
      ...(weekly
        ? { weekly, nextDepartureAt: next, nextRunAt: next ? getRunAt(next, reminder.leadMinutes) : null }
        : { enabled: false, completedAt: now, nextRunAt: null }),
      leaseToken: null,
      leaseUntil: null,
    },
  });

  // It was edited or deleted, or the account was, while this was being sent.
  // Take back what was just added. A newer claim doesn't change the revision,
  // so it doesn't count: that check found this notification already there.
  if (
    alertId &&
    finished.matchedCount === 0 &&
    !(await TripReminder.exists({ _id: reminder._id, userId, revision: reminder.revision }))
  ) {
    await withdrawReminderAlert(userId, alertId);
    return false;
  }

  return alertId !== null;
}

/**
 * Sends a user's due reminders and returns how many notifications it added.
 * With nothing due, which is nearly always, this is one indexed query.
 */
export async function deliverDueReminders(userId: string, clock: () => Date = () => new Date()) {
  await dbConnect();

  const getDueFilter = (now: Date) => ({
    userId,
    enabled: true,
    nextRunAt: { $lte: now },
    $or: [{ leaseUntil: null }, { leaseUntil: { $lte: now } }],
  });
  // Ones that failed before still have a lease time, so they go last and
  // can't keep the others from being sent.
  const due = (await TripReminder.find(getDueFilter(clock()))
    .sort({ leaseUntil: 1, nextRunAt: 1 })
    .limit(MAX_PER_CHECK)
    .select("_id")
    .lean()) as Array<{ _id: unknown }>;
  let delivered = 0;

  for (const { _id } of due) {
    try {
      const now = clock();
      const leaseToken = randomUUID();
      const reminder = (await TripReminder.findOneAndUpdate(
        { _id, ...getDueFilter(now) },
        { $set: { leaseToken, leaseUntil: new Date(now.getTime() + LEASE_MS) } },
        { returnDocument: "after" },
      ).lean()) as StoredReminder | null;

      // Another check has it.
      if (!reminder) continue;

      const guard = { _id, userId, leaseToken, revision: reminder.revision };
      if (await sendReminder(userId, reminder, guard, clock)) delivered += 1;
    } catch (error) {
      // Its lease runs out, and a later check tries again.
      reportFailure("reminder-delivery", "mongodb", error);
    }
  }

  return delivered;
}
