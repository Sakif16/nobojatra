import { auth } from "@/lib/auth";
import { withRequestLogging } from "@/lib/error-reporting";
import { readJsonObject } from "@/lib/request-body";
import { searchRoutes } from "@/lib/route-search";
import { refuse, toResponse } from "@/lib/service-result";
import type { TripValidationPayload } from "@/lib/trip-input";
import { NextResponse, type NextRequest } from "next/server";

async function handlePost(req: NextRequest) {
  const session = await auth.api.getSession({ headers: req.headers });
  if (!session) return toResponse(refuse(401, "Authentication required."));

  const parsed = await readJsonObject<TripValidationPayload>(req);
  if (!parsed.ok) {
    return NextResponse.json({ success: false, errors: { origin: parsed.message } }, { status: 400 });
  }

  return toResponse(await searchRoutes(session.user.id, parsed.body));
}

export const POST = withRequestLogging("route", "openrouteservice", handlePost);
