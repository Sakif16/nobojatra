"use client";

import { CalendarPlus } from "lucide-react";
import { useState, type ReactNode } from "react";
import { buttonVariants } from "@/components/ui/button";
import StatusMessage from "@/components/ui/status-message";
import { ALARM_MINUTES, CALENDAR_CONTENT_TYPE, CALENDAR_FILE_NAME } from "@/lib/calendar";
import { checkFile, toRequestFailure } from "@/lib/request-error";

const FALLBACK = "Could not make the calendar file. Please try again.";

type Status = { tone: "success" | "error"; message: string };

/** What a calendar file can't do. Shown wherever one is offered. */
export function CalendarLimits({ className }: { className?: string }) {
  return (
    <p className={className}>
      The calendar file asks for an alert {ALARM_MINUTES} minutes before, but some calendar apps
      ignore it. Changing or deleting the trip in NoboJatra doesn&apos;t change the calendar event.
      If you add a trip again, your calendar may update the event or add a second one.
    </p>
  );
}

/**
 * Downloads a calendar file, and says so if it can't.
 *
 * The file is asked for first, because a page isn't told when a download
 * fails. The browser then downloads it from the server itself, rather than
 * from a copy made here, so a phone sees it as a calendar file.
 */
export function useCalendarDownload() {
  const [status, setStatus] = useState<Status | null>(null);
  const [pending, setPending] = useState(false);

  async function download(url: string) {
    setPending(true);
    setStatus(null);

    try {
      await checkFile(url, { type: CALENDAR_CONTENT_TYPE, fallback: FALLBACK });

      const link = document.createElement("a");
      link.href = url;
      link.download = CALENDAR_FILE_NAME;
      link.click();
      setStatus({ tone: "success", message: "Your calendar file is downloading. Open it to add the trip to your calendar." });
    } catch (error) {
      setStatus({ tone: "error", message: toRequestFailure(error, FALLBACK).message });
    } finally {
      setPending(false);
    }
  }

  return { download, pending, status, setStatus };
}

export function CalendarStatus({ status, className }: { status: Status | null; className?: string }) {
  return status && <StatusMessage tone={status.tone} size="sm" className={className}>{status.message}</StatusMessage>;
}

/**
 * Adds one scheduled trip to a calendar. `children` are the buttons beside it,
 * so the message can go under all of them.
 */
export function AddToCalendarButton({ tripHistoryId, tripName, children }: {
  tripHistoryId: string;
  tripName: string;
  children?: ReactNode;
}) {
  const { download, pending, status } = useCalendarDownload();

  return (
    <div className="flex flex-col gap-2 lg:shrink-0">
      <div className="flex flex-wrap gap-2">
        {children}
        <button
          type="button"
          aria-label={`Add to calendar: ${tripName}`}
          // Not `disabled`, which would drop keyboard focus during the download.
          aria-disabled={pending}
          onClick={() => { if (!pending) void download(`/api/trip-input/history/${tripHistoryId}/calendar`); }}
          className={buttonVariants({ variant: "outline", size: "md", className: "aria-disabled:opacity-50" })}
        >
          <CalendarPlus aria-hidden="true" className="size-4" />
          Add to calendar
        </button>
      </div>
      {/* As wide as the buttons, and never wider, so they don't move. */}
      <CalendarStatus status={status} className="w-0 min-w-full" />
    </div>
  );
}
