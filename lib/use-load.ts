"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toRequestFailure, type RequestFailure } from "@/lib/request-error";

type Outcome<T> = { request: string; data: T | null; failure: RequestFailure | null };

/**
 * Loads something for a screen, again whenever `key` changes or the user
 * retries.
 *
 * Each answer is kept with the request it belongs to, and only the current
 * request's answer is ever `data` or `failure`. So a slow answer to an older
 * request can't replace a newer one, and old data never sits beside a new
 * error. `latest` is the last success whatever its key, for things like a
 * filter's choices that should not vanish while its results reload.
 *
 * `initial` is what the page already loaded on the server for the first key. It
 * is used as it stands, with no request, and follows the page when that is
 * refreshed. `enabled: false` holds the request back until it is needed, for a
 * tab that isn't open; what has been loaded stays loaded.
 *
 * On a retry, focus moves to `regionRef` (give that element tabIndex={-1}):
 * the button that was pressed is about to be replaced, which would otherwise
 * drop keyboard focus back to the top of the page.
 */
export function useLoad<T>(
  key: string,
  load: (signal: AbortSignal) => Promise<T>,
  fallback: string,
  { initial, enabled = true }: { initial?: T; enabled?: boolean } = {},
) {
  const [attempt, setAttempt] = useState(0);
  const [outcome, setOutcome] = useState<Outcome<T> | null>(null);
  const [latest, setLatest] = useState<T | null>(null);
  const regionRef = useRef<HTMLDivElement>(null);
  const loadRef = useRef(load);
  const request = `${attempt}:${key}`;
  const [firstRequest] = useState(request);
  const served = request === firstRequest ? initial : undefined;
  const needed = enabled && served === undefined;
  const answeredRef = useRef<string | null>(null);

  useEffect(() => {
    loadRef.current = load;
  });

  useEffect(() => {
    if (!needed || answeredRef.current === request) return;
    const controller = new AbortController();

    loadRef.current(controller.signal).then(
      (data) => {
        if (controller.signal.aborted) return;
        answeredRef.current = request;
        setOutcome({ request, data, failure: null });
        setLatest(data);
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        answeredRef.current = request;
        setOutcome({ request, data: null, failure: toRequestFailure(error, fallback) });
      },
    );

    return () => controller.abort();
  }, [needed, request, fallback]);

  const retry = useCallback(() => {
    regionRef.current?.focus({ preventScroll: true });
    setAttempt((count) => count + 1);
  }, []);

  const current = outcome?.request === request ? outcome : null;

  return {
    data: served ?? current?.data ?? null,
    failure: served === undefined ? (current?.failure ?? null) : null,
    loading: served === undefined && current === null,
    latest: latest ?? initial ?? null,
    retry,
    regionRef,
  };
}
