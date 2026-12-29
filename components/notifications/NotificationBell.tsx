"use client";

import { Popover } from "@base-ui/react/popover";
import {
  AlertTriangle,
  Bell,
  BellRing,
  CloudRain,
  X,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import NotificationCenter from "./NotificationCenter";
import type { AlertView } from "./types";
import { readJson } from "@/lib/read-json";
import { REMINDERS_REFRESH_EVENT } from "@/lib/reminder-schedule";
import { requestJson, toRequestFailure, type RequestFailure } from "@/lib/request-error";
import Panel from "@/components/ui/panel";

/**
 * Bell + unread badge + notification panel.
 *
 * The badge polls /api/alerts/count, which is deliberately the cheapest route
 * in the module — one indexed count. The full list is only fetched when the
 * panel is actually opened, so a user who never opens it costs one small query
 * a minute and nothing else.
 */

const LOAD_FALLBACK = "Could not load notifications. Please try again.";
const POLL_INTERVAL_MS = 60_000;
const FOCUS_POLL_GAP_MS = 15_000;
// A saved plan's notification is written just after the save is answered.
const SAVED_NOTIFICATION_DELAY_MS = 1_000;
const NOTIFICATIONS_REFRESH_EVENT = "notifications:refresh";
const TOAST_DURATION_MS = 5_500;
const TOAST_RECENT_WINDOW_MS = 90_000;

type CountResponse = {
  success: boolean;
  unreadCount?: number;
  latestId?: string | null;
  /** How many reminders this check sent. */
  delivered?: number;
};
type ListResponse = {
  alerts?: AlertView[];
  hasMore?: boolean;
  nextCursor?: string | null;
  unreadCount?: number;
};
type MutationResponse = { unreadCount?: number };
type WeatherResponse = { alert?: AlertView };

type LoadAlertsOptions = {
  silent?: boolean;
  surfaceLatest?: boolean;
};

const TOAST_SEVERITY_STYLES = {
  info: "border-primary/30 bg-popover text-popover-foreground",
  warning: "border-primary/50 bg-popover text-popover-foreground shadow-[0_0_28px_color-mix(in_oklch,var(--primary),transparent_72%)]",
  critical: "border-destructive/50 bg-popover text-popover-foreground shadow-[0_0_28px_color-mix(in_oklch,var(--destructive),transparent_76%)]",
} as const;

function isRecentAlert(alert: AlertView) {
  return Date.now() - new Date(alert.createdAt).getTime() <= TOAST_RECENT_WINDOW_MS;
}

function ToastIcon({ alert }: { alert: AlertView }) {
  const className = "mt-0.5 size-4 shrink-0 text-primary";

  if (alert.severity === "critical") {
    return <AlertTriangle className={className} aria-hidden />;
  }

  return <BellRing className={className} aria-hidden />;
}

function NotificationToast({
  alert,
  weatherNote,
  onClose,
}: {
  alert: AlertView;
  weatherNote: string | null;
  onClose: (id: string) => void;
}) {
  return (
    <div
      role="status"
      className={cn(
        "pointer-events-auto flex w-full max-w-sm gap-3 rounded-xl border px-4 py-3 shadow-lg motion-safe:animate-[notification-toast-in_220ms_ease-out]",
        TOAST_SEVERITY_STYLES[alert.severity],
      )}
    >
      <ToastIcon alert={alert} />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-foreground">{alert.title}</p>
        {/* A reminder's departure time must not be cut off. */}
        <p className={cn("mt-0.5 text-xs text-muted-foreground", !alert.href && "line-clamp-2")}>
          {alert.message}
        </p>
        {weatherNote && (
          <p className="mt-1 flex items-start gap-1.5 text-xs text-foreground">
            <CloudRain className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden />
            <span>{weatherNote}</span>
          </p>
        )}
        {alert.href && (
          <Link
            href={alert.href}
            onClick={() => onClose(alert.id)}
            className="mt-1.5 inline-block text-xs font-medium text-primary underline-offset-4 hover:underline"
          >
            View trip
          </Link>
        )}
      </div>
      <button
        type="button"
        aria-label="Hide notification"
        onClick={() => onClose(alert.id)}
        className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </div>
  );
}

export default function NotificationBell() {
  const [open, setOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [alerts, setAlerts] = useState<AlertView[]>([]);
  const [toasts, setToasts] = useState<AlertView[]>([]);
  // Kept apart from the lists, so a list that was already on its way when a
  // note arrived can't remove it.
  const [weatherNotes, setWeatherNotes] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  // A failed load and a failed action are separate: one offers to load again,
  // the other leaves the list as it is.
  const [loadFailure, setLoadFailure] = useState<RequestFailure | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const loadSequenceRef = useRef(0);
  const [pendingIds, setPendingIds] = useState<string[]>([]);
  // Where the loaded list ends, so "Load older" can ask for what comes next.
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  // Set when the session has gone away, so a logged-out tab stops polling
  // instead of hammering a route that will only ever return 401.
  const stoppedRef = useRef(false);
  const unreadCountRef = useRef(0);
  // The newest notification the last poll saw. Compared with the next poll's,
  // it says the list changed even when the count did not.
  const latestIdRef = useRef<string | null>(null);
  const countInitializedRef = useRef(false);
  const surfacedAlertIdsRef = useRef<Set<string>>(new Set());
  const weatherAskedRef = useRef<Set<string>>(new Set());
  const toastTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  const setUnreadCountValue = useCallback((count: number) => {
    unreadCountRef.current = count;
    setUnreadCount(count);
  }, []);

  const removeToast = useCallback((alertId: string) => {
    setToasts((current) => current.filter((alert) => alert.id !== alertId));
  }, []);

  const showToast = useCallback(
    (alert: AlertView) => {
      if (surfacedAlertIdsRef.current.has(alert.id)) return;

      surfacedAlertIdsRef.current.add(alert.id);
      setToasts((current) => [alert, ...current.filter((item) => item.id !== alert.id)].slice(0, 3));

      const timer = setTimeout(() => removeToast(alert.id), TOAST_DURATION_MS);
      toastTimersRef.current.push(timer);
    },
    [removeToast],
  );

  /**
   * Asks for a reminder's weather check, once it is on its way to the screen.
   * Nothing waits for it, and if it fails the reminder just has no note. The
   * server makes sure each reminder has one check, whatever any tab asks.
   */
  const addWeather = useCallback(async (alert: AlertView) => {
    if (!alert.weatherPending || weatherAskedRef.current.has(alert.id)) return;
    weatherAskedRef.current.add(alert.id);

    try {
      const { alert: checked } = await requestJson<WeatherResponse>(`/api/alerts/${alert.id}/weather`, {
        method: "POST",
        fallback: "Could not check the weather.",
      });
      const note = checked?.weatherNote;
      if (note) setWeatherNotes((current) => ({ ...current, [alert.id]: note }));
    } catch {
      // It is an extra. The reminder is already there.
    }
  }, []);

  const getWeatherNote = (alert: AlertView) => alert.weatherNote ?? weatherNotes[alert.id] ?? null;

  const loadAlerts = useCallback(
    async ({ silent = false, surfaceLatest = false }: LoadAlertsOptions = {}) => {
      // Opening the panel again, or retrying, replaces a load still on its way.
      const sequence = silent ? loadSequenceRef.current : ++loadSequenceRef.current;

      if (!silent) {
        setLoading(true);
        setLoadFailure(null);
        setActionError(null);
      }

      try {
        const payload = await requestJson<ListResponse>("/api/alerts", { fallback: LOAD_FALLBACK });
        if (sequence !== loadSequenceRef.current) return;
        setLoadFailure(null);

        const nextAlerts = payload.alerts ?? [];
        // A background refresh replaces the first page and keeps any older
        // rows already loaded below it, so the list does not snap shut while
        // someone is reading further down. Opening the panel starts afresh.
        setAlerts((current) => {
          if (!silent) return nextAlerts;

          const refreshed = new Set(nextAlerts.map((alert) => alert.id));
          const oldestRefreshed = nextAlerts[nextAlerts.length - 1];
          const older = oldestRefreshed
            ? current.filter(
                (alert) =>
                  !refreshed.has(alert.id) && alert.createdAt <= oldestRefreshed.createdAt,
              )
            : [];

          return [...nextAlerts, ...older];
        });
        setNextCursor((current) =>
          silent && current !== null ? current : (payload.nextCursor ?? null),
        );
        if (typeof payload.unreadCount === "number") {
          setUnreadCountValue(payload.unreadCount);
        }

        if (surfaceLatest) {
          const newest = nextAlerts.find(
            (alert) => !surfacedAlertIdsRef.current.has(alert.id) && isRecentAlert(alert),
          );
          if (newest) showToast(newest);
        }

        for (const alert of nextAlerts) void addWeather(alert);
      } catch (err) {
        if (!silent && sequence === loadSequenceRef.current) {
          setLoadFailure(toRequestFailure(err, LOAD_FALLBACK));
        }
      } finally {
        if (!silent && sequence === loadSequenceRef.current) setLoading(false);
      }
    },
    [addWeather, setUnreadCountValue, showToast],
  );

  const refreshCount = useCallback(async () => {
    if (stoppedRef.current) return;

    try {
      const response = await fetch("/api/alerts/count");

      if (response.status === 401) {
        stoppedRef.current = true;
        setUnreadCountValue(0);
        return;
      }

      const payload = await readJson<CountResponse>(response);

      if (payload.success && typeof payload.unreadCount === "number") {
        const previousCount = unreadCountRef.current;
        const previousLatestId = latestIdRef.current;
        const latestId = payload.latestId ?? null;

        setUnreadCountValue(payload.unreadCount);
        latestIdRef.current = latestId;

        const delivered = (payload.delivered ?? 0) > 0;
        // A page showing reminders now has an old one.
        if (delivered) window.dispatchEvent(new Event(REMINDERS_REFRESH_EVENT));

        if (!countInitializedRef.current) {
          countInitializedRef.current = true;
          // There is nothing to compare the first check with, but a reminder
          // it sent is new, and may be for a trip that leaves in minutes.
          if (delivered) void loadAlerts({ silent: true, surfaceLatest: true });
          return;
        }

        // Reload whenever what is showing has changed, not only when the count
        // went up: one arriving while another was dismissed in a different tab
        // leaves the number alone, and a dismissal elsewhere lowers it. A toast
        // is only for something new.
        const hasNewest = latestId !== null && latestId !== previousLatestId;

        if (hasNewest || payload.unreadCount !== previousCount) {
          void loadAlerts({ silent: true, surfaceLatest: hasNewest });
        }
      }
    } catch {
      // A failed poll is not worth surfacing — the next one is a minute away.
    }
  }, [loadAlerts, setUnreadCountValue]);

  useEffect(() => {
    let lastPolledAt = 0;
    const poll = () => {
      lastPolledAt = Date.now();
      void refreshCount();
    };
    // Coming back to the window checks at once, unless one has only just run.
    const pollOnFocus = () => {
      if (Date.now() - lastPolledAt >= FOCUS_POLL_GAP_MS) poll();
    };
    let surfacing: ReturnType<typeof setTimeout> | undefined;
    const surfaceLatest = () => {
      clearTimeout(surfacing);
      surfacing = setTimeout(
        () => void loadAlerts({ silent: true, surfaceLatest: true }),
        SAVED_NOTIFICATION_DELAY_MS,
      );
    };

    // The first poll is scheduled rather than run inline: every state update
    // then originates from a timer or an event, which keeps the effect body
    // free of synchronous setState and its cascading re-render.
    const initial = setTimeout(poll, 0);

    const interval = setInterval(() => {
      // No point polling a tab nobody is looking at.
      if (document.visibilityState === "visible") poll();
    }, POLL_INTERVAL_MS);

    window.addEventListener(NOTIFICATIONS_REFRESH_EVENT, surfaceLatest);
    window.addEventListener("focus", pollOnFocus);

    return () => {
      clearTimeout(initial);
      clearTimeout(surfacing);
      clearInterval(interval);
      window.removeEventListener(NOTIFICATIONS_REFRESH_EVENT, surfaceLatest);
      window.removeEventListener("focus", pollOnFocus);
    };
  }, [loadAlerts, refreshCount]);

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      timers.forEach((timer) => clearTimeout(timer));
    };
  }, []);

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (!nextOpen) return;

    // The panel lists them, and they would cover it.
    setToasts([]);
    void loadAlerts();
  }

  /** Fetches the page after the one already shown and adds it to the list. */
  async function loadOlder() {
    if (!nextCursor || loadingMore) return;

    setLoadingMore(true);
    setActionError(null);

    try {
      const payload = await requestJson<ListResponse>(
        `/api/alerts?before=${encodeURIComponent(nextCursor)}`,
        { fallback: "Could not load older notifications." },
      );

      setAlerts((current) => {
        const known = new Set(current.map((alert) => alert.id));
        return [...current, ...(payload.alerts ?? []).filter((alert) => !known.has(alert.id))];
      });
      setNextCursor(payload.nextCursor ?? null);
    } catch (err) {
      setActionError(toRequestFailure(err, "Could not load older notifications.").message);
    } finally {
      setLoadingMore(false);
    }
  }

  /**
   * Dismiss and snooze differ only in the action they send, and both remove the
   * alert from the panel — a snoozed alert is hidden until it re-surfaces, so
   * leaving it on screen would misrepresent what just happened. It goes at
   * once, while it is pending, and comes back if the server refuses.
   */
  async function mutateAlert(alertId: string, action: "read" | "snooze") {
    setPendingIds((ids) => [...ids, alertId]);
    setActionError(null);

    try {
      const payload = await requestJson<MutationResponse>(`/api/alerts/${alertId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
        fallback: "Could not update this notification.",
      });

      setAlerts((current) => current.filter((alert) => alert.id !== alertId));
      removeToast(alertId);
      if (typeof payload.unreadCount === "number") setUnreadCountValue(payload.unreadCount);
    } catch (err) {
      setActionError(toRequestFailure(err, "Could not update this notification.").message);
    } finally {
      setPendingIds((ids) => ids.filter((id) => id !== alertId));
    }
  }

  async function dismissAll() {
    setActionError(null);

    try {
      const payload = await requestJson<MutationResponse>("/api/alerts/read-all", {
        method: "POST",
        fallback: "Could not dismiss notifications.",
      });

      setAlerts([]);
      setNextCursor(null);
      setToasts([]);
      if (typeof payload.unreadCount === "number") setUnreadCountValue(payload.unreadCount);
    } catch (err) {
      setActionError(toRequestFailure(err, "Could not dismiss notifications.").message);
    }
  }

  // One being dismissed or snoozed is already gone, as far as the user can tell.
  const shownAlerts = alerts.filter((alert) => !pendingIds.includes(alert.id));
  const shownCount = Math.max(0, unreadCount - (alerts.length - shownAlerts.length));
  const badgeLabel = shownCount > 99 ? "99+" : String(shownCount);

  return (
    <>
      {toasts.length > 0 && (
        <div
          aria-live="polite"
          className="pointer-events-none fixed top-24 right-4 z-[70] flex w-[calc(100vw-2rem)] max-w-sm flex-col gap-2 sm:right-6"
        >
          {toasts.map((alert) => (
            <NotificationToast key={alert.id} alert={alert} weatherNote={getWeatherNote(alert)} onClose={removeToast} />
          ))}
        </div>
      )}

      <Popover.Root open={open} onOpenChange={handleOpenChange}>
        <Popover.Trigger
          aria-label={
            shownCount > 0
              ? `Notifications, ${shownCount} unread`
              : "Notifications"
          }
          className="relative inline-flex size-11 shrink-0 items-center justify-center rounded-full border border-border bg-background text-foreground transition hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none lg:size-10"
        >
          <Bell className="size-4" aria-hidden />

          {shownCount > 0 && (
            <span
              aria-hidden
              className="absolute -top-1.5 -right-1.5 inline-flex min-w-4.5 items-center justify-center rounded-full bg-destructive px-1 text-xs font-semibold text-white tabular-nums"
            >
              {badgeLabel}
            </span>
          )}
        </Popover.Trigger>

        <Popover.Portal>
          <Popover.Positioner side="bottom" align="end" sideOffset={8}>
            <Popover.Popup className="z-50 origin-top-right shadow-lg outline-none transition-[opacity,transform] duration-200 ease-out data-[ending-style]:translate-y-1 data-[ending-style]:scale-95 data-[ending-style]:opacity-0 data-[starting-style]:translate-y-1 data-[starting-style]:scale-95 data-[starting-style]:opacity-0">
              <Panel padding="none" className="overflow-hidden bg-popover text-popover-foreground">
              <NotificationCenter
                alerts={shownAlerts}
                getWeatherNote={getWeatherNote}
                loading={loading}
                loadFailure={loadFailure}
                actionError={actionError}
                onRetry={() => void loadAlerts()}
                onDismiss={(id) => void mutateAlert(id, "read")}
                onSnooze={(id) => void mutateAlert(id, "snooze")}
                onDismissAll={() => void dismissAll()}
                onOpenLink={() => setOpen(false)}
                hasMore={nextCursor !== null}
                loadingMore={loadingMore}
                onLoadMore={() => void loadOlder()}
              />
              </Panel>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </>
  );
}
