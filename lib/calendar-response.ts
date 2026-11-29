import "server-only";

import { CALENDAR_CONTENT_TYPE, CALENDAR_FILE_NAME } from "@/lib/calendar";

// It holds one person's places and times, so nothing in between may keep a copy.
const PRIVATE = { "Cache-Control": "private, no-store" };

export function calendarFile(content: string) {
  return new Response(content, {
    headers: {
      ...PRIVATE,
      "Content-Type": `${CALENDAR_CONTENT_TYPE}; charset=utf-8`,
      "Content-Disposition": `attachment; filename="${CALENDAR_FILE_NAME}"`,
    },
  });
}

export function calendarError(message: string, status: number) {
  return Response.json({ success: false, message }, { status, headers: PRIVATE });
}

/**
 * A link to a page here, for use outside the app. It comes from the server's
 * own settings: the request's Host header can be faked, and behind a proxy it
 * may not be the public address. Null if the address isn't set.
 */
export function getAppLink(path: string) {
  try {
    const { origin, protocol } = new URL(process.env.BETTER_AUTH_URL ?? "");
    return ["http:", "https:"].includes(protocol) ? `${origin}${path}` : null;
  } catch {
    return null;
  }
}
