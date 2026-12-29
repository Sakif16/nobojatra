import { auth } from "@/lib/auth";
import { withRequestLogging } from "@/lib/error-reporting";
import {
  deleteSavedTrip,
  MAX_TRIP_NAME_LENGTH,
  SavedTripError,
  updateSavedTrip,
  type SavedTripDetail,
  type SavedTripPatch,
} from "@/lib/saved-trips";
import {
  validateTripInput,
  type TripValidationErrors,
  type TripValidationPayload,
} from "@/lib/trip-input";
import { resolveTripTimeZone } from "@/lib/trip-time-zone";
import { NextRequest, NextResponse } from "next/server";

type RouteContext = { params: Promise<{ savedTripId: string }> };

type SavedTripUpdateBody = TripValidationPayload & {
  name?: unknown;
  /** The `updatedAt` the caller last saw; the edit is refused if it is stale. */
  expectedUpdatedAt?: unknown;
};

/** Fields that, if present, mean the trip itself has to be re-validated. */
const TRIP_FIELDS = ["origin", "destination", "stops", "passengerCount", "avoidTolls"] as const;

function unauthorized() {
  return NextResponse.json(
    { success: false, message: "Authentication required." },
    { status: 401 },
  );
}

function notFound() {
  return NextResponse.json(
    { success: false, message: "Saved trip not found." },
    { status: 404 },
  );
}

function firstValidationError(errors: TripValidationErrors) {
  return (
    errors.origin ??
    errors.destination ??
    errors.stops?.find(Boolean) ??
    errors.passengerCount ??
    errors.departureMode ??
    errors.scheduledAt ??
    errors.avoidTolls ??
    "Please check your trip details."
  );
}

/** An edit that was refused, with the answer to send for it. */
class InvalidEdit extends Error {
  constructor(message: string, readonly errors?: TripValidationErrors) {
    super(message);
  }
}

/** Checks an edit against the trip as stored, and says what to change. */
function readPatch(body: SavedTripUpdateBody, existing: SavedTripDetail): SavedTripPatch {
  const patch: SavedTripPatch = {};

  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";

    if (!name) {
      throw new InvalidEdit("Give this trip a name.");
    }

    if (name.length > MAX_TRIP_NAME_LENGTH) {
      throw new InvalidEdit(`Trip name must be ${MAX_TRIP_NAME_LENGTH} characters or fewer.`);
    }

    patch.name = name;
  }

  // A partial trip edit (say, passenger count alone) is merged over the stored
  // trip and the whole thing re-validated, so the saved record can never end up
  // in a state validateTripInput would reject.
  const touchesTrip = TRIP_FIELDS.some((field) => body[field] !== undefined);

  if (touchesTrip) {
    const merged: TripValidationPayload = {
      origin: body.origin ?? existing.origin,
      destination: body.destination ?? existing.destination,
      stops: body.stops ?? existing.stops,
      passengerCount: body.passengerCount ?? existing.passengerCount,
      avoidTolls: body.avoidTolls ?? existing.avoidTolls,
      // A saved trip has no departure of its own; see the POST route.
      departureMode: "now",
    };

    // Validated against the country the trip was SAVED in, not the user's
    // current one. Editing the passenger count on an old Dhaka trip must not
    // start rejecting its origin because the user has since switched to the UK.
    const validation = validateTripInput(
      merged,
      new Date(),
      existing.country,
      resolveTripTimeZone,
    );

    if (!validation.success) {
      throw new InvalidEdit(firstValidationError(validation.errors), validation.errors);
    }

    patch.trip = validation.data;
  }

  if (Object.keys(patch).length === 0) {
    throw new InvalidEdit("Nothing to update.");
  }

  if (body.expectedUpdatedAt !== undefined) {
    if (
      typeof body.expectedUpdatedAt !== "string" ||
      Number.isNaN(Date.parse(body.expectedUpdatedAt))
    ) {
      throw new InvalidEdit("expectedUpdatedAt must be a date.");
    }

    patch.expectedUpdatedAt = body.expectedUpdatedAt;
  }

  return patch;
}

async function handlePatch(req: NextRequest, { params }: RouteContext) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) return unauthorized();

  const { savedTripId } = await params;

  let body: SavedTripUpdateBody;
  try {
    body = (await req.json()) as SavedTripUpdateBody;
  } catch {
    return NextResponse.json(
      { success: false, message: "Request body must be valid JSON." },
      { status: 400 },
    );
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json(
      { success: false, message: "Request body must be a JSON object." },
      { status: 400 },
    );
  }

  try {
    const trip = await updateSavedTrip({
      userId: session.user.id,
      savedTripId,
      getPatch: (existing) => readPatch(body, existing),
    });

    if (!trip) return notFound();

    return NextResponse.json({ success: true, trip });
  } catch (error) {
    if (error instanceof InvalidEdit) {
      return NextResponse.json(
        { success: false, message: error.message, ...(error.errors ? { errors: error.errors } : {}) },
        { status: 400 },
      );
    }

    if (error instanceof SavedTripError) {
      return NextResponse.json(
        { success: false, message: error.userMessage },
        { status: error.statusCode },
      );
    }

    console.error("Saved trip update failed:", error);

    return NextResponse.json(
      { success: false, message: "Could not update this trip. Please try again." },
      { status: 500 },
    );
  }
}

async function handleDelete(req: NextRequest, { params }: RouteContext) {
  const session = await auth.api.getSession({ headers: req.headers });

  if (!session) return unauthorized();

  const { savedTripId } = await params;
  const deleted = await deleteSavedTrip(session.user.id, savedTripId);

  if (!deleted) return notFound();

  return NextResponse.json({ success: true, message: "Saved trip deleted." });
}

export const PATCH = withRequestLogging("saved-trip", "mongodb", handlePatch);
export const DELETE = withRequestLogging("saved-trip", "mongodb", handleDelete);
