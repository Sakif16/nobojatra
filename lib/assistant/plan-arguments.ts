import { TRIP_DECISIONS } from "@/lib/assistant/trip-comparison";
import { normalizePlaceQuery } from "@/lib/assistant/places";
import type { PlaceChoiceCard, PlanArgs, RidePreference } from "@/lib/assistant/types";

export const PREFERENCES: RidePreference[] = ["best", "cheapest", "comfort", "seats"];
const MAX_PLACE_CHARS = 120;
const MAX_STOPS = 6;
export const LOCAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

export const DECISION_PARAM = {
  type: "string",
  enum: TRIP_DECISIONS,
  description: "Recommendation goal. Use overview to compare several goals.",
};

export const PLAN_PARAMETERS = {
  type: "object",
  properties: {
    origin: { type: "string" },
    destination: { type: "string" },
    stops: { type: "array", items: { type: "string" }, maxItems: MAX_STOPS, description: "Stops in order." },
    passengers: { type: "integer", minimum: 1, maximum: 8 },
    leave_at: { type: "string", description: "now or local YYYY-MM-DDTHH:mm." },
    preference: { type: "string", enum: PREFERENCES, description: "Ride sort order." },
    decision: DECISION_PARAM,
  },
  required: ["origin", "destination"],
};

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

export function readPreference(value: unknown): RidePreference {
  return PREFERENCES.includes(value as RidePreference) ? (value as RidePreference) : "best";
}

export function validatePlanArgs(args: Record<string, unknown> | null): { ok: true; value: PlanArgs } | { ok: false; message: string } {
  if (!args) return { ok: false, message: "plan_trip needs a JSON object of arguments." };

  const origin = text(args.origin);
  const destination = text(args.destination);
  if (!origin) return { ok: false, message: "origin is required." };
  if (!destination) return { ok: false, message: "destination is required." };
  if (origin.length > MAX_PLACE_CHARS || destination.length > MAX_PLACE_CHARS) {
    return { ok: false, message: "A place name is too long." };
  }

  const stops = Array.isArray(args.stops) ? args.stops.map(text).filter(Boolean) : [];
  if (stops.length > MAX_STOPS) return { ok: false, message: `At most ${MAX_STOPS} stops.` };
  if (stops.some((stop) => stop.length > MAX_PLACE_CHARS)) return { ok: false, message: "A stop name is too long." };

  let passengers: number | null = null;
  if (args.passengers !== undefined && args.passengers !== null) {
    const count = Number(args.passengers);
    if (!Number.isInteger(count) || count < 1 || count > 8) {
      return { ok: false, message: "passengers must be a whole number from 1 to 8." };
    }
    passengers = count;
  }

  const leaveAt = text(args.leave_at) || "now";
  if (leaveAt !== "now" && !LOCAL_TIME.test(leaveAt)) {
    return { ok: false, message: "leave_at must be \"now\" or YYYY-MM-DDTHH:mm." };
  }

  const decision = TRIP_DECISIONS.find((value) => value === args.decision);
  if (args.decision != null && !decision) return { ok: false, message: "Choose a valid trip decision goal." };
  return { ok: true, value: { origin, destination, stops, passengers, leaveAt, preference: readPreference(args.preference), ...(decision ? { decision } : {}) } };
}

/** Older place cards can recover a bare itinerary whose endpoint matches the question. */
export function planFromPlaceChoice(card: PlaceChoiceCard, original: string): PlanArgs | undefined {
  if (card.plan || card.trafficRoute || card.role === "stop") return card.plan;
  const bareRoute = original.trim().match(/^(?:from\s+)?([\p{L}\p{M}'’ .-]{1,80}?)\s+to\s+([\p{L}\p{M}'’ .-]{1,80}?)[.!?]?$/iu);
  if (!bareRoute || /\b(?:book|reserve|save|check|show|weather|traffic|via|tomorrow|today|tonight|passengers?|avoid|tolls|and|then|from)\b/i.test(bareRoute.slice(1).join(" "))) return;
  const [, origin, destination] = bareRoute;
  if (normalizePlaceQuery(card.role === "origin" ? origin : destination) !== normalizePlaceQuery(card.query)) return;
  const checked = validatePlanArgs({ origin, destination });
  return checked.ok ? checked.value : undefined;
}

