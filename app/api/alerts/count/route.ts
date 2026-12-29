import { auth } from "@/lib/auth";
import { getAlertDigest } from "@/lib/alerts";
import { reportFailure, withRequestLogging } from "@/lib/error-reporting";
import { deliverDueReminders } from "@/lib/reminders";
import { NextRequest, NextResponse } from "next/server";

// GET /api/alerts/count
//
// The bell badge polls this, so it stays deliberately cheap: one count and one
// single-row read over the { userId, readAt, snoozedUntil, createdAt } index.
//
// It also sends this user's due reminders first, so they are in the count.
// That is one more indexed query, nothing more unless one is due, and never a
// provider call. If it fails, the count still works. `delivered` lets the bell
// show a reminder sent by the very first check, which has nothing to compare
// with.
//
// `latestId` is returned with the count so the bell can tell that the list has
// changed even when the number has not — one notification arriving while
// another is dismissed elsewhere leaves the count where it was.
async function handleGet(req: NextRequest) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) {
    return NextResponse.json(
      { success: false, message: "Authentication required." },
      { status: 401 },
    );
  }

  let delivered = 0;

  try {
    delivered = await deliverDueReminders(session.user.id);
  } catch (error) {
    reportFailure("reminders", "mongodb", error);
  }

  const digest = await getAlertDigest(session.user.id);

  return NextResponse.json({ success: true, ...digest, delivered });
}

export const GET = withRequestLogging("notification-count", "mongodb", handleGet, { onlySlow: true });
