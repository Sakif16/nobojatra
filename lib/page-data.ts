import "server-only";

import { reportFailure } from "@/lib/error-reporting";

/**
 * Loads a screen's first data while its page is rendered, so it arrives with
 * the page instead of after a second request.
 *
 * The value is what the matching API route would have sent, as plain JSON. If
 * it can't be loaded, or `load` returns null, the page still renders: the
 * screen then asks the API itself, and shows its own error or "not found".
 */
export async function loadForPage<T>(feature: string, load: () => Promise<unknown>): Promise<T | undefined> {
  try {
    const value = await load();
    return value == null ? undefined : (JSON.parse(JSON.stringify(value)) as T);
  } catch (error) {
    reportFailure(feature, "mongodb", error);
    return undefined;
  }
}
