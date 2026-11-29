"use client";

import { CalendarRange, ChevronDown } from "lucide-react";
import Link from "next/link";
import { useId, useState, type ReactNode } from "react";
import { buttonVariants } from "@/components/ui/button";
import EmptyState from "@/components/ui/empty-state";
import LoadError from "@/components/ui/load-error";
import Panel from "@/components/ui/panel";
import { SkeletonRows } from "@/components/ui/skeleton";
import StatusMessage from "@/components/ui/status-message";
import { COUNTRY_CONFIG, formatAmount, formatFare, type CountryCode } from "@/lib/country-config";
import { requestJson } from "@/lib/request-error";
import type { Coverage, MonthlySummary as Summary, TimeOfDay } from "@/lib/trip-insights";
import { formatTripMonth } from "@/lib/trip-time";
import { useLoad } from "@/lib/use-load";
import { cn } from "@/lib/utils";

type InsightsResponse = {
  /** The months that can be viewed, newest first. */
  months: string[];
  month: string;
  /** Null when there are too many plans to add up. */
  summary: Summary | null;
  planLimit: number;
};

const LOAD_FALLBACK = "Something went wrong while loading your monthly summary. Please try again.";
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const TIMES: Record<TimeOfDay, string> = {
  night: "Night (9 pm–5 am)",
  morning: "Morning (5 am–12 pm)",
  afternoon: "Afternoon (12–5 pm)",
  evening: "Evening (5–9 pm)",
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

// The middle of the month, so no time zone can move it to another one.
const monthName = (month: string) => formatTripMonth(`${month}-15T12:00:00Z`, "UTC");

function formatMinutes(total: number) {
  const hours = Math.floor(total / 60);
  const minutes = Math.round(total % 60);
  return [hours > 0 ? `${hours} h` : "", minutes > 0 || hours === 0 ? `${minutes} min` : ""].filter(Boolean).join(" ");
}

const formatChange = (percent: number) =>
  percent === 0 ? "no change" : `${Math.abs(percent)}% ${percent > 0 ? "more" : "less"}`;

/** Says when a total leaves plans out, so it isn't read as covering them all. */
function coverageNote({ count }: Coverage, plans: number, what: string) {
  return count < plans ? `${what} available for ${count} of ${plural(plans, "plan")}` : null;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <Panel role="region" aria-labelledby={id}>
      <h3 id={id} className="mb-3 text-sm font-semibold text-foreground">{title}</h3>
      {children}
    </Panel>
  );
}

function Stat({ label, value, note }: { label: string; value: string; note?: string | null }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-lg font-bold tabular-nums text-foreground">{value}</dd>
      {note && <dd className="text-xs text-muted-foreground">{note}</dd>}
    </div>
  );
}

/** A bar beside a number. The number says everything the bar does. */
function Bar({ value, max, highlighted = true }: { value: number; max: number; highlighted?: boolean }) {
  return (
    <span aria-hidden="true" className="block h-2 w-full overflow-hidden rounded-full bg-muted">
      <span
        className={cn("block h-full rounded-full", highlighted ? "bg-primary" : "bg-muted-foreground/60")}
        style={{ width: `${max > 0 ? Math.max(value > 0 ? 2 : 0, (value / max) * 100) : 0}%` }}
      />
    </span>
  );
}

const headClass = "pb-2 text-left text-xs font-medium text-muted-foreground";

function Rides({ summary }: { summary: Summary }) {
  const most = Math.max(0, ...summary.rides.map((ride) => ride.count));

  return (
    <Section title="Rides chosen">
      {summary.rides.length > 0 && (
        <table className="w-full text-sm">
          <caption className="sr-only">Saved plans for each ride</caption>
          <thead>
            <tr>
              <th scope="col" className={headClass}>Ride</th>
              <th scope="col" className={cn(headClass, "pl-3")}>Plans</th>
            </tr>
          </thead>
          <tbody>
            {summary.rides.map((ride) => (
              <tr key={`${ride.provider}-${ride.vehicleType}-${ride.label}`} className="border-t border-border">
                <th scope="row" className="w-2/5 py-2 text-left font-medium text-foreground">{ride.label}</th>
                <td className="py-2 pl-3">
                  <span className="mb-1 block text-xs tabular-nums text-foreground">{ride.count} ({ride.percent}%)</span>
                  <Bar value={ride.count} max={most} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {summary.unknownRides > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          The ride isn&apos;t recorded for {plural(summary.unknownRides, "plan")}, so {summary.unknownRides === 1 ? "it isn't" : "they aren't"} counted here.
        </p>
      )}
    </Section>
  );
}

function Fares({ summary }: { summary: Summary }) {
  return (
    <Section title="Estimated fares">
      <div className="space-y-4">
        {summary.fares.map((fares) => {
          const { label, currency } = COUNTRY_CONFIG[fares.country];
          return (
            <div key={fares.country}>
              <h4 className="text-xs font-medium text-muted-foreground">{label} ({currency})</h4>
              {fares.averageMid === null ? (
                <p className="mt-1 text-sm text-foreground">No fare estimates for {plural(fares.plans, "plan")}.</p>
              ) : (
                <>
                  <dl className="mt-1 grid grid-cols-2 gap-3">
                    <Stat label="Total range" value={formatFare(fares.low, fares.high, fares.country)} />
                    <Stat label="Average midpoint" value={formatAmount(fares.averageMid, fares.country)} />
                  </dl>
                  <p className="mt-1 text-xs text-muted-foreground">
                    Fares available for {fares.priced} of {plural(fares.plans, "plan")}.
                  </p>
                </>
              )}
            </div>
          );
        })}
      </div>
      {summary.fares.length > 1 && (
        <p className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">
          Different currencies are kept separate and never added together.
        </p>
      )}
    </Section>
  );
}

function Patterns({ summary }: { summary: Summary }) {
  const { topPairs, busiestWeekday, busiestTime } = summary;

  return (
    <Section title="Patterns">
      <dl className="grid gap-3 sm:grid-cols-2">
        <div>
          <dt className="text-xs text-muted-foreground">Busiest day of the week</dt>
          <dd className="mt-0.5 text-sm font-medium text-foreground">
            {busiestWeekday
              ? `${WEEKDAYS[busiestWeekday.weekday]} (${plural(busiestWeekday.count, "plan")})`
              : "No single day stands out"}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Busiest time of day</dt>
          <dd className="mt-0.5 text-sm font-medium text-foreground">
            {busiestTime
              ? `${TIMES[busiestTime.time]}, ${plural(busiestTime.count, "plan")}`
              : "No single time stands out"}
          </dd>
        </div>
      </dl>
      <h4 className="mt-4 text-xs text-muted-foreground">Most planned trips</h4>
      {topPairs.length > 0 ? (
        <ul className="mt-1 space-y-1">
          {topPairs.map((pair) => (
            <li key={`${pair.origin}>${pair.destination}`} className="text-sm text-foreground" title={`${pair.origin} → ${pair.destination}`}>
              <span className="font-medium break-words">{pair.origin.split(",")[0]} → {pair.destination.split(",")[0]}</span>
              <span className="text-xs text-muted-foreground"> · {plural(pair.count, "plan")}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-sm text-foreground">No trip was planned more than once.</p>
      )}
    </Section>
  );
}

function Comparison({ summary }: { summary: Summary }) {
  const { previousMonth, throughDay, current, previous, plansPercent, distancePercent } = summary.comparison;
  const days = throughDay === null ? "" : throughDay === 1 ? " (day 1)" : ` (days 1–${throughDay})`;
  const rows = [
    {
      label: "Saved plans",
      values: [String(current.plans), String(previous.plans)],
      percent: plansPercent,
      note: null,
    },
    {
      label: "Distance",
      values: [current, previous].map(({ plans, distance }) =>
        plans > 0 && distance.count === 0 ? "Not available" : `${distance.total} km`),
      percent: distancePercent,
      note: [
        coverageNote(current.distance, current.plans, `${monthName(summary.month)} distance`),
        coverageNote(previous.distance, previous.plans, `${monthName(previousMonth)} distance`),
      ].filter(Boolean).join(". ") || null,
    },
  ];

  return (
    <Section title={`Compared with ${monthName(previousMonth)}`}>
      <table className="w-full text-sm">
        <caption className="mb-2 text-left text-xs text-muted-foreground">
          {throughDay === null
            ? "Both months in full."
            : `This month isn't over, so both months cover the same days${days}.`}
        </caption>
        <thead>
          <tr>
            <th scope="col" className={headClass}><span className="sr-only">Measure</span></th>
            <th scope="col" className={cn(headClass, "pl-3")}>{monthName(summary.month)}</th>
            <th scope="col" className={cn(headClass, "pl-3")}>{monthName(previousMonth)}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label} className="border-t border-border align-top">
              <th scope="row" className="py-2 text-left font-medium text-foreground">{row.label}</th>
              <td className="py-2 pl-3 tabular-nums text-foreground">
                {row.values[0]}
                {row.percent !== null && <span className="block text-xs text-muted-foreground">{formatChange(row.percent)}</span>}
              </td>
              <td className="py-2 pl-3 tabular-nums text-foreground">{row.values[1]}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.map((row) => row.note && <p key={row.label} className="mt-2 text-xs text-muted-foreground">{row.note}.</p>)}
    </Section>
  );
}

function MonthByMonth({ summary }: { summary: Summary }) {
  // Most plans first, so the usual currency is the one shown to begin with.
  const counts = new Map<CountryCode, number>();
  for (const { fares } of summary.months) {
    for (const entry of fares) counts.set(entry.country, (counts.get(entry.country) ?? 0) + entry.plans);
  }
  const countries = [...counts].sort((a, b) => b[1] - a[1]).map(([country]) => country);
  const [chosen, setChosen] = useState<CountryCode | null>(null);
  const country = chosen && countries.includes(chosen) ? chosen : countries[0];
  const selectId = useId();

  if (!country) return null;

  const months = summary.months.map((entry) => ({
    ...entry,
    inCurrency: entry.fares.find((fares) => fares.country === country) ?? null,
  }));
  const mostPlans = Math.max(...months.map((entry) => entry.plans));
  const getMiddle = (entry: (typeof months)[number]) =>
    entry.inCurrency && entry.inCurrency.priced > 0 ? (entry.inCurrency.low + entry.inCurrency.high) / 2 : 0;
  const highest = Math.max(...months.map(getMiddle));

  return (
    <Section title="Month by month">
      {countries.length > 1 && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <label htmlFor={selectId} className="text-xs font-medium text-muted-foreground">Fares in</label>
          <select
            id={selectId}
            value={country}
            onChange={(event) => setChosen(event.target.value as CountryCode)}
            className="h-11 rounded-xl border border-input bg-background px-3 text-base text-foreground outline-none focus-visible:ring-3 focus-visible:ring-ring/50 sm:h-9 sm:text-sm"
          >
            {countries.map((code) => (
              <option key={code} value={code}>{COUNTRY_CONFIG[code].currency} ({COUNTRY_CONFIG[code].label})</option>
            ))}
          </select>
        </div>
      )}
      <table className="w-full table-fixed text-sm">
        <caption className="sr-only">Saved plans, and estimated fares in {COUNTRY_CONFIG[country].currency}, for each month</caption>
        <thead>
          <tr>
            <th scope="col" className={headClass}>Month</th>
            <th scope="col" className={cn(headClass, "pl-3")}>Plans</th>
            <th scope="col" className={cn(headClass, "pl-3")}>Estimated fares ({COUNTRY_CONFIG[country].currency})</th>
          </tr>
        </thead>
        <tbody>
          {months.map((entry) => {
            const selected = entry.month === summary.month;
            const fares = entry.inCurrency;
            return (
              <tr key={entry.month} className="border-t border-border align-top">
                <th scope="row" className={cn("py-2 text-left font-medium break-words", selected ? "text-primary" : "text-foreground")}>
                  {monthName(entry.month)}
                  {selected && <span className="block text-xs font-normal">Selected</span>}
                </th>
                <td className="py-2 pl-3">
                  <span className="mb-1 block text-xs tabular-nums text-foreground">{entry.plans}</span>
                  <Bar value={entry.plans} max={mostPlans} highlighted={selected} />
                </td>
                <td className="py-2 pl-3">
                  <span className="mb-1 block text-xs tabular-nums break-words text-foreground">
                    {fares && fares.priced > 0 ? formatFare(fares.low, fares.high, country) : fares ? "Not available" : "None"}
                    {fares && fares.priced > 0 && fares.priced < fares.plans && (
                      <span className="block text-muted-foreground">{fares.priced} of {plural(fares.plans, "plan")}</span>
                    )}
                  </span>
                  {fares && fares.priced > 0 && <Bar value={getMiddle(entry)} max={highest} highlighted={selected} />}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-muted-foreground">
        Fare bars use the middle of each range{countries.length > 1 ? ", for the chosen currency only. Plans count every country" : ""}.
      </p>
    </Section>
  );
}

function MonthDetails({ summary }: { summary: Summary }) {
  const { plans, distance, duration } = summary;
  const none = "Not available";

  return (
    <>
      <Section title="Overview">
        <dl className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <Stat label="Saved plans" value={String(plans)} />
          <Stat label="Total distance" value={distance.count > 0 ? `${distance.total} km` : none} note={coverageNote(distance, plans, "Distance")} />
          <Stat label="Planned time, with waits" value={duration.count > 0 ? formatMinutes(duration.total) : none} note={coverageNote(duration, plans, "Time")} />
          <Stat
            label="Average distance"
            value={distance.count > 0 ? `${Math.round((distance.total / distance.count) * 10) / 10} km` : none}
            note={distance.count > 0 && distance.count < plans ? `From ${plural(distance.count, "plan")}` : null}
          />
        </dl>
        <p className="mt-3 border-t border-border pt-3 text-xs text-muted-foreground">
          If you saved two plans for the same journey, both are counted.
        </p>
      </Section>
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <Fares summary={summary} />
        <Rides summary={summary} />
      </div>
      <Patterns summary={summary} />
    </>
  );
}

export default function MonthlySummary({ month, onMonthChange }: {
  /** From the address. Null means this month. */
  month: string | null;
  onMonthChange: (month: string | null) => void;
}) {
  const query = month ? `?month=${month}` : "";
  const { data, failure, loading, latest, retry, regionRef } = useLoad(
    query,
    (signal) => requestJson<InsightsResponse>(`/api/trip-input/insights${query}`, { signal, fallback: LOAD_FALLBACK }),
    LOAD_FALLBACK,
  );
  const summary = data?.summary ?? null;
  // The choices stay while another month loads.
  const months = latest?.months ?? [];
  const shownMonth = month ?? months[0] ?? "";
  const hasAnyPlans = summary?.months.some((entry) => entry.plans > 0) ?? false;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0 flex-1 basis-64">
          <h2 className="text-xl font-semibold text-foreground">Your planned trips</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Based on saved plans and estimated fares, not trips taken or money spent. A trip
            counts in the month it leaves, or the month you planned it if it was to leave straight away.
          </p>
        </div>
        {months.length > 0 && (
          <label className="relative inline-flex items-center">
            <span className="sr-only">Month</span>
            <select
              value={months.includes(shownMonth) ? shownMonth : ""}
              // This month needs no value, so a saved link keeps following it.
              onChange={(event) => onMonthChange(event.target.value === months[0] ? null : event.target.value)}
              className="h-11 appearance-none rounded-full border border-border bg-card py-1 pr-10 pl-4 text-base font-medium text-foreground outline-none transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 sm:text-sm"
            >
              {!months.includes(shownMonth) && <option value="" disabled>Choose a month</option>}
              {months.map((key) => <option key={key} value={key}>{monthName(key)}</option>)}
            </select>
            <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-3 size-4 text-muted-foreground" />
          </label>
        )}
      </div>

      <div ref={regionRef} tabIndex={-1} className="space-y-4 outline-none">
        {loading ? (
          <SkeletonRows label="Loading your monthly summary…" />
        ) : failure ? (
          <LoadError
            failure={failure}
            title={failure.kind === "invalid" ? "That month can't be shown" : "Could not load your monthly summary"}
            onRetry={retry}
            back={failure.kind === "invalid" ? { href: "/trip-history?view=monthly", label: "Show this month" } : undefined}
          />
        ) : data && !summary ? (
          <StatusMessage tone="info">
            You have more than {data.planLimit} saved plans in this period, which is too many to add up.
            No totals are shown, because they would leave some plans out. You can still see plans in
            the Saved plans list.
          </StatusMessage>
        ) : summary && !hasAnyPlans ? (
          <EmptyState
            icon={<CalendarRange className="size-6" />}
            title="No saved plans in these months"
            description="Choose a ride on the fares page and save it, and it will be added up here."
            action={<Link href="/" className={buttonVariants({ size: "md", className: "mt-2" })}>Plan a trip</Link>}
          />
        ) : summary ? (
          <>
            <p role="status" className="sr-only">{monthName(summary.month)}: {plural(summary.plans, "saved plan")}</p>
            {summary.plans > 0 ? (
              <MonthDetails summary={summary} />
            ) : (
              <EmptyState
                icon={<CalendarRange className="size-6" />}
                title={`No saved plans in ${monthName(summary.month)}`}
                description="Choose another month, or plan a trip."
                action={<Link href="/" className={buttonVariants({ variant: "outline", size: "md", className: "mt-2" })}>Plan a trip</Link>}
              />
            )}
            <div className="grid items-start gap-4 lg:grid-cols-2">
              <Comparison summary={summary} />
              <MonthByMonth summary={summary} />
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
