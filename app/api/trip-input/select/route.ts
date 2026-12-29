import { auth } from "@/lib/auth";
import { withRequestLogging } from "@/lib/error-reporting";
import { savePlan } from "@/lib/plan-selection";
import { readJsonObject } from "@/lib/request-body";
import { refuse, toResponse } from "@/lib/service-result";
import type { NextRequest } from "next/server";

async function handlePost(req: NextRequest) {
  const session = await auth.api.getSession({ headers: req.headers });
  if (!session) return toResponse(refuse(401, "Authentication required."));

  const parsed = await readJsonObject<Record<string, unknown>>(req);
  if (!parsed.ok) return toResponse(refuse(400, parsed.message));

  return toResponse(await savePlan(session.user.id, parsed.body));
}

export const POST = withRequestLogging("save_plan", "planner", handlePost);
