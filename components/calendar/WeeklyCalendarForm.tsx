"use client";

import { CalendarPlus } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { buttonVariants } from "@/components/ui/button";
import Chip from "@/components/ui/chip";
import { fieldClassName } from "@/components/ui/field-styles";
import { CALENDAR_DAYS, parseWeeklyTimes, type CalendarDay } from "@/lib/calendar";
import { CalendarLimits, CalendarStatus, useCalendarDownload } from "./CalendarDownload";

/**
 * Chooses the days and time for a saved trip's weekly calendar event. They go
 * in the file only: nothing is stored here.
 */
export default function WeeklyCalendarForm({ id, savedTripId, tripName, timeZone }: {
  id: string;
  savedTripId: string;
  tripName: string;
  timeZone: string;
}) {
  const [days, setDays] = useState<CalendarDay[]>([]);
  const [time, setTime] = useState("");
  const { download, pending, status, setStatus } = useCalendarDownload();
  const timeId = useId();
  const hintId = useId();

  function toggleDay(day: CalendarDay) {
    setStatus(null);
    setDays((current) => (current.includes(day) ? current.filter((item) => item !== day) : [...current, day]));
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;

    // The server checks the same way.
    const times = parseWeeklyTimes(days.join(","), time);

    if (!times.ok) {
      setStatus({ tone: "error", message: times.message });
      return;
    }

    const query = new URLSearchParams({ days: times.value.days.join(","), time: times.value.time });
    void download(`/api/saved-trips/${savedTripId}/calendar?${query}`);
  }

  return (
    <form
      id={id}
      noValidate
      onSubmit={submit}
      aria-label={`Add ${tripName} to your calendar`}
      className="mx-3 mb-3 space-y-3 rounded-xl border border-border bg-muted/40 px-4 py-3"
    >
      <fieldset>
        <legend className="mb-2 text-xs font-medium text-foreground">Repeat every week on</legend>
        <div className="flex flex-wrap gap-2">
          {CALENDAR_DAYS.map(({ code, label }) => (
            <Chip key={code} selected={days.includes(code)} className="min-h-11" buttonProps={{ onClick: () => toggleDay(code) }}>
              {label}
            </Chip>
          ))}
        </div>
      </fieldset>
      <div>
        <label htmlFor={timeId} className="mb-1 block text-xs font-medium text-foreground">Leaving at</label>
        <input
          id={timeId}
          type="time"
          value={time}
          onChange={(event) => { setStatus(null); setTime(event.target.value); }}
          aria-describedby={hintId}
          className={fieldClassName(false, "w-40 max-w-full text-base sm:text-sm")}
        />
        <p id={hintId} className="mt-1 text-xs text-muted-foreground">
          The time where the trip starts ({timeZone.replaceAll("_", " ")}). If the clocks change there, the event keeps this time.
        </p>
      </div>
      <button type="submit" aria-disabled={pending} className={buttonVariants({ size: "md", className: "aria-disabled:opacity-50" })}>
        <CalendarPlus aria-hidden="true" className="size-4" />
        Download calendar file
      </button>
      <CalendarStatus status={status} />
      <CalendarLimits className="text-xs text-muted-foreground" />
    </form>
  );
}
