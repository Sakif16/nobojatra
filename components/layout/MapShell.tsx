"use client";

import type { ReactNode } from "react";
import { useAssistantPlanner } from "@/components/map/AssistantPlannerProvider";
import { cn } from "@/lib/utils";

type Props = {
  sidebar: ReactNode;
  map: ReactNode;
  mapId?: string;
  overlay?: ReactNode;
  idleOverlay?: ReactNode;
};

/**
 * The room the floating card takes in the map's bottom-right corner on wide
 * screens: its 320px width plus the 16px right offset, and roughly its
 * height plus the 96px bottom offset. Passed to RouteMap so a fitted route
 * stays clear of the card.
 */
export const MAP_OVERLAY_RESERVE = { width: 336, height: 380 };

/** Shared responsive layout for map-led pages. The caller owns its content. */
export default function MapShell({ sidebar, map, mapId, overlay, idleOverlay }: Props) {
  const { assistantOpen } = useAssistantPlanner();
  return (
    <div className="relative flex w-full flex-col lg:grid lg:h-[calc(100dvh-var(--app-header-height))] lg:grid-cols-[400px_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)_auto]">
      <div className="flex min-w-0 flex-col gap-4 bg-card px-4 py-6 sm:px-6 lg:col-start-1 lg:row-start-1 lg:min-h-0 lg:overflow-y-auto lg:border-r lg:border-border">
        {sidebar}
      </div>
      {overlay && (
        // Keep the card mounted when switching between the map and sidebar.
        // It comes before the map in the page, so on phones the selected
        // route and its "View fare estimates" button sit right under the
        // results instead of a screen and a half down, past the map. On wide
        // screens it floats over the map's corner, so the order only sets
        // the keyboard path: results, then this card, then the map.
        <div className={cn("mx-4 mt-4 min-w-0", assistantOpen
          ? "hidden sm:block sm:w-[calc(100%_-_28.25rem)] lg:col-start-1 lg:row-start-2 lg:mx-0 lg:mt-0 lg:max-h-[45dvh] lg:w-full lg:overflow-y-auto lg:border-t lg:border-r lg:border-border lg:bg-card lg:p-4"
          : "lg:absolute lg:right-4 lg:bottom-24 lg:z-10 lg:mx-0 lg:mt-0 lg:w-[320px]")}
        >
          {overlay}
        </div>
      )}
      <div className={cn("relative min-w-0 px-4 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:min-h-0 lg:px-0", overlay && "mt-4 lg:mt-0")}>
        <div id={mapId} className="h-[55vh] min-h-[300px] w-full scroll-mt-(--app-header-height) overflow-hidden rounded-2xl lg:h-full lg:rounded-none">
          {map}
        </div>
        {idleOverlay && (
          <div className="mt-4 lg:pointer-events-none lg:absolute lg:inset-0 lg:mt-0 lg:flex lg:items-center lg:justify-center lg:p-8">
            <div className="w-full lg:pointer-events-auto lg:max-w-[640px]">{idleOverlay}</div>
          </div>
        )}
      </div>
    </div>
  );
}
