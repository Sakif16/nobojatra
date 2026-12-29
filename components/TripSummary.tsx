'use client'

import {
  AlertTriangle,
  Camera,
  Cloud,
  CloudOff,
  CloudRain,
  Copy,
  History,
  MapPin,
  TrafficCone,
} from 'lucide-react'
import Link from 'next/link'
import { useState } from 'react'
import {
  formatFare,
  hasLiveTraffic,
  liveTrafficUnavailableMessage,
  type CountryCode,
} from '@/lib/country-config'
import { buttonVariants } from '@/components/ui/button'
import { getFareSourceLabel } from '@/lib/fare-source'
import { buildPlanSummary } from '@/lib/plan-summary'
import { requestJson } from '@/lib/request-error'
import { formatTripDateTime } from '@/lib/trip-time'
import { useLoad } from '@/lib/use-load'
import { getWeatherReadingLabel } from '@/lib/weather-reading'
import PageHeader from '@/components/ui/page-header'
import PageContainer from '@/components/ui/page-container'
import Panel from '@/components/ui/panel'
import Chip from '@/components/ui/chip'
import ListRow from '@/components/ui/list-row'
import EmptyState from '@/components/ui/empty-state'
import LoadError from '@/components/ui/load-error'
import { SkeletonRows } from '@/components/ui/skeleton'

type WeatherBand = 'low' | 'moderate' | 'severe'
type CongestionLevel = 'low' | 'moderate' | 'high' | 'severe'

interface SummaryVehicle {
  provider: string
  vehicleType: string
  displayName: string
  maxPassengers: number
  fareLow: number
  fareHigh: number
  currency: string
  fareSource?: 'pathao_api' | 'rate_card' | null
  fareSourceNote?: string | null
}

interface SummaryWeather {
  source: 'route_midpoint' | 'dhaka_fallback'
  kind?: 'current' | 'forecast'
  forecastFor?: string | null
  temperatureCelsius: number
  precipitationMmPerHour: number
  windKmh: number
  visibilityMeters: number | null
  severityScore: number
  severityBand: WeatherBand
}

interface SummaryTraffic {
  congestionIndexPercent: number
  congestionLevel: CongestionLevel
  isPeakHour: boolean
  durationInTrafficMin: number
  baselineDurationMin: number
}

interface SummaryItineraryLeg {
  fromLabel: string
  toLabel: string
  distanceKm: number
  durationMin: number
  dwellAfterMin: number
}

interface TripSummaryDetail {
  id: string
  routeId: string | null
  country: CountryCode
  originLabel: string
  destinationLabel: string
  stopCount: number
  passengerCount: number
  distanceKm: number | null
  durationMin: number | null
  vehicle: SummaryVehicle | null
  departureMode: 'now' | 'scheduled'
  timeZone: string
  estimatedDepartureAt: string | null
  estimatedArrivalAt: string | null
  weather: SummaryWeather | null
  weatherUnavailable: boolean
  traffic: SummaryTraffic | null
  trafficUnavailable: boolean
  itinerary: {
    travelDurationMin: number
    dwellDurationMin: number
    legs: SummaryItineraryLeg[]
  } | null
  selectedAt: string | null
  createdAt: string
}

export type TripSummaryResponse = { trip: TripSummaryDetail }

const ICONS: Record<string, string> = {
  'uber-go': '🚗',
  'uber-moto': '🛵',
  'uber-premier': '🚙',
  'pathao-bike': '🏍️',
  'pathao-car': '🚕',
  'cng-auto': '🛺',
  'uber-xl': '🚐',
}

/**
 * One place on the route timeline. The connecting line is its own centred
 * bar, running from under this marker to the next one; it used to be the left
 * border of the marker column, which ran 12px left of the dots.
 */
function TimelineStop({ marker, last = false, children }: { marker: '●' | '■'; last?: boolean; children: React.ReactNode }) {
  return (
    <li className="relative flex gap-3">
      {!last && <span aria-hidden="true" className="absolute top-5 bottom-0 left-3 w-0.5 -translate-x-1/2 bg-border" />}
      <span aria-hidden="true" className="flex h-5 w-6 shrink-0 items-center justify-center text-primary">{marker}</span>
      <span className={`min-w-0 text-sm text-foreground ${last ? '' : 'pb-4'}`}>{children}</span>
    </li>
  )
}

function formatMinutes(min: number | null) {
  if (min == null) return '—'
  if (min < 60) return `${Math.round(min)} min`
  const hours = Math.floor(min / 60)
  const mins = Math.round(min % 60)
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
}

function weatherTone(band: WeatherBand | undefined) {
  if (band === 'severe') return 'border-destructive/30 bg-destructive/10 text-destructive-text'
  if (band === 'moderate') return 'border-primary/30 bg-primary/10 text-primary'
  return 'border-border bg-card text-muted-foreground'
}

function congestionTone(level: CongestionLevel | undefined) {
  if (level === 'severe' || level === 'high') return 'border-destructive/30 bg-destructive/10 text-destructive-text'
  if (level === 'moderate') return 'border-primary/30 bg-primary/10 text-primary'
  return 'border-border bg-card text-muted-foreground'
}

function getTripTitle(trip: TripSummaryDetail, viewMode: 'confirmed' | 'history') {
  if (viewMode === 'confirmed') return 'Plan saved'

  const dateValue = trip.estimatedDepartureAt ?? trip.selectedAt ?? trip.createdAt
  const date = new Date(dateValue)

  if (Number.isNaN(date.getTime())) return 'Your trip'

  return `Your trip on ${formatTripDateTime(date, trip.timeZone)}`
}

export default function TripSummary({
  tripHistoryId,
  initial,
  viewMode,
}: {
  tripHistoryId: string
  /** The trip, if the page loaded it. */
  initial?: TripSummaryResponse
  viewMode: 'confirmed' | 'history'
}) {
  const [copyStatus, setCopyStatus] = useState<string | null>(null)
  const { data, failure, retry, regionRef } = useLoad(
    tripHistoryId,
    (signal) => requestJson<TripSummaryResponse>(
      `/api/trip-input/history/${encodeURIComponent(tripHistoryId)}`,
      { signal, fallback: 'Something went wrong while loading this trip. Please try again.' },
    ),
    'Something went wrong while loading this trip. Please try again.',
    { initial },
  )
  const trip = data?.trip ?? null

  if (!trip) {
    return (
      <PageContainer width="narrow">
        <div ref={regionRef} tabIndex={-1} className="outline-none">
          {failure ? (
            // Only a real 404 says the trip isn't there. A lost connection used
            // to say so too, as if the plan had been deleted.
            <LoadError
              failure={failure}
              title="Could not load this trip"
              notFoundTitle="Trip not found"
              notFoundMessage="It may have been deleted, or it may belong to another account."
              onRetry={retry}
              back={{ href: '/trip-history', label: 'View trip history' }}
            />
          ) : <SkeletonRows label="Loading trip summary…" />}
        </div>
      </PageContainer>
    )
  }

  const vehicleKey = trip.vehicle ? `${trip.vehicle.provider}-${trip.vehicle.vehicleType}` : ''
  const title = getTripTitle(trip, viewMode)

  async function copyPlan() {
    if (!trip) return

    const text = buildPlanSummary({
      originLabel: trip.originLabel,
      destinationLabel: trip.destinationLabel,
      stopCount: trip.stopCount,
      passengerCount: trip.passengerCount,
      distanceKm: trip.distanceKm,
      durationMin: trip.durationMin,
      vehicleName: trip.vehicle?.displayName ?? null,
      fare: trip.vehicle
        ? formatFare(trip.vehicle.fareLow, trip.vehicle.fareHigh, trip.country)
        : null,
      departure:
        trip.departureMode === 'scheduled' && trip.estimatedDepartureAt
          ? formatTripDateTime(trip.estimatedDepartureAt, trip.timeZone)
          : null,
    })

    // The clipboard is refused in some browsers and on plain http, so the
    // failure is said rather than left looking like success.
    try {
      await navigator.clipboard.writeText(text)
      setCopyStatus('Plan copied. Paste it into a message to share it.')
    } catch {
      setCopyStatus('Could not copy the plan from this browser.')
    }
  }

  return (
    <PageContainer width="narrow">
      <div ref={regionRef} tabIndex={-1} className="outline-none">
        <div className="mb-6"><PageHeader title={title} back={{ href: '/', label: 'Back to planner' }} subtitle={trip.vehicle ? 'A saved plan is not a booking. No ride provider has been contacted.' : 'Route details from your trip history.'} /></div>
        <div className="flex flex-col gap-4">
          <Panel>
            <h2 className="text-sm font-semibold text-foreground">Route</h2>
            <ol className="mt-3 space-y-0">
              <TimelineStop marker="●">{trip.originLabel}</TimelineStop>
              {trip.itinerary ? trip.itinerary.legs.map((leg, index) => {
                const last = index === trip.itinerary!.legs.length - 1
                return <TimelineStop key={`${leg.fromLabel}-${leg.toLabel}-${index}`} marker={last ? '■' : '●'} last={last}><span className="block">{leg.toLabel}</span><span className="block text-xs text-muted-foreground">{leg.distanceKm} km · {formatMinutes(leg.durationMin)}{leg.dwellAfterMin > 0 ? ` · ${formatMinutes(leg.dwellAfterMin)} wait` : ''}</span></TimelineStop>
              }) : <>
                {trip.stopCount > 0 && <TimelineStop marker="●"><span className="text-muted-foreground">{trip.stopCount} stop{trip.stopCount === 1 ? '' : 's'} · details unavailable</span></TimelineStop>}
                <TimelineStop marker="■" last>{trip.destinationLabel}</TimelineStop>
              </>}
            </ol>
            <div className="mt-4 flex flex-wrap gap-2">
              <Chip label>{trip.distanceKm != null ? `${trip.distanceKm} km` : 'Distance unavailable'}</Chip>
              <Chip label>{formatMinutes(trip.durationMin)}</Chip><Chip label>{trip.passengerCount} passenger{trip.passengerCount === 1 ? '' : 's'}</Chip>
              <Chip label>Est. departure: {trip.estimatedDepartureAt ? formatTripDateTime(trip.estimatedDepartureAt, trip.timeZone, { year: false }) : '—'}</Chip>
              <Chip label>Est. arrival: {trip.estimatedArrivalAt ? formatTripDateTime(trip.estimatedArrivalAt, trip.timeZone, { year: false }) : '—'}</Chip>
            </div>
            {trip.itinerary && <p className="mt-3 text-xs text-muted-foreground">{formatMinutes(trip.itinerary.travelDurationMin)} travel{trip.itinerary.dwellDurationMin > 0 ? ` · ${formatMinutes(trip.itinerary.dwellDurationMin)} wait` : ''}</p>}
            {trip.vehicle ? <>
              <ListRow staticRow className="mt-4 border-border bg-background/40" leading={ICONS[vehicleKey] ?? '🚘'} title={trip.vehicle.displayName}
                meta={`Up to ${trip.vehicle.maxPassengers} · ${trip.passengerCount} passenger${trip.passengerCount === 1 ? '' : 's'}`}
                trailing={<span className="block text-right"><span className="block text-sm font-bold tabular-nums text-foreground">{formatFare(trip.vehicle!.fareLow, trip.vehicle!.fareHigh, trip.country)}</span><span className="block text-xs text-muted-foreground">{getFareSourceLabel(trip.vehicle!.fareSource) ?? 'Estimated'}</span></span>} />
              {trip.vehicle.fareSourceNote && <p className="mt-2 text-xs text-muted-foreground">{trip.vehicle.fareSourceNote}</p>}
              <div className="mt-4 flex flex-wrap items-center gap-2">
                <Link href="/" className={buttonVariants({ variant: 'outline', size: 'md' })}><MapPin className="size-4" /> Plan another trip</Link>
                <Link href="/trip-history" className={buttonVariants({ size: 'md' })}><History className="size-4" /> View trip history</Link>
                <button type="button" onClick={() => void copyPlan()} className={buttonVariants({ variant: 'outline', size: 'md' })}><Copy className="size-4" /> Copy plan</button>
              </div>
              {copyStatus && <p role="status" className="mt-2 text-xs text-muted-foreground">{copyStatus}</p>}
            </> : <div className="mt-4"><EmptyState title="No vehicle chosen yet" description="Pick a ride on the fare estimates to see a summary here." action={trip.routeId ? <Link href={`/fares?${new URLSearchParams({ tripHistoryId: trip.id, routeId: trip.routeId })}`} className={buttonVariants({ size: 'md', className: 'mt-2' })}>View fare estimates</Link> : undefined} /></div>}
          </Panel>
          {trip.vehicle && <>
            {/* Weather/traffic snapshot — explicitly a point-in-time reading */}
            <Panel>
              <p className="flex items-center gap-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
                <Camera className="size-3.5" aria-hidden />
                Conditions when you saved this plan
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground/80">
                {trip.weather?.kind === 'forecast'
                  ? 'The forecast and traffic as they stood when you saved. The forecast can change before you leave.'
                  : 'A snapshot from the moment you saved — not a live reading, and not a forecast.'}
              </p>

              <div className="mt-3 flex flex-col gap-2.5 sm:flex-row">
                <div
                  className={`flex flex-1 items-center gap-2 rounded-xl border px-3 py-2.5 text-sm ${weatherTone(trip.weather?.severityBand)}`}
                >
                  {trip.weatherUnavailable ? (
                    <CloudOff className="size-4 shrink-0" />
                  ) : trip.weather?.severityBand === 'severe' ? (
                    <AlertTriangle className="size-4 shrink-0" />
                  ) : trip.weather?.severityBand === 'moderate' ? (
                    <CloudRain className="size-4 shrink-0" />
                  ) : (
                    <Cloud className="size-4 shrink-0" />
                  )}
                  <div className="min-w-0">
                    {trip.weatherUnavailable || !trip.weather ? (
                      <p className="font-medium">Weather unavailable</p>
                    ) : (
                      <>
                        <p className="font-medium">
                          {trip.weather.temperatureCelsius}°C · {trip.weather.precipitationMmPerHour} mm/h rain
                        </p>
                        <p className="text-xs opacity-75">
                          {getWeatherReadingLabel(trip.weather, trip.timeZone)}
                        </p>
                        <p className="text-xs opacity-75">
                          Wind {trip.weather.windKmh} km/h · {trip.weather.severityBand} impact
                        </p>
                      </>
                    )}
                  </div>
                </div>

                <div
                  className={`flex flex-1 items-center gap-2 rounded-xl border px-3 py-2.5 text-sm ${congestionTone(trip.traffic?.congestionLevel)}`}
                >
                  <TrafficCone className="size-4 shrink-0" />
                  <div className="min-w-0">
                    {trip.trafficUnavailable || !trip.traffic ? (
                      <p className="font-medium">
                        {hasLiveTraffic(trip.country)
                          ? 'Traffic unavailable'
                          : liveTrafficUnavailableMessage(trip.country)}
                      </p>
                    ) : (
                      <>
                        <p className="font-medium">
                          {trip.traffic.congestionLevel.toUpperCase()} traffic ·{' '}
                          {trip.traffic.congestionIndexPercent >= 0 ? '+' : ''}
                          {trip.traffic.congestionIndexPercent}%
                        </p>
                        <p className="text-xs opacity-75">
                          {trip.traffic.durationInTrafficMin} min with traffic
                          {trip.traffic.isPeakHour ? ' · peak hour' : ''}
                        </p>
                      </>
                    )}
                  </div>
                </div>
              </div>
            </Panel>

          </>}
        </div>
      </div>
    </PageContainer>
  )
}
