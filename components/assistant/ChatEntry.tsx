"use client";

import { MapPin } from "lucide-react";
import Link from "next/link";
import { memo } from "react";
import type { MappedWeather } from "@/components/map/AssistantPlannerProvider";
import { buttonVariants } from "@/components/ui/button";
import type { AssistantCard, ResolvedPlace, TrafficRouteCard, TripCard } from "@/lib/assistant/types";
import { cn } from "@/lib/utils";
import { AccountDetails, PlaceChoice, QuestionChoices, TripResult } from "./AssistantCards";
import AssistantWeatherCard from "./AssistantWeatherCard";

export type Entry =
  | { id: number; kind: "user"; text: string }
  | { id: number; kind: "assistant"; text: string; streaming?: boolean }
  /** `pricedAt` is set for cards restored from an earlier visit: their prices are a snapshot. */
  | { id: number; kind: "card"; card: AssistantCard; pricedAt: string | null }
  | { id: number; kind: "error"; text: string };

/** What someone can do from a message in the chat. */
export type EntryAction =
  | { type: "pick-place"; query: string; place: ResolvedPlace }
  | { type: "write-place"; entryId: number; query: string }
  | { type: "write" }
  | { type: "answer"; text: string }
  | { type: "ask-about-trip"; card: TripCard; message: string }
  | { type: "show-weather"; card: MappedWeather }
  | { type: "show-traffic"; card: TrafficRouteCard }
  /** `current` is false when the card's prices are from an earlier visit. */
  | { type: "show-trip"; card: TripCard; current: boolean }
  | { type: "leave" };

/** One message or card in the chat. */
export default memo(function ChatEntry({ entry, last, busy, onAction }: {
  entry: Entry;
  last: boolean;
  busy: boolean;
  onAction: (action: EntryAction) => void;
}) {
  if (entry.kind === "user") {
    return <p className="ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-sm bg-primary/15 px-3 py-2 text-sm whitespace-pre-wrap text-foreground">{entry.text}</p>;
  }
  if (entry.kind === "assistant") {
    return <p className="max-w-[90%] text-sm whitespace-pre-wrap text-foreground">{entry.text}{entry.streaming && <span className="ml-0.5 inline-block h-3.5 w-1.5 translate-y-0.5 bg-foreground/60 motion-safe:animate-pulse" aria-hidden />}</p>;
  }
  if (entry.kind === "error") {
    const stopped = entry.text === "Stopped.";
    return <p role={stopped ? undefined : "alert"} className={cn("rounded-xl px-3 py-2 text-sm", stopped ? "bg-muted text-muted-foreground" : "bg-destructive/10 text-destructive-text")}>{entry.text}</p>;
  }

  const { card } = entry;
  const pickPlace = (query: string, place: ResolvedPlace) => onAction({ type: "pick-place", query, place });
  const leave = () => onAction({ type: "leave" });

  if (card.kind === "place-choice") {
    return (
      <PlaceChoice
        card={card}
        onPick={pickPlace}
        onWrite={() => onAction({ type: "write-place", entryId: entry.id, query: card.query })}
        disabled={busy || (card.question !== undefined && !last)}
      />
    );
  }
  if (card.kind === "account-details") return <AccountDetails card={card} />;
  if (card.kind === "weather") {
    const { map } = card;
    return <AssistantWeatherCard card={card} onShowOnMap={map ? () => onAction({ type: "show-weather", card: { ...card, map } }) : undefined} />;
  }
  if (card.kind === "traffic-route") {
    return (
      <button type="button" onClick={() => onAction({ type: "show-traffic", card })} className={cn(buttonVariants({ variant: "outline" }), "min-h-11 self-start")}>
        <MapPin aria-hidden="true" /> Show traffic route
      </button>
    );
  }
  if (card.kind === "question") {
    return (
      <QuestionChoices
        card={card}
        onAnswer={(text) => onAction({ type: "answer", text })}
        onWrite={() => onAction({ type: "write" })}
        disabled={busy || !last}
      />
    );
  }
  if (card.kind === "saved-plan") {
    const query = new URLSearchParams({ tripHistoryId: card.tripHistoryId });
    return (
      <Link href={`/trip-summary?${query}`} onClick={leave} className={buttonVariants({ size: "sm", variant: "outline", className: "self-start" })}>
        View saved plan
      </Link>
    );
  }

  const ask = (message: string) => onAction({ type: "ask-about-trip", card, message });
  return (
    <TripResult
      card={card}
      pricedAt={entry.pricedAt}
      onRoute={(number) => ask(`Show the fares for route ${number}.`)}
      onRefresh={() => ask("Refresh the fares for this trip.")}
      onCompare={() => ask("Compare this trip's options for price, comfort, speed and distance.")}
      onPick={pickPlace}
      onNavigate={leave}
      onOpenPlanner={() => onAction({ type: "show-trip", card, current: entry.pricedAt === null })}
      disabled={busy}
    />
  );
});
