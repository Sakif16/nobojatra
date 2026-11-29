"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { CloudOff, LogIn, SearchX, TriangleAlert, WifiOff } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import EmptyState from "@/components/ui/empty-state";
import type { RequestFailure } from "@/lib/request-error";

const ICONS = {
  offline: WifiOff,
  signed_out: LogIn,
  not_found: SearchX,
  limited: TriangleAlert,
  unavailable: CloudOff,
  invalid: TriangleAlert,
} as const;

/**
 * Something that could not be loaded: what happened, and what to do next.
 *
 * "Try again" appears only when trying again could work, and waits when the
 * server asked for a pause. The parent shows its loading state during a retry,
 * so each new failure starts this afresh.
 */
export default function LoadError({
  failure,
  title,
  notFoundTitle = title,
  notFoundMessage,
  onRetry,
  back,
}: {
  failure: RequestFailure;
  /** What could not be loaded, such as "Could not load fares". */
  title: string;
  /** Used only when the server said it does not exist. */
  notFoundTitle?: string;
  notFoundMessage?: string;
  onRetry: () => void;
  back?: { href: string; label: string };
}) {
  const wait = failure.canRetry ? (failure.retryAfter ?? 0) : 0;
  const [waiting, setWaiting] = useState(wait > 0);

  useEffect(() => {
    if (wait <= 0) return;
    // A longer delay than setTimeout can hold would fire at once.
    const timer = setTimeout(() => setWaiting(false), Math.min(wait * 1000, 2_147_483_647));
    return () => clearTimeout(timer);
  }, [wait]);

  const Icon = ICONS[failure.kind];
  const notFound = failure.kind === "not_found";
  const heading =
    failure.kind === "offline"
      ? "You're offline"
      : failure.kind === "signed_out"
        ? "Please sign in again"
        : notFound
          ? notFoundTitle
          : title;
  // The heading already says the device is offline.
  const description =
    failure.kind === "offline"
      ? "Check your connection, then try again."
      : notFound && notFoundMessage
        ? notFoundMessage
        : failure.message;

  return (
    <div role="alert">
      <EmptyState
        icon={<Icon className="size-6" />}
        title={heading}
        description={<>
          {description}
          {waiting && <> You can try again in {wait} second{wait === 1 ? "" : "s"}.</>}
          {failure.requestId && failure.kind === "unavailable" && (
            <span className="mt-1 block text-xs break-all">Reference: {failure.requestId}</span>
          )}
        </>}
        action={
          <div className="mt-2 flex flex-wrap justify-center gap-2">
            {failure.kind === "signed_out" && (
              <Link href="/signin" className={buttonVariants({ size: "md" })}>Sign in</Link>
            )}
            {failure.canRetry && (
              <button type="button" onClick={onRetry} disabled={waiting} className={buttonVariants({ size: "md" })}>
                Try again
              </button>
            )}
            {back && (
              <Link href={back.href} className={buttonVariants({ variant: "outline", size: "md" })}>{back.label}</Link>
            )}
          </div>
        }
      />
    </div>
  );
}
