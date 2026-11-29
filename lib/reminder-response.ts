import "server-only";

import { ReminderError } from "@/lib/reminders";

// Reminders say when someone will be away, so nothing may keep a copy.
const HEADERS = { "Cache-Control": "private, no-store" };

export function reminderJson(body: Record<string, unknown>, status = 200) {
  return Response.json({ success: true, ...body }, { status, headers: HEADERS });
}

/** A message, or a caught error. One that isn't a ReminderError is thrown again. */
export function reminderFailure(problem: unknown, status = 400) {
  if (typeof problem === "string") {
    return Response.json({ success: false, message: problem }, { status, headers: HEADERS });
  }
  if (!(problem instanceof ReminderError)) throw problem;

  const { userMessage, leadOptions, statusCode } = problem;
  return Response.json(
    { success: false, message: userMessage, ...(leadOptions ? { leadOptions } : {}) },
    { status: statusCode, headers: HEADERS },
  );
}
