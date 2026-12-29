import "server-only";

import connectMongoDB from "@/lib/mongodb";

/**
 * Connects to the database before the first visitor needs it.
 *
 * Never throws: the first request tries again by itself, so a database that is
 * slow or away for a moment must not stop the server starting.
 */
export async function openDatabaseConnection() {
  try {
    await connectMongoDB();
  } catch {
    console.warn("Could not connect to the database at startup. The first request will try again.");
  }
}
