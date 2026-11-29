import { readJson, UnexpectedResponseError } from "@/lib/read-json";

/**
 * What went wrong with a request from the browser, and what can be done about
 * it. Screens used to show one sentence for every failure, so a dropped
 * connection read "Trip not found", and a network error could reach the user
 * as the browser's own "Failed to fetch".
 */
export type RequestFailureKind =
  | "offline"
  | "signed_out"
  | "not_found"
  | "limited"
  | "unavailable"
  | "invalid";

export type RequestFailure = {
  kind: RequestFailureKind;
  message: string;
  /** False when asking again would only fail the same way. */
  canRetry: boolean;
  /** Seconds to wait before trying again, when the server said. */
  retryAfter: number | null;
  /** Finds this failure in the server's logs. */
  requestId: string | null;
};

const OFFLINE_MESSAGE = "You're offline. Check your connection, then try again.";
const UNREACHABLE_MESSAGE = "We couldn't reach the server. Check your connection and try again.";
const SIGNED_OUT_MESSAGE = "You've been signed out. Sign in again to continue.";
const MAX_MESSAGE_LENGTH = 300;

export class RequestError extends Error {
  failure: RequestFailure;

  constructor(failure: RequestFailure) {
    super(failure.message);
    this.name = "RequestError";
    this.failure = failure;
  }
}

function failureOf(
  kind: RequestFailureKind,
  message: string,
  rest: Partial<Omit<RequestFailure, "kind" | "message">> = {},
): RequestFailure {
  return {
    kind,
    message,
    canRetry: kind === "offline" || kind === "unavailable",
    retryAfter: null,
    requestId: null,
    ...rest,
  };
}

/** `Retry-After` is a number of seconds or a date. Anything else is ignored. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  if (/^\s*\d+\s*$/.test(value)) return Number(value);

  const at = /[a-z]/i.test(value) ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? null : Math.max(0, Math.ceil((at - now) / 1000));
}

/**
 * The app's own error message. Only its endpoints answer `success: false` with
 * a `message`, so text from a provider, a proxy or the host is never shown.
 */
function appMessage(payload: unknown): string | null {
  const body = payload as { success?: unknown; message?: unknown } | null;

  return body?.success === false && typeof body.message === "string" && body.message.trim()
    ? body.message.trim().slice(0, MAX_MESSAGE_LENGTH)
    : null;
}

function getRequestId(response: Response, payload: unknown): string | null {
  const inBody = (payload as { requestId?: unknown } | null)?.requestId;
  const id = typeof inBody === "string" ? inBody : response.headers.get("x-request-id");

  return id && /^[\w-]{1,64}$/.test(id) ? id : null;
}

/** Describes an answer that was not a success. `payload` is its JSON, if it had any. */
export function describeResponse(response: Response, payload: unknown, fallback: string): RequestFailure {
  const message = appMessage(payload);
  const requestId = getRequestId(response, payload);

  if (response.status === 401) return failureOf("signed_out", SIGNED_OUT_MESSAGE, { requestId });
  if (response.status === 404) return failureOf("not_found", message ?? fallback, { requestId });

  if (response.status === 429) {
    // Without a time to wait there is nothing to count down to: a spent daily
    // budget, for one, stays spent until midnight.
    const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
    return failureOf("limited", message ?? fallback, {
      canRetry: retryAfter !== null,
      retryAfter,
      requestId,
    });
  }

  return response.status >= 400 && response.status < 500
    ? failureOf("invalid", message ?? fallback, { requestId })
    : failureOf("unavailable", message ?? fallback, { requestId });
}

function isAbort(error: unknown) {
  return (error as { name?: unknown } | null)?.name === "AbortError";
}

/**
 * Describes anything a request can throw. `fallback` is what to say when the
 * error itself has nothing fit to show.
 */
export function toRequestFailure(error: unknown, fallback: string): RequestFailure {
  if (error instanceof RequestError) return error.failure;

  // fetch rejects with a TypeError whenever it gets no answer at all.
  if (error instanceof TypeError) {
    return typeof navigator !== "undefined" && navigator.onLine === false
      ? failureOf("offline", OFFLINE_MESSAGE)
      : failureOf("unavailable", UNREACHABLE_MESSAGE);
  }

  if (error instanceof UnexpectedResponseError) return failureOf("unavailable", error.message);

  return failureOf("unavailable", fallback);
}

/**
 * The message for a caught error, for code that throws its own readable
 * errors. Those are kept; a lost connection is put into words.
 */
export function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof TypeError) return toRequestFailure(error, fallback).message;

  return error instanceof Error && error.message ? error.message : fallback;
}

async function sendRequest(url: string, init: RequestInit, fallback: string) {
  try {
    return await fetch(url, init);
  } catch (error) {
    if (isAbort(error)) throw error;
    throw new RequestError(toRequestFailure(error, fallback));
  }
}

async function readPayload(response: Response, fallback: string): Promise<unknown> {
  try {
    return await readJson<unknown>(response);
  } catch (error) {
    if (isAbort(error)) throw error;
    // Not JSON, so not from the app. Its status still says what happened,
    // except that a 404 from the host doesn't mean a trip is missing.
    if (response.ok || response.status === 404 || response.status >= 500) {
      throw new RequestError({
        ...toRequestFailure(error, fallback),
        requestId: getRequestId(response, null),
      });
    }
    throw new RequestError(describeResponse(response, null, fallback));
  }
}

/**
 * Asks one of the app's endpoints for JSON. Anything but a success throws a
 * RequestError, except a request the caller cancelled, which throws the
 * browser's AbortError so it can be told apart and ignored.
 */
export async function requestJson<T>(
  url: string,
  { fallback, ...init }: RequestInit & { fallback: string },
): Promise<T> {
  const response = await sendRequest(url, init, fallback);
  const payload = await readPayload(response, fallback);

  if (!response.ok || (payload as { success?: unknown } | null)?.success !== true) {
    throw new RequestError(describeResponse(response, payload, fallback));
  }

  return payload as T;
}

/**
 * Checks that one of the app's endpoints has a file of this type, before the
 * browser is told to download it. A download that fails says nothing to the
 * page, so without this an error would look like success. Failures are thrown
 * as they are by requestJson.
 */
export async function checkFile(url: string, { type, fallback }: { type: string; fallback: string }) {
  const response = await sendRequest(url, {}, fallback);

  if (response.ok && response.headers.get("content-type")?.startsWith(type)) return;

  const payload = await readPayload(response, fallback);
  throw new RequestError(describeResponse(response, payload, fallback));
}
