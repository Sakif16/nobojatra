"use client";

import { ArrowRight } from "lucide-react";
import type { RouteResult, TripTrafficResult } from "@/lib/routing";
import { getTollLabel } from "@/lib/route-comparison";
import { buttonVariants } from "@/components/ui/button";
import Chip from "@/components/ui/chip";
import Panel from "@/components/ui/panel";
import Pill from "@/components/ui/pill";
import { cn } from "@/lib/utils";

type Props = {
  route: RouteResult;
  origin: string;
  destination: string;
  passengers: number;
  traffic: TripTrafficResult | null;
  trafficLoading: boolean;
  trafficError?: string | null;
  /** Whether live traffic exists for this country on this server at all. */
  liveTrafficAvailable: boolean;
  onRetryTraffic?: () => void;
  departure: string | null;
  accessNote?: string;
  canViewFares: boolean;
  onViewFares: () => void;
  farePreview?: React.ReactNode;
};

export default function RouteDetailCard({ route, origin, destination, passengers, traffic, trafficLoading, trafficError, liveTrafficAvailable, onRetryTraffic, departure, accessNote, canViewFares, onViewFares, farePreview }: Props) {
  // "Unavailable" is kept for a lookup that failed. Where there is no live
  // traffic to look up (Bangladesh, or no traffic key), it read as a failure.
  const trafficLabel = trafficLoading
    ? "Checking traffic…"
    : traffic
      ? `${traffic.totals.congestionLevel} traffic`
      : liveTrafficAvailable && trafficError
        ? "Traffic unavailable"
        : "No live traffic";
  const tollLabel = getTollLabel(route);
  const facts = [`${route.distanceKm} km`, `${route.durationMin} min`, trafficLabel, `${passengers} ${passengers === 1 ? "passenger" : "passengers"}`, ...(tollLabel ? [tollLabel] : [])];

  return (
    <section aria-label="Selected route details" className="planner-fade-up" style={{ animationDelay: "1100ms" }}>
      <Panel className="bg-card/95 shadow-lg backdrop-blur">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold text-foreground">Route {route.rank}</h2>
        <Pill className="font-normal">{route.rank === 1 ? "Suggested" : "Alternative"}</Pill>
      </div>
      <p className="mt-1 truncate text-sm text-muted-foreground" title={`${origin} → ${destination}`}>{origin.split(",")[0]} → {destination.split(",")[0]}</p>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {facts.map((fact) => <Chip label key={fact} className="min-h-0 border-border bg-background/50 px-2.5 py-1 font-normal">{fact}</Chip>)}
      </div>
      {liveTrafficAvailable && trafficError && !trafficLoading && onRetryTraffic && (
        <button type="button" onClick={onRetryTraffic} className={cn(buttonVariants({ variant: "link" }), "min-h-11 px-0")}>
          Retry traffic
        </button>
      )}
      {departure && <p className="mt-3 text-xs text-muted-foreground">Departing {departure}</p>}
      {accessNote && <p className="mt-2 text-xs text-muted-foreground">{accessNote}</p>}
      {farePreview}
      <button type="button" onClick={onViewFares} disabled={!canViewFares} className={cn(buttonVariants({ size: "form" }), "mt-4 h-auto min-h-11 px-2 py-2 text-center whitespace-normal")}>
        View fare estimates <ArrowRight size={16} aria-hidden="true" />
      </button>
      {!canViewFares && <p className="mt-2 text-xs text-muted-foreground">Fare estimates require a saved trip.</p>}
      </Panel>
    </section>
  );
}
