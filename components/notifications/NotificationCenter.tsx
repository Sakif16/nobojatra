"use client";

import {
  AlertTriangle,
  CheckCheck,
  Clock3,
  CloudRain,
  Inbox,
  Info,
  X,
} from "lucide-react";
import Link from "next/link";
import { useRef } from "react";
import LoadError from "@/components/ui/load-error";
import { SkeletonRows } from "@/components/ui/skeleton";
import type { RequestFailure } from "@/lib/request-error";
import { cn } from "@/lib/utils";
import type { AlertView } from "./types";
import ListRow from "@/components/ui/list-row";

/**
 * Presentational half of the notification center. The bell owns the data and
 * the network calls; this renders the list and reports which action the user
 * picked, so the two can be reasoned about separately.
 */

const SEVERITY_STYLES = {
  info: "text-muted-foreground",
  warning: "text-primary",
  critical: "text-destructive",
} as const;

/**
 * "3m ago", "2h ago", "yesterday". Intl handles the pluralisation and wording
 * so this does not need a locale table of its own.
 */
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

function timeAgo(iso: string) {
  const elapsedMs = Date.now() - new Date(iso).getTime();
  const minutes = Math.round(elapsedMs / 60_000);

  if (minutes < 1) return "just now";
  if (minutes < 60) return relative.format(-minutes, "minute");

  const hours = Math.round(minutes / 60);
  if (hours < 24) return relative.format(-hours, "hour");

  return relative.format(-Math.round(hours / 24), "day");
}

function AlertRow({
  alert,
  weatherNote,
  onDismiss,
  onSnooze,
  onOpenLink,
  pending,
}: {
  alert: AlertView;
  weatherNote: string | null;
  onDismiss: (id: string) => void;
  onSnooze: (id: string) => void;
  onOpenLink: () => void;
  pending: boolean;
}) {
  const Icon = alert.severity === "critical" ? AlertTriangle : Info;

  return (
    <li className={cn("border-b border-border px-1 py-1 last:border-b-0", pending && "opacity-50")}>
      <ListRow staticRow className="items-start" leading={<Icon className={cn("size-4", SEVERITY_STYLES[alert.severity])} aria-hidden />} title={alert.title}
        meta={<><span className={cn("mt-0.5 block", !alert.href && "line-clamp-1")} title={alert.message}>{alert.message}</span>{weatherNote && <span className="mt-1 flex items-start gap-1.5 text-foreground"><CloudRain className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden /><span>{weatherNote}</span></span>}<span className="mt-1 block text-[11px]">{timeAgo(alert.createdAt)}</span>
          <span className="mt-2 flex flex-wrap gap-2">
            {alert.href && <Link href={alert.href} onClick={onOpenLink} className="inline-flex items-center rounded-md border border-primary px-2 py-1 text-[11px] font-medium text-primary hover:bg-primary/10">View trip</Link>}
            <button type="button" onClick={() => onDismiss(alert.id)} disabled={pending} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] font-medium text-foreground hover:bg-muted disabled:pointer-events-none"><X className="size-3" aria-hidden /> Dismiss</button>
            <button type="button" onClick={() => onSnooze(alert.id)} disabled={pending} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] font-medium text-muted-foreground hover:bg-muted disabled:pointer-events-none"><Clock3 className="size-3" aria-hidden /> Snooze 1h</button>
          </span></>} />
    </li>
  );
}

export default function NotificationCenter({
  alerts,
  getWeatherNote,
  loading,
  loadFailure,
  actionError,
  onRetry,
  pendingIds,
  onDismiss,
  onSnooze,
  onDismissAll,
  onOpenLink,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
}: {
  alerts: AlertView[];
  getWeatherNote: (alert: AlertView) => string | null;
  loading: boolean;
  /** The list could not be loaded. Any older list is not shown beside it. */
  loadFailure: RequestFailure | null;
  /** Something done to the list failed. It is shown above the list. */
  actionError: string | null;
  onRetry: () => void;
  pendingIds: string[];
  onDismiss: (id: string) => void;
  onSnooze: (id: string) => void;
  onDismissAll: () => void;
  /** A link to a trip was followed. */
  onOpenLink: () => void;
  /** True when there are older notifications than the ones listed. */
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  const showList = !loading && !loadFailure;

  // The button that was pressed is about to be replaced, so focus goes to
  // what replaces it and stays in the panel.
  function retry() {
    bodyRef.current?.focus({ preventScroll: true });
    onRetry();
  }

  return (
    <div className="flex max-h-[70vh] w-[min(22rem,calc(100vw-2rem))] flex-col">
      <div className="flex items-center justify-between border-b border-border px-4 py-2.5">
        <h2 className="text-sm font-semibold text-foreground">Notifications</h2>

        {showList && alerts.length > 0 && (
          <button
            type="button"
            onClick={onDismissAll}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-muted-foreground transition hover:bg-muted hover:text-foreground"
          >
            <CheckCheck className="size-3" aria-hidden />
            Dismiss all
          </button>
        )}
      </div>

      <div ref={bodyRef} tabIndex={-1} className="flex min-h-0 flex-col outline-none">
      {loading && <div className="p-4"><SkeletonRows label="Loading notifications…" /></div>}

      {!loading && loadFailure && (
        <div className="overflow-y-auto p-4">
          <LoadError failure={loadFailure} title="Could not load notifications" onRetry={retry} />
        </div>
      )}

      {/* A line above the list, not a replacement: failing to load an older
          page or dismiss one must not hide what is already shown. */}
      {showList && actionError && (
        <p role="alert" className="border-b border-border px-4 py-2 text-xs text-destructive">
          {actionError}
        </p>
      )}

      {showList && alerts.length === 0 && (
        <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
          <Inbox className="size-5 text-muted-foreground" aria-hidden />
          <p className="text-xs text-muted-foreground">
            You&apos;re all caught up. Saved plans and trip reminders appear here.
          </p>
        </div>
      )}

      {showList && alerts.length > 0 && (
        <div className="overflow-y-auto">
          <ul>
            {alerts.map((alert) => (
              <AlertRow
                key={alert.id}
                alert={alert}
                weatherNote={getWeatherNote(alert)}
                onDismiss={onDismiss}
                onSnooze={onSnooze}
                onOpenLink={onOpenLink}
                pending={pendingIds.includes(alert.id)}
              />
            ))}
          </ul>

          {/* The list opens on the newest twenty. This is how the rest are
              reached; dismissing newer ones used to be the only way down. */}
          {hasMore && onLoadMore && (
            <div className="border-t border-border px-4 py-2.5 text-center">
              <button
                type="button"
                onClick={onLoadMore}
                disabled={loadingMore}
                className="rounded-md px-2 py-1 text-[11px] font-medium text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-60"
              >
                {loadingMore ? "Loading…" : "Load older notifications"}
              </button>
            </div>
          )}
        </div>
      )}
      </div>
    </div>
  );
}
