/**
 * A small in-memory cache with an expiry and a size cap.
 *
 * Process-local, like the rate limiter: enough to stop one server repeating
 * the same upstream request, not a shared cache.
 */
export function createTtlCache<T>({
  ttlMs,
  maxEntries,
}: {
  ttlMs: number;
  maxEntries: number;
}) {
  const entries = new Map<string, { value: T; expiresAt: number }>();

  return {
    get(key: string, now = Date.now()): T | undefined {
      const entry = entries.get(key);

      if (!entry) return undefined;

      if (entry.expiresAt <= now) {
        entries.delete(key);
        return undefined;
      }

      return entry.value;
    },

    set(key: string, value: T, now = Date.now(), keepFor = ttlMs) {
      // Re-inserting moves the key to the end, so the first key is always the
      // one written longest ago.
      entries.delete(key);

      for (const [storedKey, entry] of entries) {
        if (entry.expiresAt <= now) entries.delete(storedKey);
      }

      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }

      entries.set(key, { value, expiresAt: now + keepFor });
    },

    get size() {
      return entries.size;
    },
  };
}

/**
 * A TTL cache that fetches what it doesn't have.
 *
 * Callers asking for the same key at once share one lookup, so two people
 * opening the same trip cost one upstream call. A failure is never kept: the
 * next caller tries again. `keepFor` can give some answers a different expiry.
 */
export function createLoadingCache<T>({
  keepFor,
  ...options
}: {
  ttlMs: number;
  maxEntries: number;
  keepFor?: (value: T) => number;
}) {
  const values = createTtlCache<{ value: T }>(options);
  const pending = new Map<string, Promise<T>>();

  return {
    load(key: string, fetchValue: () => Promise<T>, now = Date.now()): Promise<T> {
      const cached = values.get(key, now);
      if (cached) return Promise.resolve(cached.value);

      const loading = pending.get(key);
      if (loading) return loading;

      const lookup = fetchValue()
        .then((value) => {
          values.set(key, { value }, now, keepFor?.(value));
          return value;
        })
        .finally(() => pending.delete(key));
      pending.set(key, lookup);
      return lookup;
    },
  };
}
