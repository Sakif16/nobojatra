"use client";

import { Popover } from "@base-ui/react/popover";
import L from "leaflet";
import { CloudSun, TriangleAlert } from "lucide-react";
import Image from "next/image";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Marker, useMap } from "react-leaflet";
import { useServerFeatures } from "@/components/features/FeatureProvider";
import type { CountryCode } from "@/lib/country-config";
import { describeWeatherUnavailable } from "@/lib/feature-messages";
import { readJson } from "@/lib/read-json";
import type { LatLng } from "@/lib/routing";
import { formatTripDateTime } from "@/lib/trip-time";
import type { PlaceWeather } from "@/lib/weather-reading";

const WEATHER_TTL_MS = 5 * 60_000;

type Props = {
  point: LatLng;
  role: string;
  pinLabel: "A" | "B" | number | "weather";
  animationDelay: number;
  country: CountryCode;
  accessNotes: string[];
  details?: ReactNode;
};

type WeatherState =
  | { status: "idle" | "loading" | "unavailable" }
  | { status: "ready"; reading: PlaceWeather; expiresAt: number };

function WeatherDetails({ reading }: { reading: PlaceWeather }) {
  const visibility = reading.visibilityMeters;
  const stats = [
    { label: "Wind", value: `${reading.windKmh} km/h` },
    { label: "Precipitation", value: `${Math.round(reading.precipitationMmPerHour * 100) / 100} mm/h` },
    ...(visibility === null ? [] : [{ label: "Visibility", value: visibility < 1000 ? `${visibility} m` : `${Math.round(visibility / 100) / 10} km` }]),
  ];

  return (
    <>
      <div className="flex items-center gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <CloudSun className="size-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">Current weather</p>
          <p className="flex flex-wrap items-baseline gap-x-2">
            <strong className="text-xl leading-tight tabular-nums">{reading.temperatureCelsius}°C</strong>
            {reading.conditionDescription && <span className="text-sm capitalize">{reading.conditionDescription}</span>}
          </p>
        </div>
      </div>
      <dl className={`mt-3 grid ${visibility === null ? "grid-cols-2" : "grid-cols-3"} gap-2 rounded-lg bg-muted/45 px-2.5 py-2 text-xs`}>
        {stats.map(({ label, value }) => (
          <div key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="mt-0.5 font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 text-xs text-muted-foreground">
        Observed <time dateTime={reading.observedAt}>{formatTripDateTime(reading.observedAt, reading.timeZone, { weekday: false, year: false })}</time>
      </p>
      <a href="https://openweathermap.org/" target="_blank" rel="noreferrer" className="planner-place-weather-credit mt-0.5 flex w-fit items-center gap-1.5 rounded text-[11px] focus-visible:outline-2 focus-visible:outline-ring">
        <Image src="/openweather-logo.png" width={38} height={22} alt="" className="shrink-0" />
        <span>Weather data provided by OpenWeather</span>
      </a>
    </>
  );
}

export default function PlaceWeatherMarker({ point, role, pinLabel, animationDelay, country, accessNotes, details }: Props) {
  const map = useMap();
  const features = useServerFeatures();
  const [weather, setWeather] = useState<WeatherState>({ status: "idle" });
  const lookup = useRef<AbortController | null>(null);
  // Leaflet positions the icon. React owns the button and its popover.
  const [anchor] = useState(() => {
    const element = document.createElement("span");
    L.DomEvent.disableClickPropagation(element);
    return element;
  });
  const icon = useMemo(() => L.divIcon({ html: anchor, className: "", iconSize: [32, 32], iconAnchor: [16, 16] }), [anchor]);
  const [place, ...addressParts] = (point.label ?? point.name ?? "").split(",");
  const name = place.trim();
  const address = addressParts.join(",").trim();

  useEffect(() => () => lookup.current?.abort(), []);

  async function handleOpenChange(open: boolean) {
    if (details || !open || !features.weather || lookup.current || (weather.status === "ready" && weather.expiresAt > Date.now())) return;

    const request = new AbortController();
    lookup.current = request;
    setWeather({ status: "loading" });
    try {
      const query = new URLSearchParams({ lat: String(point.lat), lng: String(point.lng), country });
      const response = await fetch(`/api/trip-input/place-weather?${query}`, { signal: request.signal });
      const result = await readJson<{ success: true; data: PlaceWeather } | { success: false }>(response);
      if (!response.ok || !result.success) throw new Error("Weather data unavailable.");
      if (!request.signal.aborted) {
        setWeather({ status: "ready", reading: result.data, expiresAt: Date.now() + WEATHER_TTL_MS });
      }
    } catch {
      if (!request.signal.aborted) setWeather({ status: "unavailable" });
    } finally {
      lookup.current = null;
    }
  }

  return (
    <>
      <Marker position={[point.lat, point.lng]} icon={icon} keyboard={false} autoPanOnFocus={false} />
      {createPortal(
        <Popover.Root onOpenChange={handleOpenChange}>
          <Popover.Trigger
            openOnHover
            delay={120}
            closeDelay={150}
            aria-label={name ? `${role}: ${name}` : role}
            onFocus={() => map.panInside([point.lat, point.lng], { padding: [24, 24] })}
            className="block size-8 cursor-pointer rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <span className="planner-pin planner-pin-pop" style={{ animationDelay: `${animationDelay}ms` }} aria-hidden="true">
              <span className="planner-pin-circle">{pinLabel === "weather" ? <CloudSun size={16} /> : pinLabel}</span>
              {name && <span className="planner-pin-name">{name}</span>}
            </span>
          </Popover.Trigger>
          <Popover.Portal container={map.getContainer()}>
            <Popover.Positioner
              side="top"
              sideOffset={10}
              collisionBoundary={map.getContainer()}
              collisionPadding={12}
              collisionAvoidance={{ side: "flip", align: "shift" }}
              className="z-1001 data-anchor-hidden:invisible"
            >
              <Popover.Popup initialFocus={false} className="w-68 max-w-(--available-width) max-h-(--available-height) overflow-y-auto rounded-xl border border-border bg-card p-3.5 leading-normal text-card-foreground shadow-xl">
                {!details && name && <p className="text-xs font-medium text-primary">{role}</p>}
                <Popover.Title className={details ? "sr-only" : "mt-0.5 text-base leading-snug font-semibold wrap-break-word"}>{name || role}</Popover.Title>
                {details ?? (
                  <>
                    {address && <Popover.Description className="mt-0.5 text-xs wrap-break-word text-muted-foreground">{address}</Popover.Description>}
                    <div className="mt-2.5 border-t border-border pt-2.5" aria-live="polite">
                      {features.weather && weather.status === "ready" ? <WeatherDetails reading={weather.reading} /> : (
                        <p className="text-xs text-muted-foreground">
                          {features.weather && (weather.status === "loading" || weather.status === "idle")
                            ? "Checking local weather…"
                            : `${describeWeatherUnavailable(features)}.`}
                        </p>
                      )}
                    </div>
                    {accessNotes.length > 0 && (
                      <div className="mt-2.5 flex gap-1.5 border-t border-border pt-2.5 text-xs text-muted-foreground">
                        <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
                        <div className="space-y-1">{accessNotes.map((note) => <p key={note}>{note}</p>)}</div>
                      </div>
                    )}
                  </>
                )}
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>,
        anchor,
      )}
    </>
  );
}
