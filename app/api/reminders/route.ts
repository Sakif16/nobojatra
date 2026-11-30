import { auth } from "@/lib/auth";
import { withRequestLogging } from "@/lib/error-reporting";
import { isLeadMinutes, isReminderKind, parseWeeklyChoice } from "@/lib/reminder-schedule";
import { reminderFailure, reminderJson } from "@/lib/reminder-response";
import { createReminder, listReminders } from "@/lib/reminders";
import { readJsonObject } from "@/lib/request-body";
import type { NextRequest } from "next/server";

// GET /api/reminders — all of the signed-in user's reminders.
async function handleGet(req: NextRequest) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) return reminderFailure("Authentication required.", 401);

  return reminderJson({ reminders: await listReminders(session.user.id) });
}

// POST /api/reminders  { kind, targetId, leadMinutes, days?, time?, weatherNote? }
//
// Days and a time are for saved trips. The owner, the time zone, the
// departure and the next run are worked out here. Any sent are ignored.
async function handlePost(req: NextRequest) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) return reminderFailure("Authentication required.", 401);

  const parsed = await readJsonObject(req);
  if (!parsed.ok) return reminderFailure(parsed.message, 400);

  const { kind, targetId, leadMinutes, days, time, weatherNote } = parsed.body;

  if (!isReminderKind(kind) || typeof targetId !== "string") {
    return reminderFailure("Choose a trip.", 400);
  }
  if (!isLeadMinutes(leadMinutes)) return reminderFailure("Choose when to be reminded.", 400);

  if (weatherNote !== undefined && typeof weatherNote !== "boolean") {
    return reminderFailure("weatherNote must be true or false.", 400);
  }

  const weekly = kind === "saved" ? parseWeeklyChoice(days, time) : null;
  if (weekly && !weekly.ok) return reminderFailure(weekly.message, 400);

  try {
    const reminder = await createReminder(session.user.id, {
      kind,
      targetId,
      leadMinutes,
      weekly: weekly?.ok ? weekly.value : null,
      weatherNote,
    });

    return reminderJson({ reminder }, 201);
  } catch (error) {
    return reminderFailure(error);
  }
}

export const GET = withRequestLogging("reminders", "mongodb", handleGet);
export const POST = withRequestLogging("reminders", "mongodb", handlePost);
