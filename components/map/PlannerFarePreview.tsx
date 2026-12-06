"use client";

import { useEffect, useState } from "react";
import { formatFare, type CountryCode } from "@/lib/country-config";
import { getFareSourceLabel } from "@/lib/fare-source";
import { usableFare, type FaresBody } from "@/lib/assistant/trip-comparison";
import type { RideSummary } from "@/lib/assistant/types";
import { requestJson } from "@/lib/request-error";

type PreviewRide = Pick<RideSummary, "provider" | "vehicleType" | "displayName" | "fareText" | "sourceLabel">;

export default function PlannerFarePreview({ tripHistoryId, routeId, country, seed }: {
  tripHistoryId: string;
  routeId: string;
  country: CountryCode;
  seed?: PreviewRide[];
}) {
  const [result, setResult] = useState<PreviewRide[] | "unavailable" | null>(null);

  useEffect(() => {
    if (seed) return;
    const request = new AbortController();
    requestJson<FaresBody>("/api/fares", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tripHistoryId, routeId }),
      signal: request.signal,
      fallback: "Fare estimates could not be loaded.",
    }).then((body) => {
      const rides = (body.results ?? []).filter(usableFare).sort((left, right) =>
        (left.ranking?.rank ?? Infinity) - (right.ranking?.rank ?? Infinity) || left.fare.mid - right.fare.mid
      ).slice(0, 3).map((ride) => ({
        provider: ride.provider,
        vehicleType: ride.vehicleType,
        displayName: ride.displayName,
        fareText: formatFare(ride.fare.low, ride.fare.high, body.country ?? country),
        sourceLabel: getFareSourceLabel(ride.fareSource),
      }));
      if (!request.signal.aborted) setResult(rides);
    }).catch(() => {
      if (!request.signal.aborted) setResult("unavailable");
    });
    return () => request.abort();
  }, [country, routeId, seed, tripHistoryId]);

  const rides = seed ?? result;
  return (
    <section aria-label="Vehicle fare estimates" className="mt-3 border-t border-border pt-3" aria-live="polite">
      <h3 className="text-sm font-medium text-foreground">Vehicle fare estimates</h3>
      {rides === null ? <p className="mt-1 text-xs text-muted-foreground">Checking fares…</p>
        : rides === "unavailable" ? <p className="mt-1 text-xs text-muted-foreground">Fare estimates couldn’t be loaded.</p>
        : rides.length === 0 ? <p className="mt-1 text-xs text-muted-foreground">No eligible rides for this route right now.</p>
        : <dl className="mt-1.5 space-y-1.5">
          {rides.map((ride) => (
            <div key={`${ride.provider}-${ride.vehicleType}`} className="flex items-baseline justify-between gap-2 text-xs">
              <dt className="min-w-0 wrap-break-word text-foreground">{ride.displayName}</dt>
              <dd className="shrink-0 text-right font-medium tabular-nums text-foreground">
                {ride.fareText}
                {ride.sourceLabel && <span className="block text-[10px] font-normal text-muted-foreground">{ride.sourceLabel}</span>}
              </dd>
            </div>
          ))}
        </dl>}
    </section>
  );
}
