"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ArrowRight, BookmarkPlus, Check, MapPin, RefreshCw } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import Chip from "@/components/ui/chip";
import Pill from "@/components/ui/pill";
import { readJson } from "@/lib/read-json";
import { getErrorMessage } from "@/lib/request-error";
import { DEFAULT_STOP_DWELL_MINUTES } from "@/lib/trip-input";
import { cn } from "@/lib/utils";
import type { AccountDetailsCard, PlaceChoiceCard, QuestionCard, ResolvedPlace, RideSummary, TripCard, TripComparison } from "@/lib/assistant/types";

/**
 * The assistant's answers, drawn by the app rather than written by the model.
 * Every save happens here, on a button the user presses — the model has no
 * way to save anything.
 */

const shortName = (label: string) => label.split(",")[0]?.trim() || label;
const sameName = (query: string, label: string) =>
  shortName(label).toLowerCase().replace(/['’`.\-]/g, "") === query.trim().toLowerCase().replace(/['’`.\-]/g, "");

type PickPlace = (query: string, place: ResolvedPlace) => void;

function WriteAnswer({ onWrite }: { onWrite: () => void }) {
  return <button type="button" onClick={onWrite} className="mt-1 min-h-11 rounded-md px-2 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">Type another answer</button>;
}

export function AccountDetails({ card }: { card: AccountDetailsCard }) {
  return (
    <div className="rounded-xl border border-border bg-background/50 p-3">
      <h3 className="text-sm font-medium text-foreground">{card.title}</h3>
      <dl className="mt-2 space-y-2 text-sm">
        {card.fields.map(({ label, value }, index) => (
          <div key={index}>
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="wrap-break-word text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export function QuestionChoices({ card, onAnswer, onWrite, disabled }: {
  card: QuestionCard;
  onAnswer: (answer: string) => void;
  onWrite: () => void;
  disabled: boolean;
}) {
  return (
    <fieldset disabled={disabled} className="min-w-0 rounded-xl border border-border bg-background/50 px-3 pt-1.5 pb-3">
      <legend className="max-w-full px-1 text-sm font-medium wrap-break-word text-foreground">{card.question}</legend>
      <div className="flex flex-wrap gap-1.5">
        {card.options.map((answer) => (
          <button key={answer} type="button" onClick={() => onAnswer(answer)} className="min-h-11 max-w-full rounded-lg border border-primary/40 px-3 py-2 text-left text-xs wrap-break-word text-primary hover:bg-primary/10 focus-visible:outline-2 focus-visible:outline-ring disabled:border-border disabled:text-muted-foreground">
            {answer}
          </button>
        ))}
      </div>
      {!disabled && <WriteAnswer onWrite={onWrite} />}
    </fieldset>
  );
}

export function PlaceChoice({ card, onPick, onWrite, disabled }: { card: PlaceChoiceCard; onPick: PickPlace; onWrite: () => void; disabled: boolean }) {
  return (
    <fieldset disabled={disabled} className="min-w-0 rounded-xl border border-border bg-background/50 px-3 pt-1.5 pb-2">
      <legend className="max-w-full px-1 text-sm font-medium wrap-break-word text-foreground">{card.question ?? `Which “${card.query}” do you mean?`}</legend>
      <div className="flex flex-col gap-1.5">
        {card.options.map((option) => (
          <button
            key={`${option.lat},${option.lng}`}
            type="button"
            onClick={() => onPick(card.query, option)}
            className="flex min-h-11 items-start gap-2 rounded-lg border border-border px-2.5 py-2 text-left text-xs text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
          >
            <MapPin className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden />
            <span className="min-w-0">
              <span className="block font-medium">{shortName(option.label)}</span>
              {option.label.includes(",") && <span className="block truncate text-muted-foreground" title={option.label}>{option.label.slice(option.label.indexOf(",") + 1).trim()}</span>}
            </span>
          </button>
        ))}
      </div>
      {!disabled && <WriteAnswer onWrite={onWrite} />}
    </fieldset>
  );
}

type SaveState = { status: "idle" | "saving" | "saved" | "error"; message?: string; href?: string };

function RideRow({ ride, card, onNavigate }: { ride: RideSummary; card: TripCard; onNavigate: () => void }) {
  const router = useRouter();
  const [save, setSave] = useState<SaveState>({ status: "idle" });

  async function savePlan() {
    setSave({ status: "saving" });
    try {
      const response = await fetch("/api/trip-input/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tripHistoryId: card.tripHistoryId, routeId: card.routeId, provider: ride.provider, vehicleType: ride.vehicleType }),
      });
      const data = await readJson<{ success?: boolean; message?: string; tripHistoryId?: string }>(response);
      if (!response.ok || !data.success) throw new Error(data.message ?? "Could not save this plan.");
      window.dispatchEvent(new Event("notifications:refresh"));
      router.refresh();
      setSave({ status: "saved", href: `/trip-summary?tripHistoryId=${data.tripHistoryId ?? card.tripHistoryId}` });
    } catch (error) {
      setSave({ status: "error", message: getErrorMessage(error, "Could not save this plan.") });
    }
  }

  return (
    <li className="rounded-lg px-2 py-2 hover:bg-muted/50">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">{ride.displayName}</p>
          {ride.tags.length > 0 && <p className="mt-1 flex flex-wrap gap-1">{ride.tags.map((tag) => <Pill key={tag} className="bg-primary/10 text-xs text-primary">{tag}</Pill>)}</p>}
        </div>
        <div className="shrink-0 text-right">
          <p className="text-sm font-semibold tabular-nums text-foreground">{ride.fareText}</p>
          {ride.sourceLabel && <p className="text-xs text-muted-foreground">{ride.sourceLabel}</p>}
        </div>
      </div>
      <div className="mt-1.5">
        {save.status === "saved" && save.href ? (
          <Link href={save.href} onClick={onNavigate} className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
            <Check className="size-3.5" aria-hidden /> Saved — view plan
          </Link>
        ) : (
          <button type="button" onClick={() => void savePlan()} disabled={save.status === "saving"} className="text-xs font-medium text-primary hover:underline disabled:opacity-60">
            {save.status === "saving" ? "Saving…" : `Save ${ride.displayName}`}
          </button>
        )}
        {save.status === "error" && <p role="alert" className="mt-1 text-xs text-destructive-text">{save.message}</p>}
      </div>
    </li>
  );
}

function TripDecisions({ comparison }: { comparison: TripComparison }) {
  const highlight = comparison.priority ?? comparison.decision;
  const budgetRoute = comparison.routes.find((route) => route.routeNumber === comparison.budget?.routeNumber);
  const routes = (numbers: number[]) => `${numbers.length === 1 ? "Route" : "Routes"} ${numbers.join(", ")}`;
  const rows = [
    { key: "budget", label: "Lowest estimated fare", value: comparison.budget
      ? `Route ${comparison.budget.routeNumber} · ${comparison.budget.name} · ${comparison.budget.fareText}` : "No eligible fare estimate" },
    { key: "comfort", label: "Highest comfort", value: comparison.comfort
      ? `Route ${comparison.comfort.routeNumber} · ${comparison.comfort.name} · ${comparison.comfort.comfortScore}/5 · ${comparison.comfort.fareText}`
      : "No eligible ride with a comfort rating" },
    { key: "fastest", label: comparison.timeBasis === "with_traffic" ? "Fastest route with traffic" : "Fastest estimated route",
      value: `${routes(comparison.fastest.routeNumbers)} · ${comparison.fastest.minutes} min` },
    { key: "shortest", label: "Shortest route", value: `${routes(comparison.shortest.routeNumbers)} · ${comparison.shortest.km} km` },
  ];
  return (
    <section aria-label="Trip comparison" className="mt-3 rounded-xl border border-border bg-card p-2.5 text-xs">
      <dl className="space-y-1.5">
        {rows.map(({ key, label, value }) => (
          <div key={key}>
            <dt className={key === highlight ? "font-semibold text-primary" : "font-medium text-muted-foreground"}>{label}</dt>
            <dd className="text-foreground">{value}</dd>
          </div>
        ))}
        {comparison.fastestRide && (
          <div>
            <dt className="font-medium text-muted-foreground">Fastest estimated ride</dt>
            <dd className="text-foreground">Route {comparison.fastestRide.routeNumber} · {comparison.fastestRide.name} · {comparison.fastestRide.estimatedMinutes} min</dd>
          </div>
        )}
      </dl>
      {comparison.closeBudgetOptions.length > 0 && <p className="mt-2 text-muted-foreground">Some fare estimates are close or overlap.</p>}
      {comparison.comfortTied && <p className="mt-1 text-muted-foreground">The comfort pick uses fare estimates to break ties.</p>}
      {budgetRoute?.includesTolls && <p className="mt-1 text-muted-foreground">The lowest-fare route includes tolls, which may cost extra.</p>}
      {comparison.pricedRoutes < comparison.routes.length && (
        <p className="mt-1 text-muted-foreground">Fares checked for {comparison.pricedRoutes} of {comparison.routes.length} routes.</p>
      )}
    </section>
  );
}

export function TripResult({ card, pricedAt, onRoute, onRefresh, onCompare, onPick, onNavigate, onOpenPlanner, disabled }: {
  card: TripCard;
  pricedAt: string | null;
  onRoute: (number: number) => void;
  onRefresh: () => void;
  onCompare: () => void;
  onPick: PickPlace;
  onNavigate: () => void;
  onOpenPlanner: () => void;
  disabled: boolean;
}) {
  const router = useRouter();
  const [bookmark, setBookmark] = useState<SaveState>({ status: "idle" });
  const query = new URLSearchParams({ tripHistoryId: card.tripHistoryId, routeId: card.routeId }).toString();
  const title = [card.origin, ...card.stops, card.destination].map((place) => shortName(place.label)).join(" → ");

  async function saveTrip() {
    setBookmark({ status: "saving" });
    try {
      const response = await fetch("/api/saved-trips", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: title.slice(0, 60),
          origin: card.origin,
          destination: card.destination,
          stops: card.stops.map((stop) => ({ ...stop, dwellMinutes: DEFAULT_STOP_DWELL_MINUTES })),
          passengerCount: card.passengers,
        }),
      });
      const data = await readJson<{ success?: boolean; message?: string }>(response);
      if (!response.ok || !data.success) throw new Error(data.message ?? "Could not save this trip.");
      router.refresh();
      setBookmark({ status: "saved" });
    } catch (error) {
      setBookmark({ status: "error", message: getErrorMessage(error, "Could not save this trip.") });
    }
  }

  return (
    <div className="rounded-xl border border-border bg-background/50 p-3">
      <p className="text-sm font-semibold text-foreground">{title}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">
        {card.passengers} passenger{card.passengers === 1 ? "" : "s"} · {card.departureLabel ?? "Leaving now"}
      </p>
      {pricedAt && (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          <p>Prices from <time dateTime={pricedAt}>{new Intl.DateTimeFormat("en-GB", {
            weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true,
          }).format(new Date(pricedAt))}</time></p>
          <button type="button" onClick={onRefresh} disabled={disabled} className="inline-flex items-center gap-1 font-medium text-primary hover:underline disabled:opacity-50">
            <RefreshCw className="size-3" aria-hidden /> Refresh
          </button>
        </div>
      )}

      {card.guessedPlaces.map((guess) => (
        <div key={guess.query} className="mt-2 text-xs text-muted-foreground">
          {sameName(guess.query, guess.chosen.label)
            ? <>Other places called &ldquo;{guess.query}&rdquo;:</>
            : <>Using <span className="text-foreground">{shortName(guess.chosen.label)}</span> for &ldquo;{guess.query}&rdquo;.</>}
          {guess.alternatives.length > 0 && <span className="mt-1 flex flex-wrap gap-1">
            {guess.alternatives.map((alternative) => (
              <Chip key={`${alternative.lat},${alternative.lng}`} className="min-h-0 px-2 py-0.5 text-xs" buttonProps={{ disabled, onClick: () => onPick(guess.query, alternative), title: alternative.label }}>
                {shortName(alternative.label)}
              </Chip>
            ))}
          </span>}
        </div>
      ))}

      {card.routes.length > 1 && (
        <div role="group" aria-label="Routes" className="mt-3 flex flex-wrap gap-1.5">
          {card.routes.map((route, index) => (
            <Chip
              key={route.id}
              selected={route.id === card.routeId}
              className="min-h-0 px-2.5 py-1 text-xs"
              buttonProps={{ disabled: disabled || route.id === card.routeId, onClick: () => onRoute(index + 1) }}
            >
              Route {index + 1} · {route.distanceKm} km · {card.comparison?.routes[index]?.minutes ?? route.durationMin} min
            </Chip>
          ))}
        </div>
      )}
      {card.routes.length === 1 && (
        <p className="mt-2 text-xs text-muted-foreground">{card.routes[0].distanceKm} km · {card.comparison?.routes[0]?.minutes ?? card.routes[0].durationMin} min</p>
      )}

      {card.comparison && <TripDecisions comparison={card.comparison} />}

      {card.rides.length > 0 ? (
        <ul className="mt-2 space-y-0.5" aria-label="Ride options">
          {card.rides.map((ride) => <RideRow key={`${ride.provider}-${ride.vehicleType}-${card.routeId}`} ride={ride} card={card} onNavigate={onNavigate} />)}
        </ul>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">{card.faresUnavailable ? "Fares are unavailable for the selected route." : "No ride fits this trip right now."}</p>
      )}

      {card.unavailable.length > 0 && (
        <details className="mt-1 text-xs text-muted-foreground">
          <summary className="cursor-pointer">{card.unavailable.length} not available</summary>
          <ul className="mt-1 space-y-1">{card.unavailable.map((item) => <li key={item.displayName}><span className="text-foreground">{item.displayName}</span>: {item.reason}</li>)}</ul>
        </details>
      )}

      {card.notes.map((note) => <p key={note} className="mt-1 text-xs text-muted-foreground">{note}</p>)}

      <div className="mt-3 flex flex-wrap gap-2">
        <Link href={`/?${query}&showFares=1#planner-map`} onClick={() => { onOpenPlanner(); onNavigate(); }} className={buttonVariants({ size: "sm", className: "gap-1" })}>
          Open in planner <ArrowRight className="size-3.5" aria-hidden />
        </Link>
        <Link href={`/fares?${query}&sort=best`} onClick={onNavigate} className={buttonVariants({ variant: "outline", size: "sm" })}>
          All fares
        </Link>
        {!card.comparison && (
          <button type="button" disabled={disabled} onClick={onCompare} className={buttonVariants({ variant: "outline", size: "sm" })}>
            Compare options
          </button>
        )}
        {bookmark.status === "saved" ? (
          <Link href="/saved-trips" onClick={onNavigate} className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "gap-1 text-primary")}>
            <Check className="size-3.5" aria-hidden /> In saved trips
          </Link>
        ) : (
          <button type="button" onClick={() => void saveTrip()} disabled={bookmark.status === "saving"} className={cn(buttonVariants({ variant: "ghost", size: "sm" }), "gap-1")}>
            <BookmarkPlus className="size-3.5" aria-hidden /> {bookmark.status === "saving" ? "Saving…" : "Save trip"}
          </button>
        )}
      </div>
      {bookmark.status === "error" && <p role="alert" className="mt-1 text-xs text-destructive-text">{bookmark.message}</p>}
    </div>
  );
}
