"use client";

import { useState } from "react";
import { cn } from "@/lib/utils";
import {
  type RouteResult,
  type TrafficLevel,
  type TripTrafficResult,
} from "@/lib/routing";
import { AlertTriangle, Clock3, Gauge } from "lucide-react";
import {
  describeRouteDifference,
  describeTollResult,
  getTollLabel,
  ROUTE_SORT_OPTIONS,
  sortRoutes,
  TOLL_NOTE,
  type RouteSort,
} from "@/lib/route-comparison";
import { COUNTRY_CONFIG } from "@/lib/country-config";
import Chip from "@/components/ui/chip";
import ListRow from "@/components/ui/list-row";
import Pill from "@/components/ui/pill";

// Traffic levels in the palette's status tokens (app/globals.css). Each is
// shown with its name, so colour is never the only cue.
const TRAFFIC_TEXT_CLASS: Record<TrafficLevel, string> = {
  low: "text-status-good",
  moderate: "text-status-warn",
  high: "text-status-high",
  severe: "text-status-bad",
};

const TRAFFIC_BADGE_CLASS: Record<TrafficLevel, string> = {
  low: "bg-status-good/15 text-status-good",
  moderate: "bg-status-warn/15 text-status-warn",
  high: "bg-status-high/15 text-status-high",
  severe: "bg-status-bad/15 text-status-bad",
};

type Props = {
  routes: RouteResult[];
  activeRouteId: string | null;
  onSelect: (id: string) => void;
  savedMessage?: string | null;
  routeSaveStatus?: "idle" | "saving" | "saved" | "saved_vehicle_cleared" | "error";
  traffic?: TripTrafficResult | null;
  trafficLoading?: boolean;
  trafficError?: string | null;
  /**
   * One line per place whose pin is well away from where the active route
   * meets the road. Empty for ordinary street addresses.
   */
  accessNotes?: string[];
  /** Whether this search avoided toll roads. */
  avoidTolls?: boolean;
  /** Set when avoiding tolls has made the selected route a long way round. */
  detourWarning?: string | null;
};

export default function RouteResults({
  routes,
  activeRouteId,
  onSelect,
  savedMessage,
  routeSaveStatus = "idle",
  traffic,
  trafficLoading = false,
  trafficError,
  accessNotes = [],
  avoidTolls = false,
  detourWarning = null,
}: Props) {
  const [sort, setSort] = useState<RouteSort>("suggested");

  if (routes.length === 0) return null;

  const activeRoute = routes.find((r) => r.id === activeRouteId) ?? routes[0];
  const isMultiStop = activeRoute.legs.length > 1;
  const dwellDurationMin = activeRoute.dwellDurationMin ?? 0;
  const travelDurationMin =
    activeRoute.travelDurationMin ?? activeRoute.durationMin - dwellDurationMin;
  const suggested = routes.find((route) => route.rank === 1) ?? routes[0];
  const canCompare = !isMultiStop && routes.length > 1;
  const sortedRoutes = sortRoutes(routes, sort);
  const comparison = sort === "fastest"
    ? { metric: "durationMin" as const, badge: "Fastest estimate" }
    : sort === "shortest"
      ? { metric: "distanceKm" as const, badge: "Shortest" }
      : null;
  const tollResult = describeTollResult(routes, avoidTolls);
  const activeTollLabel = getTollLabel(activeRoute);
  const hasTollLabel = routes.some((route) => getTollLabel(route) !== null);
  const hasOneRoute = !isMultiStop && routes.length === 1;
  const routeSaveMessage =
    routeSaveStatus === "saving"
      ? "Saving selected route..."
      : routeSaveStatus === "saved"
        ? "Selected route saved"
        : routeSaveStatus === "saved_vehicle_cleared"
          ? "Route changed, so your saved vehicle was cleared. Choose one again."
        : routeSaveStatus === "error"
          ? "Route shown, but selection could not be saved"
          : savedMessage;

  return (
    <div className="w-full space-y-3">
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-foreground">Route results</h2>
        </div>
        {canCompare && (
          <>
            <div role="group" aria-label="Sort routes" className="flex flex-wrap gap-2 pt-1">
              {ROUTE_SORT_OPTIONS.map((option) => (
                <Chip key={option.value} selected={sort === option.value} buttonProps={{ onClick: () => setSort(option.value) }}>
                  {option.label}
                </Chip>
              ))}
            </div>
            <p role="status" className="text-xs text-muted-foreground">
              {sort === "suggested" && "Recommended order"}
              {sort === "fastest" && "Fastest first by estimated drive time"}
              {sort === "shortest" && "Shortest first by route distance"}
            </p>
          </>
        )}
      </div>

      {/* Before the routes, because it can change which one to choose. */}
      {detourWarning && (
        <p role="alert" className="flex items-start gap-2 rounded-xl border border-primary/50 bg-primary/10 px-3 py-2.5 text-xs leading-snug text-foreground">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
          <span>{detourWarning}</span>
        </p>
      )}
      {tollResult && (
        <p role="status" className="flex items-start gap-2 rounded-xl border border-border bg-muted/60 px-3 py-2.5 text-xs leading-snug text-foreground">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
          <span>{tollResult}</span>
        </p>
      )}

      {!isMultiStop &&
        sortedRoutes.map((route, index) => {
          const active = route.id === (activeRouteId ?? routes[0].id);
          const badge = route.rank === 1 ? "Suggested" : "Alternative";
          const bestMatch = comparison && route[comparison.metric] === sortedRoutes[0][comparison.metric];
          const difference = describeRouteDifference(route, suggested);
          const tollLabel = getTollLabel(route);

          return (
            <ListRow
              key={route.id}
              onClick={() => onSelect(route.id)}
              selected={active}
              style={{ animationDelay: `${index * 60}ms` }}
              className="planner-fade-up"
              leading={route.rank}
              title={`Route ${route.rank}`}
              pill={bestMatch ? <Pill className="bg-primary/10 text-primary">{comparison.badge}</Pill> : <Pill>{badge}</Pill>}
              meta={<>
                    <span className={sort === "shortest" ? "font-semibold text-foreground" : undefined}>{route.distanceKm} km</span>
                    {" • "}
                    <span className={sort === "fastest" ? "font-semibold text-foreground" : undefined}>{route.durationMin} min</span>
                    {active && traffic && <span className={cn("ml-1 font-medium", TRAFFIC_TEXT_CLASS[traffic.totals.congestionLevel])}> • {traffic.totals.congestionLevel} traffic</span>}
                    {difference && <span className="block">{difference}</span>}
                    {tollLabel && <span className="block">{tollLabel}</span>}
              </>}
            />
          );
        })}

      {isMultiStop && (
        <div className="planner-fade-up px-3 py-2">
          <p className="mb-2 text-sm font-medium text-foreground">
            {activeRoute.distanceKm} km · {activeRoute.durationMin} min total
          </p>
          {dwellDurationMin > 0 && (
            <p className="mb-2 text-xs text-muted-foreground">
              {travelDurationMin} min travel · {dwellDurationMin} min wait
            </p>
          )}
          {activeTollLabel && <p className="mb-2 text-xs text-muted-foreground">{activeTollLabel}</p>}
          <div className="space-y-1.5">
            {activeRoute.legs.map((leg, i) => (
              <div
                key={i}
                className="flex items-start gap-2 text-xs text-muted-foreground"
              >
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-secondary text-xs font-semibold text-foreground">{i === 0 ? "A" : i}</span>
                <span className="min-w-0">
                  <span className="block truncate" title={`${leg.fromLabel ?? ""} → ${leg.toLabel ?? ""}`}>
                    {leg.fromLabel?.split(",")[0].trim() || `Leg ${i + 1}`} → {leg.toLabel?.split(",")[0].trim() || `Point ${i + 2}`} <span className="text-muted-foreground">({i === activeRoute.legs.length - 1 ? "B" : i + 1})</span>
                  </span>
                  <span className="block">
                    {leg.distanceKm} km · {leg.durationMin} min
                    {leg.dwellAfterMin ? ` · ${leg.dwellAfterMin} min wait` : ""}
                  </span>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Not "only one was found": some searches only ask for one. */}
      {hasOneRoute && <p className="px-3 text-xs text-muted-foreground">Only one route is shown for this trip.</p>}
      {routeSaveMessage && <p role="status" className={cn("px-3 text-xs", routeSaveStatus === "error" ? "text-destructive-text" : "text-muted-foreground")}>{routeSaveMessage}</p>}
      {accessNotes.map((note) => (
        <p key={note} className="flex items-start gap-2 px-3 text-xs text-muted-foreground">
          <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>{note}</span>
        </p>
      ))}

      {hasTollLabel && <p className="px-3 text-xs text-muted-foreground">{TOLL_NOTE}</p>}

      <TrafficSummary
        traffic={traffic}
        loading={trafficLoading}
        error={trafficError}
      />
    </div>
  );
}

function TrafficSummary({
  traffic,
  loading,
  error,
}: {
  traffic?: TripTrafficResult | null;
  loading: boolean;
  error?: string | null;
}) {
  if (loading) {
    return (
      <div className="px-3 text-xs text-muted-foreground">
        Checking live traffic...
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-start gap-2 px-3 text-xs text-muted-foreground">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
        <span>{error}</span>
      </div>
    );
  }

  if (!traffic) return null;

  const levelLabel = {
    low: "LOW",
    moderate: "MODERATE",
    high: "HIGH",
    severe: "SEVERE",
  }[traffic.totals.congestionLevel];
  const levelClass = TRAFFIC_BADGE_CLASS[traffic.totals.congestionLevel];

  return (
    <div className="px-3 py-1">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Gauge className="size-4 text-primary" />
          <p className="text-sm font-medium text-foreground">Live traffic</p>
        </div>
        <span className={cn("rounded-full px-2 py-0.5 text-xs font-semibold", levelClass)}>
          {levelLabel}
        </span>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <span>{traffic.totals.congestionIndexPercent}% slower than free flow</span>
        <span className="inline-flex items-center gap-1">
          <Clock3 className="size-3.5" />
          {Math.ceil(traffic.totals.durationInTrafficSec / 60)} min travel time with live traffic
        </span>
      </div>
      {traffic.isPeakHour && (
        <p className="mt-2 text-xs font-medium text-primary">
          Planned departure falls in a{" "}
          {COUNTRY_CONFIG[traffic.country].label} peak-hour window.
        </p>
      )}
    </div>
  );
}
