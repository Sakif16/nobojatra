import { auth } from "@/lib/auth";
import { withRequestLogging } from "@/lib/error-reporting";
import { addReminderWeather } from "@/lib/reminder-weather";
import type { NextRequest } from "next/server";

const HEADERS = { "Cache-Control": "private, no-store" };

// POST /api/alerts/:alertId/weather
//
// Makes a reminder's one weather check. The open page asks for it after the
// reminder has been shown. Asking again makes no second check, and a check
// that fails is still a success here: the reminder just has no note.
async function handlePost(
  req: NextRequest,
  { params }: { params: Promise<{ alertId: string }> },
) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) {
    return Response.json(
      { success: false, message: "Authentication required." },
      { status: 401, headers: HEADERS },
    );
  }

  const { alertId } = await params;
  const alert = await addReminderWeather(session.user.id, alertId);

  return alert
    ? Response.json({ success: true, alert }, { headers: HEADERS })
    : Response.json({ success: false, message: "Alert not found." }, { status: 404, headers: HEADERS });
}

export const POST = withRequestLogging("reminder-weather", "openweather", handlePost);
