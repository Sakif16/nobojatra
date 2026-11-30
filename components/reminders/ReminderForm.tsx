"use client";

import { Bell, Pause, Play, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useServerFeatures } from "@/components/features/FeatureProvider";
import { buttonVariants } from "@/components/ui/button";
import Chip from "@/components/ui/chip";
import { fieldClassName } from "@/components/ui/field-styles";
import LoadError from "@/components/ui/load-error";
import { SkeletonRows } from "@/components/ui/skeleton";
import StatusMessage from "@/components/ui/status-message";
import { WEATHER_NOT_SET_UP_MESSAGE } from "@/lib/env";
import {
  DEFAULT_LEAD_MINUTES,
  formatMinutes,
  getNextWeeklyReminder,
  getRunAt,
  getUsableLeads,
  LEAD_MINUTES,
  parseWeeklyChoice,
  type LeadMinutes,
  type ReminderKind,
  type ReminderView,
} from "@/lib/reminder-schedule";
import { requestJson, toRequestFailure } from "@/lib/request-error";
import { formatTripDateTime } from "@/lib/trip-time";
import { useReminders } from "./RemindersProvider";

const SAVE_FALLBACK = "Could not save this reminder. Please try again.";
const DELETE_FALLBACK = "Could not delete this reminder. Please try again.";
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export type ReminderTarget = {
  kind: ReminderKind;
  targetId: string;
  tripName: string;
  /** Where the trip starts. */
  timeZone: string;
  /** Null for a saved trip. */
  departureAt: string | null;
};

/** The time now, kept up to date. Null until the page has loaded. */
function useNow() {
  const [now, setNow] = useState<Date | null>(null);

  useEffect(() => {
    const update = () => setNow(new Date());
    const initial = window.setTimeout(update, 0);
    const timer = window.setInterval(update, 15_000);
    return () => { window.clearTimeout(initial); window.clearInterval(timer); };
  }, []);

  return now;
}

/** "Reminder: Mon, Nov 30, 8:00 AM GMT+6". Nothing if the trip has none. */
export function ReminderSummary({ kind, targetId, timeZone }: Pick<ReminderTarget, "kind" | "targetId" | "timeZone">) {
  const reminder = useReminders().getReminder(kind, targetId);
  if (!reminder) return null;

  if (reminder.enabled && reminder.nextRunAt) {
    return <>Reminder: {formatTripDateTime(reminder.nextRunAt, timeZone, { year: false })}</>;
  }
  return <>{reminder.completedAt ? "Reminder finished" : "Reminder paused"}</>;
}

/**
 * Turns on, changes, pauses or deletes one trip's reminder.
 *
 * The next reminder is shown before it is saved, worked out by the same code
 * the server uses. Only the choices are sent, and the server works it out
 * again for itself.
 */
export default function ReminderForm({ id, ...target }: ReminderTarget & { id: string }) {
  const { ready, failure, reload, getReminder } = useReminders();
  const reminder = getReminder(target.kind, target.targetId);
  const panelRef = useRef<HTMLDivElement>(null);

  return (
    <div
      ref={panelRef}
      id={id}
      role="group"
      aria-label={`Reminder for ${target.tripName}`}
      tabIndex={-1}
      className="rounded-xl border border-border bg-muted/40 px-4 py-3 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      {ready ? (
        // Whichever button was pressed may be gone afterwards, so focus
        // moves to the panel.
        <Fields {...target} reminder={reminder} focusPanel={() => panelRef.current?.focus({ preventScroll: true })} />
      ) : failure ? (
        <LoadError
          failure={failure}
          title="Could not load your reminders"
          onRetry={() => { panelRef.current?.focus({ preventScroll: true }); reload(); }}
        />
      ) : (
        <SkeletonRows label="Loading your reminders…" />
      )}
    </div>
  );
}

function Fields({ kind, targetId, timeZone, departureAt, reminder, focusPanel }: ReminderTarget & {
  reminder: ReminderView | null;
  focusPanel: () => void;
}) {
  const { setReminder } = useReminders();
  const { weather: weatherAvailable } = useServerFeatures();
  const now = useNow();
  const [days, setDays] = useState<number[]>(reminder?.weekly?.days ?? []);
  const [time, setTime] = useState(reminder?.weekly?.time ?? "");
  const [chosenLead, setChosenLead] = useState<LeadMinutes | null>(reminder?.leadMinutes ?? null);
  const [weatherNote, setWeatherNote] = useState(reminder?.weatherNote ?? false);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState<{ tone: "success" | "error"; message: string } | null>(null);
  const timeId = useId();
  const leadId = useId();
  const hintId = useId();
  const weatherHintId = useId();

  const departure = departureAt ? new Date(departureAt) : null;
  const usable: readonly LeadMinutes[] = departure && now ? getUsableLeads(departure, now) : LEAD_MINUTES;
  const tooLate = departure !== null && usable.length === 0;
  // Until something is chosen: the usual lead time, or the longest that still works.
  const lead = chosenLead ?? (usable.includes(DEFAULT_LEAD_MINUTES) ? DEFAULT_LEAD_MINUTES : (usable.at(-1) ?? DEFAULT_LEAD_MINUTES));
  const choice = kind === "saved" ? parseWeeklyChoice(days, time) : null;

  let nextDeparture: Date | null = null;
  if (now && departure) nextDeparture = usable.includes(lead) ? departure : null;
  else if (now && choice?.ok) nextDeparture = getNextWeeklyReminder({ ...choice.value, timeZone }, lead, now);

  const paused = reminder !== null && !reminder.enabled && !reminder.completedAt;

  function change(update: () => void) {
    setStatus(null);
    update();
  }

  async function send(method: "POST" | "PATCH" | "DELETE", body: Record<string, unknown> | null, done: string) {
    if (pending) return;
    const fallback = method === "DELETE" ? DELETE_FALLBACK : SAVE_FALLBACK;

    setPending(true);
    setStatus(null);

    try {
      const result = await requestJson<{ reminder?: ReminderView }>(
        method === "POST" ? "/api/reminders" : `/api/reminders/${reminder?.id}`,
        {
          method,
          fallback,
          ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
        },
      );

      setReminder(kind, targetId, result.reminder ?? null);
      setStatus({ tone: "success", message: done });
      if (method === "DELETE") focusPanel();
    } catch (error) {
      setStatus({ tone: "error", message: toRequestFailure(error, fallback).message });
    } finally {
      setPending(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();

    if (choice && !choice.ok) {
      setStatus({ tone: "error", message: choice.message });
      return;
    }

    const choices = { leadMinutes: lead, weatherNote, ...(choice?.ok ? choice.value : {}) };

    if (!reminder) void send("POST", { kind, targetId, ...choices }, "Reminder saved.");
    // Saving a paused reminder keeps it paused. A finished one starts again.
    else void send(
      "PATCH",
      { ...choices, enabled: !paused, expectedRevision: reminder.revision },
      paused ? "Changes saved. The reminder is still paused." : "Reminder saved.",
    );
  }

  return (
    <form noValidate onSubmit={save} className="space-y-3">
      {reminder && (
        <p className="text-sm font-medium text-foreground">
          <ReminderSummary kind={kind} targetId={targetId} timeZone={timeZone} />
        </p>
      )}

      {kind === "saved" && (
        <>
          <fieldset>
            <legend className="mb-2 text-xs font-medium text-foreground">Days you leave</legend>
            <div className="flex flex-wrap gap-2">
              {DAY_NAMES.map((name, day) => (
                <Chip
                  key={name}
                  selected={days.includes(day)}
                  className="min-h-11"
                  buttonProps={{ onClick: () => change(() => setDays((current) => current.includes(day) ? current.filter((item) => item !== day) : [...current, day])) }}
                >
                  {name}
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
              onChange={(event) => change(() => setTime(event.target.value))}
              aria-describedby={hintId}
              className={fieldClassName(false, "w-40 max-w-full text-base sm:text-sm")}
            />
            <p id={hintId} className="mt-1 text-xs text-muted-foreground">
              The time where the trip starts ({timeZone.replaceAll("_", " ")}).
            </p>
          </div>
        </>
      )}

      <div>
        <label htmlFor={leadId} className="mb-1 block text-xs font-medium text-foreground">Remind me</label>
        <select
          id={leadId}
          value={lead}
          disabled={tooLate}
          onChange={(event) => change(() => setChosenLead(Number(event.target.value) as LeadMinutes))}
          className={fieldClassName(false, "w-auto max-w-full py-2.5 pr-8 text-base sm:text-sm min-h-11")}
        >
          {LEAD_MINUTES.map((minutes) => (
            <option key={minutes} value={minutes} disabled={!usable.includes(minutes)}>
              {formatMinutes(minutes)} before{usable.includes(minutes) ? "" : " (too late)"}
            </option>
          ))}
        </select>
      </div>

      <div>
        <label className="flex min-h-11 w-fit cursor-pointer items-center gap-3 text-sm font-medium text-foreground has-disabled:cursor-not-allowed has-disabled:opacity-60">
          <input
            type="checkbox"
            checked={weatherNote}
            // Where weather isn't set up, it can still be turned off.
            disabled={!weatherAvailable && !weatherNote}
            onChange={(event) => change(() => setWeatherNote(event.target.checked))}
            aria-describedby={weatherHintId}
            className="size-5 shrink-0 accent-primary outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          />
          Add a weather note
        </label>
        <p id={weatherHintId} className="text-xs text-muted-foreground">
          {weatherAvailable
            ? "Checked once, after the reminder appears. It mentions rain or snow, strong wind and low visibility near your start. No note doesn't mean good weather: the check can fail or reach its daily limit."
            : WEATHER_NOT_SET_UP_MESSAGE}
        </p>
      </div>

      <p className="text-xs text-foreground">
        {tooLate
          ? "This trip leaves too soon for a reminder."
          : nextDeparture
            ? <>{paused ? "If you resume it, the next reminder is" : "Next reminder:"} <strong>{formatTripDateTime(getRunAt(nextDeparture, lead), timeZone)}</strong>, for leaving at {formatTripDateTime(nextDeparture, timeZone, { weekday: false, year: false })}.</>
            : departure
              ? now ? "It's too late for that reminder. Choose a shorter time." : "Working out the next reminder…"
              : "Choose the days and time to see the next reminder."}
      </p>

      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={tooLate} aria-disabled={pending} className={buttonVariants({ size: "md", className: "aria-disabled:opacity-50" })}>
          <Bell aria-hidden="true" className="size-4" />
          {reminder ? "Save changes" : "Save reminder"}
        </button>
        {reminder && !reminder.completedAt && (
          <button
            type="button"
            aria-disabled={pending}
            onClick={() => void send(
              "PATCH",
              { enabled: paused, expectedRevision: reminder.revision },
              paused ? "Reminder resumed." : "Reminder paused.",
            )}
            className={buttonVariants({ variant: "outline", size: "md", className: "aria-disabled:opacity-50" })}
          >
            {paused ? <Play aria-hidden="true" className="size-4" /> : <Pause aria-hidden="true" className="size-4" />}
            {paused ? "Resume" : "Pause"}
          </button>
        )}
        {reminder && (
          <button
            type="button"
            aria-disabled={pending}
            onClick={() => void send("DELETE", null, "Reminder deleted.")}
            className={buttonVariants({ variant: "destructive", size: "md", className: "aria-disabled:opacity-50" })}
          >
            <Trash2 aria-hidden="true" className="size-4" />
            Delete reminder
          </button>
        )}
      </div>

      {status && <StatusMessage tone={status.tone} size="sm">{status.message}</StatusMessage>}

      <p className="text-xs text-muted-foreground">
        Shown in NoboJatra when it&apos;s open. You won&apos;t see it in time if NoboJatra is closed or
        in a background tab. To be reminded then, use Add to calendar.
      </p>
    </form>
  );
}
