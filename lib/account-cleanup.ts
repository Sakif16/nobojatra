// lib/account-cleanup.ts
// The single application-data cascade for account deletion.
//
// Better Auth owns the auth collections — its internal adapter removes
// `session`, `account`, and `user`, in that order, keyed correctly as
// ObjectIds. This module owns everything else the app wrote for that user.
// It runs from the `deleteUser.beforeDelete` hook in lib/auth.ts, so BOTH
// delete entry points — the built-in `/api/auth/delete-user` and
// `DELETE /api/profile` — cascade through exactly this code. No route writes
// the auth collections directly any more; the raw string-keyed deletes that
// used to live in the profile route never matched the adapter's ObjectId keys
// and reported success anyway.
//
// Two properties this module is responsible for:
//
//   Idempotent — every step is a `deleteMany`/`deleteOne` on a filter, so
//   re-running it against an already-clean account is a no-op that returns
//   zeroes rather than an error.
//
//   Fails closed — it throws rather than swallowing. `beforeDelete` runs
//   before Better Auth removes the user, so a throw here aborts the whole
//   deletion. The account stays intact and retryable instead of becoming an
//   unreachable pile of orphaned rows.
import "server-only";
import type { Db } from "mongodb";
import mongoose from "mongoose";
import dbConnect from "@/lib/mongodb";
import Alert from "@/models/Alert";
import AssistantConversation from "@/models/AssistantConversation";
import Route from "@/models/Map_route";
import Place from "@/models/Place";
import SavedTrip from "@/models/SavedTrip";
import TrafficData from "@/models/TrafficData";
import TripHistory from "@/models/TripHistory";
import TripReminder from "@/models/TripReminder";
import UserProfile from "@/models/UserProfile";

export type AccountCleanupSummary = {
  reminders: number;
  alerts: number;
  savedTrips: number;
  trafficData: number;
  tripHistory: number;
  routes: number;
  places: number;
  profile: number;
  assistantChats: number;
  tripInputRequests: number;
  verification: number;
};

/**
 * `tripinputrequests` carries a `userId` but has no model, route, or script
 * left in the repository — it is residue from code that no longer exists. It
 * is still user data, so deletion has to reach it; without this the collection
 * would accumulate rows no owner can ever remove. Named here rather than
 * silently skipped so the next person can drop it outright if the collection
 * is confirmed dead.
 */
const LEGACY_USER_COLLECTIONS = ["tripinputrequests"] as const;

/**
 * Removes every non-auth document belonging to `userId`, plus the auth
 * `verification` rows Better Auth's own cascade leaves behind.
 *
 * `authDb` is passed in rather than imported so this module stays independent
 * of lib/auth.ts, which imports it.
 */
export async function deleteAccountData(
  userId: string,
  authDb: Db,
): Promise<AccountCleanupSummary> {
  await dbConnect();

  // TrafficData is keyed by routeId, not userId, so the owned route ids have
  // to be collected before the routes themselves are deleted.
  const routes = await Route.find({ userId }).select("_id");
  const routeIds = routes.map((route) => route._id);

  const appDb = mongoose.connection.db;
  if (!appDb) throw new Error("Mongoose connection has no database handle.");

  // Before the notifications. A reminder being sent right now then finds that
  // it has gone and takes its notification back (see lib/reminders.ts), so
  // none can be added after they are deleted below.
  const reminders = await TripReminder.deleteMany({ userId });

  // Keep the owner routes until every dependent deletion has succeeded. If
  // traffic deletion fails, a retry can still discover its route IDs.
  // Settle all siblings before returning a failure so a retry cannot overlap
  // unfinished operations from the previous attempt.
  const results = await Promise.allSettled([
    Alert.deleteMany({ userId }),
    SavedTrip.deleteMany({ userId }),
    routeIds.length > 0 ? TrafficData.deleteMany({ routeId: { $in: routeIds } }) : Promise.resolve({ deletedCount: 0 }),
    TripHistory.deleteMany({
      $or: [
        { userId },
        ...(routeIds.length > 0 ? [{ routeId: { $in: routeIds }, userId: { $exists: false } }] : []),
      ],
    }),
    Place.deleteMany({ userId }),
    UserProfile.deleteOne({ userId }),
    AssistantConversation.deleteMany({ userId }),
    ...LEGACY_USER_COLLECTIONS.map((name) => appDb.collection(name).deleteMany({ userId })),
  ]);
  const failed = results.find((result) => result.status === "rejected");
  if (failed?.status === "rejected") throw failed.reason;
  const counts = results.map((result) => result.status === "fulfilled" ? result.value.deletedCount : 0);
  const [alerts, savedTrips, trafficData, tripHistory, places, profile, assistantChats, ...legacyCounts] = counts;

  // Better Auth's internal delete covers `session`, `account`, and `user`, but
  // never `verification`. Both row types that reference a user — reset-password
  // and delete-account — store the user id in `value`, and email verification
  // uses signed JWTs with no row at all, so an exact match on `value` is the
  // complete set. (The previous implementation used
  // `{ identifier: { $regex: userId } }`, which interpolated a value into a
  // regex for no benefit.)
  const verification = await authDb
    .collection("verification")
    .deleteMany({ value: userId });

  const routesDeleted = await Route.deleteMany({ userId });

  return {
    reminders: reminders.deletedCount,
    alerts,
    savedTrips,
    trafficData,
    tripHistory,
    routes: routesDeleted.deletedCount,
    places,
    profile,
    assistantChats,
    tripInputRequests: legacyCounts.reduce((sum, count) => sum + count, 0),
    verification: verification.deletedCount,
  };
}
