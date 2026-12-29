import "server-only";

// These services share the free hosting, which stops them after 15 minutes
// without a visitor and can take a minute to start them again.
const WAKE_INTERVAL_MS = 10 * 60 * 1000;
const WAKE_TIMEOUT_MS = 90_000;
const lastWoken = new Map<string, number>();

/**
 * Visits a service that may be asleep, so it is starting by the time it is
 * needed. Never waits and never fails: at worst the service is still asleep.
 * At most one visit every ten minutes, however many people are using the app.
 */
export function wakeService(url: string, now = Date.now()) {
  if (now - (lastWoken.get(url) ?? -Infinity) < WAKE_INTERVAL_MS) return;
  lastWoken.set(url, now);

  // Any answer will do, even "not found": the service is up.
  void fetch(url, { cache: "no-store", signal: AbortSignal.timeout(WAKE_TIMEOUT_MS) }).then(
    (response) => response.body?.cancel(),
  ).catch(() => {});
}
