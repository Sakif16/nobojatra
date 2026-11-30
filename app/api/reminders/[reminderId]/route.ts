import { auth } from "@/lib/auth";
import { withRequestLogging } from "@/lib/error-reporting";
import { isLeadMinutes, parseWeeklyChoice } from "@/lib/reminder-schedule";
import { reminderFailure, reminderJson } from "@/lib/reminder-response";
import { deleteReminder, updateReminder, type ReminderPatch } from "@/lib/reminders";
import { readJsonObject } from "@/lib/request-body";
import type { NextRequest } from "next/server";

type RouteContext = { params: Promise<{ reminderId: string }> };

const notFound = () => reminderFailure("Reminder not found.", 404);

// PATCH /api/reminders/:id  { leadMinutes?, days?, time?, weatherNote?, enabled?,
//   expectedRevision? }
//
// Changes, pauses or resumes a reminder. Days and a time go together.
async function handlePatch(req: NextRequest, { params }: RouteContext) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) return reminderFailure("Authentication required.", 401);

  const parsed = await readJsonObject(req);
  if (!parsed.ok) return reminderFailure(parsed.message, 400);

  const { leadMinutes, days, time, weatherNote, enabled, expectedRevision } = parsed.body;
  const patch: ReminderPatch = {};

  if (leadMinutes !== undefined) {
    if (!isLeadMinutes(leadMinutes)) return reminderFailure("Choose when to be reminded.", 400);
    patch.leadMinutes = leadMinutes;
  }
  if (days !== undefined || time !== undefined) {
    const weekly = parseWeeklyChoice(days, time);
    if (!weekly.ok) return reminderFailure(weekly.message, 400);
    patch.weekly = weekly.value;
  }
  if (weatherNote !== undefined) {
    if (typeof weatherNote !== "boolean") return reminderFailure("weatherNote must be true or false.", 400);
    patch.weatherNote = weatherNote;
  }
  if (enabled !== undefined) {
    if (typeof enabled !== "boolean") return reminderFailure("enabled must be true or false.", 400);
    patch.enabled = enabled;
  }
  if (Object.keys(patch).length === 0) return reminderFailure("Nothing to update.", 400);
  if (expectedRevision !== undefined) {
    if (!Number.isInteger(expectedRevision)) return reminderFailure("expectedRevision must be a whole number.", 400);
    patch.expectedRevision = expectedRevision as number;
  }

  const { reminderId } = await params;

  try {
    const reminder = await updateReminder(session.user.id, reminderId, patch);
    return reminder ? reminderJson({ reminder }) : notFound();
  } catch (error) {
    return reminderFailure(error);
  }
}

// DELETE /api/reminders/:id
async function handleDelete(req: NextRequest, { params }: RouteContext) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) return reminderFailure("Authentication required.", 401);

  const { reminderId } = await params;

  return (await deleteReminder(session.user.id, reminderId)) ? reminderJson({}) : notFound();
}

export const PATCH = withRequestLogging("reminders", "mongodb", handlePatch);
export const DELETE = withRequestLogging("reminders", "mongodb", handleDelete);
