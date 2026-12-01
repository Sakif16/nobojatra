'use client'

import { AlertTriangle, Cloud, CloudOff, CloudRain, TrafficCone } from 'lucide-react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import dynamic from 'next/dynamic'
import { useMemo, useRef, useState } from 'react'
import {
  COUNTRY_CONFIG,
  DEFAULT_COUNTRY,
  formatAmount,
  formatFare,
  type CountryCode,
} from '@/lib/country-config'
import type { ServerFeatures } from '@/lib/env'
import { describeTrafficUnavailable, describeWeatherUnavailable } from '@/lib/feature-messages'
import { useServerFeatures } from '@/components/features/FeatureProvider'
import FareFilterPanel from '@/components/fares/FareFilterPanel'
import {
  countFilters,
  filterRides,
  getActiveFilters,
  getFilterChoices,
  NO_FILTERS,
  readFareView,
  writeFareView,
  type FareView,
} from '@/lib/fare-filters'
import { rankShownFares, type FareRanking } from '@/lib/fare-ranking'
import { hasTolls } from '@/lib/route-comparison'
import { getFareSourceLabel } from '@/lib/fare-source'
import {
  describeUnavailable,
  FARE_SORT_OPTIONS,
  hasCapacityExclusion,
  sortFareOptions,
} from '@/lib/fare-sorting'
import type { RankingSummary, RiskBasis, TravelPriority } from '@/lib/ranking-core'
import { describeCloseCall, describeFareOverlap, describeRanking, describeRankingDetails, describeTimeExclusion, explainRide } from '@/lib/ranking-text'
import { requestJson, toRequestFailure } from '@/lib/request-error'
import { ROUTE_COLORS, TRAFFIC_LEVEL_LABELS, type LatLng, type RouteResult, type TripTrafficResult } from '@/lib/routing'
import { useLoad } from '@/lib/use-load'
import {
  FORECAST_ADVISORY,
  getWeatherReadingLabel,
  WEATHER_SEVERITY_LIMITS,
} from '@/lib/weather-reading'
import { cn } from '@/lib/utils'
import BackLink from "@/components/BackLink";
import { buttonVariants } from "@/components/ui/button";
import Chip from "@/components/ui/chip";
import EstimateNotes from "@/components/EstimateNotes";
import MapShell, { MAP_OVERLAY_RESERVE } from '@/components/layout/MapShell'
import ListRow from '@/components/ui/list-row'
import Panel from '@/components/ui/panel'
import Pill from '@/components/ui/pill'
import EmptyState from '@/components/ui/empty-state'
import LoadError from '@/components/ui/load-error'
import { SkeletonRows } from '@/components/ui/skeleton'

const RouteMap = dynamic(() => import('@/components/map/RouteMap'), {
  ssr: false,
  loading: () => (
    <div className="flex h-full w-full items-center justify-center bg-(--map-background) text-sm text-muted-foreground">
      Loading map…
    </div>
  ),
})

const LOAD_FALLBACK = 'Something went wrong while working out fares. Please try again.'
const SAVE_FALLBACK = 'Could not save this plan. Please try again.'
// One empty list, so an unloaded page doesn't look like new results each time.
const NO_RESULTS: FareOption[] = []

type WeatherBand = 'low' | 'moderate' | 'severe'

interface FareAdjustment {
  multiplier: number
  weatherMultiplier: number
  trafficMultiplier: number
  peakHourMultiplier: number
  notes: string[]
}

interface FareOption {
  provider: string
  vehicleType: string
  displayName: string
  maxPassengers: number
  comfortScore: number
  eligible: boolean
  weatherRestricted?: boolean
  weatherBlocked?: boolean
  restrictionReason?: string | null
  fare: { low: number; mid: number; high: number }
  // 'rate_card' means the live provider quote was unavailable and this is a
  // local estimate; fareSourceNote explains why.
  fareSource?: 'pathao_api' | 'rate_card'
  fareSourceNote?: string | null
  fareAdjustment?: FareAdjustment | null
  /** Its place in the "Best overall" order; null when it cannot be used. */
  ranking?: FareRanking | null
}

type RiskBand = 'low' | 'moderate' | 'high'

interface FareTripSummary {
  originLabel: string
  destinationLabel: string
  distanceKm: number
  travelDurationMin?: number
  dwellDurationMin?: number
  durationMin: number
  passengers: number
  /** From 0 to 1. Absent when it isn't known. */
  tollShare?: number
}

interface FareWeather {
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

interface FareMapPoint extends LatLng {
  label: string
}

interface FareMap {
  origin: FareMapPoint | null
  destination: FareMapPoint | null
  traffic?: TripTrafficResult | null
  stops: FareMapPoint[]
  route: {
    id: string
    coords: [number, number][]
    legs: RouteResult['legs']
    distanceKm: number
    travelDurationMin?: number
    dwellDurationMin?: number
    durationMin: number
  }
}

interface FaresApiResponse {
  country?: CountryCode
  results?: FareOption[]
  trip?: FareTripSummary
  map?: FareMap | null
  weather?: FareWeather | null
  weatherUnavailable?: boolean
  /** The live traffic reading, when there was one. */
  congestion?: object | null
  trafficUnavailable?: boolean
  timeZone?: string
  /** How the options were compared, and whether they could be. */
  rankingSummary?: RankingSummary
  /** The priority from the user's profile. */
  scoringPriority?: TravelPriority
}

const ICONS: Record<string, string> = {
  'uber-go': '🚗',
  'uber-moto': '🛵',
  'uber-premier': '🚙',
  'pathao-bike': '🏍️',
  'pathao-car': '🚕',
  'cng-auto': '🛺',
  'uber-xl': '🚐',
}

const PRIORITIES: Array<{ value: TravelPriority; label: string }> = [
  { value: 'time', label: 'Time' },
  { value: 'cost', label: 'Cost' },
  { value: 'comfort', label: 'Comfort' },
]

const getKey = (option: { provider: string; vehicleType: string }) => `${option.provider}-${option.vehicleType}`

const STARS = (n: number) => '★'.repeat(n) + '☆'.repeat(5 - n)

const WEATHER_STATS: { label: string; format: (weather: FareWeather) => string }[] = [
  {
    label: 'Temp',
    format: (w) =>
      Number.isFinite(w.temperatureCelsius) ? `${w.temperatureCelsius}°C` : '—',
  },
  { label: 'Rain', format: (w) => `${w.precipitationMmPerHour} mm/h` },
  { label: 'Wind', format: (w) => `${w.windKmh} km/h` },
  {
    label: 'Visibility',
    format: (w) =>
      w.visibilityMeters == null
        ? '—'
        : w.visibilityMeters >= 1000
          ? `${Math.round(w.visibilityMeters / 100) / 10} km`
          : `${w.visibilityMeters} m`,
  },
]

// `source` is a persisted enum whose "dhaka_fallback" value predates multi-
// country support, so the stored name stays while the label names whichever
// country's fallback point was actually used.
function getWeatherSourceLabel(weather: FareWeather, country: CountryCode) {
  return weather.source === 'route_midpoint'
    ? 'route midpoint'
    : `${COUNTRY_CONFIG[country].label} fallback`
}

function getWeatherTitle(
  weather: FareWeather | null,
  unavailable: boolean,
  features: ServerFeatures,
) {
  if (unavailable) return describeWeatherUnavailable(features)
  if (!weather) return null
  // A forecast restricts nothing, so it is not titled as a restriction.
  if (weather.kind === 'forecast') {
    if (weather.severityBand === 'severe') return 'Severe weather forecast'
    if (weather.severityBand === 'moderate') return 'Moderate weather forecast'
    return 'Low weather impact forecast'
  }
  if (weather.severityBand === 'severe') return 'Severe weather restrictions'
  if (weather.severityBand === 'moderate') return 'Moderate weather caution'
  return 'Low weather impact'
}

/** Only the no-data case needs prose now — readings render as stats instead. */
function getWeatherDescription(unavailable: boolean) {
  return unavailable
    ? 'Showing normal fare estimates without weather restrictions.'
    : null
}

function getWeatherIcon(weather: FareWeather | null, unavailable: boolean) {
  if (unavailable) return <CloudOff className="size-4" />
  if (weather?.severityBand === 'severe') return <AlertTriangle className="size-4" />
  if (weather?.severityBand === 'moderate') return <CloudRain className="size-4" />
  return <Cloud className="size-4" />
}

function getWeatherClassName(weather: FareWeather | null, unavailable: boolean) {
  if (unavailable) {
    return 'border-border bg-muted/60 text-muted-foreground'
  }

  if (weather?.severityBand === 'severe') {
    return 'border-destructive/30 bg-destructive/10 text-destructive'
  }

  if (weather?.severityBand === 'moderate') {
    return 'border-primary/30 bg-primary/10 text-primary'
  }

  return 'border-border bg-card text-muted-foreground'
}

function scoreLabel(score: number) {
  if (!Number.isFinite(score)) return '0'
  return String(Math.max(0, Math.min(100, Math.round(score * 100))))
}

// A band nothing was measured for gets no colour: green would read as "safe".
function riskBadgeClass(band: RiskBand, basis: RiskBasis) {
  if (basis === 'none') return 'border-border bg-muted text-muted-foreground'
  if (band === 'high') return 'border-destructive/30 bg-destructive/10 text-destructive'
  if (band === 'moderate') return 'border-primary/30 bg-primary/10 text-primary'
  return 'border-emerald-400/30 bg-emerald-400/10 text-emerald-400'
}

// Named for what it was worked out from: without traffic it is a weather risk.
function riskBadgeLabel(band: RiskBand, basis: RiskBasis) {
  if (basis === 'none') return 'Risk not assessed'
  const level = band === 'high' ? 'High' : band === 'moderate' ? 'Moderate' : 'Low'
  if (basis === 'weather') return `${level} weather risk`
  if (basis === 'traffic') return `${level} traffic risk`
  return `${level} risk`
}

function bestForClass(tag: FareRanking['bestFor']) {
  if (tag === 'Speed') return 'bg-sky-400/15 text-sky-400'
  if (tag === 'Budget') return 'bg-emerald-400/15 text-emerald-400'
  if (tag === 'Comfort') return 'bg-violet-400/15 text-violet-400'
  return 'bg-secondary text-secondary-foreground'
}

function getFareAdjustmentLabel(adjustment: FareAdjustment | null | undefined) {
  if (!adjustment || adjustment.notes.length === 0) return null

  const notes = adjustment.notes.slice(0, 2).join(' · ')
  const more = adjustment.notes.length > 2 ? ` · +${adjustment.notes.length - 2} more` : ''

  return `Condition adjusted x${adjustment.multiplier.toFixed(2)}: ${notes}${more}`
}

export default function FareResults({ tripHistoryId, routeId }: {
  tripHistoryId: string; routeId: string
}) {
  const { data, failure, loading, retry, regionRef } = useLoad(
    JSON.stringify([tripHistoryId, routeId]),
    (signal) => requestJson<FaresApiResponse>('/api/fares', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tripHistoryId, routeId }),
      signal,
      fallback: LOAD_FALLBACK,
    }),
    LOAD_FALLBACK,
  )
  // The trip's country, from the API rather than from context: this page
  // prices a stored trip, which keeps the country it was planned in even after
  // the user switches. Defaults until the response lands.
  const country = data?.country ?? DEFAULT_COUNTRY
  const results = Array.isArray(data?.results) ? data.results : NO_RESULTS
  const trip = data?.trip ?? null
  const map = data?.map ?? null
  const traffic = map?.traffic ?? null
  const weather = data?.weather ?? null
  const weatherUnavailable = Boolean(data?.weatherUnavailable)
  const timeZone = data?.timeZone ?? COUNTRY_CONFIG[country].timeZone
  const trafficUnavailable = Boolean(data?.trafficUnavailable)
  const rankingSummary = data?.rankingSummary ?? null
  const features = useServerFeatures()
  const [selected, setSelected] = useState<string | null>(null)
  // Says that a filter hid the selected ride.
  const [notice, setNotice] = useState<string | null>(null)
  const ridesRef = useRef<HTMLDivElement>(null)
  // The address holds the order, priority and filters, so a refresh or coming
  // back to the page keeps them.
  const searchParams = useSearchParams()
  const view = useMemo(() => readFareView(searchParams), [searchParams])
  const { sort } = view
  const [confirming, setConfirming] = useState(false)
  const [confirmError, setConfirmError] = useState<string | null>(null)
  const router = useRouter()

  // Trip history stores leg splits only for multi-stop trips, so a direct route
  // arrives with none — draw it as a single leg rather than an empty map.
  const mapRoutes = useMemo<RouteResult[]>(() => {
    if (!map || map.route.coords.length === 0) return []

    const legs = map.route.legs.length
      ? map.route.legs
      : [
          {
            startIndex: 0,
            endIndex: map.route.coords.length - 1,
            color: ROUTE_COLORS[0],
            distanceKm: map.route.distanceKm,
            durationMin: map.route.durationMin,
          },
        ]

    return [
      {
        id: map.route.id,
        rank: 1,
        coords: map.route.coords,
        distanceKm: map.route.distanceKm,
        travelDurationMin: map.route.travelDurationMin,
        dwellDurationMin: map.route.dwellDurationMin,
        durationMin: map.route.durationMin,
        legs,
      },
    ]
  }, [map])

  const canShowMap =
    map?.origin != null && map?.destination != null && mapRoutes.length > 0

  const passengers = trip?.passengers ?? 1
  // Every ride that can be used for this trip, and those the filters keep.
  const available = results.filter((result) => result.eligible && !result.weatherBlocked)
  const hasWeatherReading = weather !== null
  const activeFilters = getActiveFilters(available, view.filters, hasWeatherReading)
  const filterCount = countFilters(activeFilters)
  const kept = filterRides(available, activeFilters)
  const isFiltered = kept.length < available.length
  const profilePriority = data?.scoringPriority ?? 'time'
  const priority = view.priority ?? profilePriority
  // Ranked again for the rides shown, from what the server sent.
  const { options: rankedOptions, ranked: rankedRides, summary: shownSummary } = rankShownFares(kept, {
    priority,
    hasTrafficReading: Boolean(data?.congestion),
    hasWeatherReading,
    isFiltered,
  })
  const shown = sortFareOptions(rankedOptions, sort)
  const countLabel = isFiltered
    ? `${shown.length} of ${available.length} rides`
    : `${available.length} ride${available.length === 1 ? '' : 's'}`
  const unavailable = results.filter((result) => !result.eligible || result.weatherBlocked)
  const weatherTitle = getWeatherTitle(weather, weatherUnavailable, features)
  const weatherDescription = getWeatherDescription(weatherUnavailable)
  // Only a ride that is shown can be selected, so a hidden one can't be saved.
  const selectedOption = shown.find((v) => getKey(v) === selected) ?? null
  // Whatever hid it, including the Back button, it stays deselected.
  if (data && selected !== null && !selectedOption) {
    const hidden = available.find((v) => getKey(v) === selected)
    setSelected(null)
    setConfirmError(null)
    setNotice(hidden ? `${hidden.displayName} is hidden by your filters, so it's no longer selected.` : null)
  }
  // Scores and tags only mean something against another option, and when
  // something tells them apart.
  const showRanking = sort === 'best' && shown.length > 1 && shownSummary.comparable
  const canRank = available.length > 1 && rankingSummary?.comparable === true
  // With too few rides shown to compare, the whole list says why time can't be.
  const timeExclusion = describeTimeExclusion(shown.length > 1 || !rankingSummary ? shownSummary : rankingSummary)
  const rankingBasis: RiskBasis = available.find((v) => v.ranking)?.ranking?.riskBasis
    ?? (weather && data?.congestion ? 'weather_and_traffic' : weather ? 'weather' : data?.congestion ? 'traffic' : 'none')
  const formatMoney = (amount: number) => formatAmount(amount, country)
  const closeCall = showRanking ? describeCloseCall(rankedRides, shownSummary, formatMoney) : null
  const fareOverlap = showRanking ? describeFareOverlap(rankedRides, shownSummary) : null
  const rankingDetails = showRanking
    ? describeRankingDetails(shownSummary, rankingBasis, { forThisTrip: priority !== profilePriority })
    : null
  const explanations = new Map(showRanking
    ? rankedRides.map((ride) => [getKey(ride), explainRide(ride, rankedRides, shownSummary, formatMoney, { isFiltered })])
    : [])

  /**
   * Changes the order, priority or filters. This replaces the address rather
   * than adding to the history, so Back leaves the page instead of undoing
   * one filter at a time. It reads the address itself, because two quick
   * changes can both come before the page has seen the first.
   */
  function changeView(change: (current: FareView) => FareView) {
    const { pathname, search } = window.location
    setNotice(null)
    window.history.replaceState(null, '', `${pathname}?${writeFareView(search, change(readFareView(new URLSearchParams(search))))}`)
  }

  function clearFilters() {
    // The button that was pressed is about to go, so focus moves to the rides.
    ridesRef.current?.focus({ preventScroll: true })
    changeView((current) => ({ ...current, filters: NO_FILTERS }))
  }

  async function handleConfirm() {
    if (!selectedOption) return
    setConfirming(true)
    setConfirmError(null)

    try {
      const saved = await requestJson<{ tripHistoryId: string }>('/api/trip-input/select', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tripHistoryId,
          routeId,
          provider: selectedOption.provider,
          vehicleType: selectedOption.vehicleType,
        }),
        fallback: SAVE_FALLBACK,
      })

      window.dispatchEvent(new Event('notifications:refresh'))
      router.push(`/trip-summary?tripHistoryId=${saved.tripHistoryId}`)
    } catch (error) {
      setConfirmError(toRequestFailure(error, SAVE_FALLBACK).message)
      setConfirming(false)
    }
  }

  return (
    <main className="flex-1">
      <MapShell
        sidebar={<>
          {/* Back to this trip's routes on the planner, with the route still
              selected. */}
          <BackLink href={`/?${new URLSearchParams({ tripHistoryId, routeId })}`} label="Back to route" />
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-foreground">Fare estimates</h1>
            {/* Place names only, like the planner: full search addresses ran
                to five lines here. The full ones are in the tooltip. */}
            {trip && <p className="mt-2 text-sm text-muted-foreground" title={`${trip.originLabel} → ${trip.destinationLabel}`}>
              {trip.originLabel.split(',')[0].trim()} → {trip.destinationLabel.split(',')[0].trim()} · {trip.distanceKm} km · {trip.durationMin} min · {trip.passengers} passenger{trip.passengers === 1 ? '' : 's'}
            </p>}
            {!loading && results.length > 0 && <p className="mt-1 text-xs text-muted-foreground">
              {COUNTRY_CONFIG[country].label} · fares in {COUNTRY_CONFIG[country].currency}
            </p>}
            <EstimateNotes className="mt-2" />
            {trip && hasTolls(trip) && <p className="mt-2 flex items-start gap-1.5 text-xs text-foreground">
              <AlertTriangle className="mt-px size-3.5 shrink-0 text-primary" aria-hidden />
              <span>This route includes tolls. Fare estimates may not include them, and a driver may take another route.</span>
            </p>}
            {!loading && (traffic || trafficUnavailable) && (
              <p className="mt-2 flex items-start gap-1.5 text-xs text-muted-foreground">
                <TrafficCone className="mt-px size-3.5 shrink-0" aria-hidden />
                {traffic ? (
                  <span>{TRAFFIC_LEVEL_LABELS[traffic.totals.congestionLevel]} · {Math.ceil(traffic.totals.durationInTrafficSec / 60)} min drive time with traffic</span>
                ) : (
                  <span>{describeTrafficUnavailable(country, features)} Fares include no traffic adjustment.</span>
                )}
              </p>
            )}
          </div>
          <div ref={regionRef} tabIndex={-1} className="flex flex-col gap-4 outline-none">
          {loading ? <SkeletonRows label="Calculating fares…" /> : failure ? (
            <LoadError failure={failure} title="Could not load fares" notFoundTitle="Trip or route not found" onRetry={retry} back={{ href: '/', label: 'Back to planner' }} />
          ) : results.length === 0 ? (
            <EmptyState title="No fares available" description="We could not find any services for this trip. Try a different route or place." action={<Link href={`/?${new URLSearchParams({ tripHistoryId, routeId })}`} className={buttonVariants({ variant: 'outline', size: 'md', className: 'mt-2' })}>Change the trip</Link>} />
          ) : <>
            {weatherTitle && <details className={cn('rounded-xl border px-3 py-2.5', getWeatherClassName(weather, weatherUnavailable))}>
              <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <span aria-hidden="true">{getWeatherIcon(weather, weatherUnavailable)}</span>
                <span className="min-w-0 flex-1">{weatherTitle}</span>
                {weather && <Pill className="border border-current/30 bg-transparent text-current tabular-nums">{weather.severityScore}/10</Pill>}
                <span aria-hidden="true">⌄</span><span className="sr-only">Show weather details</span>
              </summary>
              {weather ? <>
                <dl className="mt-3 grid grid-cols-2 gap-2 text-xs">
                  {WEATHER_STATS.map((stat) => <div key={stat.label}><dt className="opacity-70">{stat.label}</dt><dd className="mt-0.5 font-medium tabular-nums">{stat.format(weather)}</dd></div>)}
                </dl>
                <p className="mt-2 text-xs opacity-80">{getWeatherReadingLabel(weather, timeZone)}, {weather.kind === 'forecast' ? 'for the' : 'measured at the'} {getWeatherSourceLabel(weather, country)}</p>
                {weather.kind === 'forecast' && <p className="mt-1.5 text-xs opacity-80">{FORECAST_ADVISORY}</p>}
                <p className="mt-1.5 text-xs opacity-80">{WEATHER_SEVERITY_LIMITS}</p>
              </> : weatherDescription && <p className="mt-2 text-xs">{weatherDescription}</p>}
            </details>}

            {available.length > 0 ? <>
              <div>
                <h2 className="sr-only">Rides</h2>
                <div role="group" aria-label="Sort options" className="flex flex-wrap gap-2">
                  {FARE_SORT_OPTIONS.map((option) => <Chip key={option.value} selected={sort === option.value} buttonProps={{ disabled: confirming, onClick: () => changeView((current) => ({ ...current, sort: option.value })) }}>{option.label}</Chip>)}
                </div>
                {sort === 'best' && canRank && <div className="mt-3">
                  <div role="group" aria-label="Priority for this trip" className="flex flex-wrap items-center gap-2">
                    <span aria-hidden="true" className="text-xs font-medium text-muted-foreground">Priority</span>
                    {PRIORITIES.map((option) => <Chip key={option.value} selected={priority === option.value} buttonProps={{
                      disabled: confirming,
                      // Choosing the Profile setting goes back to following it.
                      onClick: () => changeView((current) => ({ ...current, priority: option.value === profilePriority ? null : option.value })),
                    }}>{option.label}{option.value === 'time' && timeExclusion ? ` (${timeExclusion})` : ''}</Chip>)}
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">For this trip only. Your Profile setting stays the same.</p>
                </div>}
                <div className="mt-3">
                  <FareFilterPanel
                    choices={getFilterChoices(available, hasWeatherReading)}
                    active={activeFilters}
                    // From the filters having an effect, so a chip always does what it shows.
                    onChange={(change) => changeView((current) => ({
                      ...current,
                      filters: change(getActiveFilters(available, current.filters, hasWeatherReading)),
                    }))}
                    disabled={confirming}
                    formatMoney={formatMoney}
                    countLabel={countLabel}
                    shownCount={shown.length}
                  />
                </div>
                <div className="mt-2 flex min-h-9 flex-wrap items-center justify-between gap-2">
                  {/* Always on the page, so a change to it is announced. */}
                  <div role="status" className="min-w-0 flex-1 text-xs text-muted-foreground">
                    <p className="font-medium text-foreground">{countLabel}</p>
                    {notice && <p className="mt-0.5">{notice}</p>}
                  </div>
                  {filterCount > 0 && shown.length > 0 && <button type="button" disabled={confirming} onClick={clearFilters} className={buttonVariants({ variant: 'ghost', size: 'lg' })}>Clear filters</button>}
                </div>
              </div>
              <div ref={ridesRef} tabIndex={-1} className="-mt-2 flex flex-col gap-2 outline-none">
              {shown.length === 0 ? (
                <EmptyState title="No rides match these filters" description="Try a higher fare or fewer filters." action={<button type="button" disabled={confirming} onClick={clearFilters} className={buttonVariants({ variant: 'outline', size: 'md', className: 'mt-2' })}>Clear filters</button>} />
              ) : <>
              {(closeCall || sort === 'best') && <div>
                {closeCall && <p className="mb-2 rounded-xl border border-primary/30 bg-primary/10 px-3 py-2 text-xs leading-snug text-foreground">
                  <span className="font-semibold">Close call.</span> {closeCall}
                </p>}
                {sort === 'best' && <p className="text-xs leading-snug text-muted-foreground">
                  {shown.length > 1
                    ? describeRanking(shownSummary, { shownCount: isFiltered ? shown.length : undefined })
                    : isFiltered
                      ? 'Only one ride matches your filters, so there is nothing to rank it against.'
                      : 'Only one option fits this trip, so there is nothing to rank it against.'}
                  {fareOverlap && ` ${fareOverlap}`}
                </p>}
                {/* Kept short above, so the rides stay on the first screen. */}
                {rankingDetails && <details className="mt-1 text-xs leading-snug text-muted-foreground">
                  <summary className="w-fit cursor-pointer rounded py-1 font-medium text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">How this works</summary>
                  <p className="mt-1">{rankingDetails}</p>
                </details>}
              </div>}
              <div className="space-y-2">
                {shown.map((v) => {
                  const key = getKey(v)
                  const isSelected = selected === key
                  const adjustmentLabel = getFareAdjustmentLabel(v.fareAdjustment)
                  return <ListRow key={key} selected={isSelected} disabled={confirming} onClick={() => { setSelected(isSelected ? null : key); setConfirmError(null); setNotice(null) }}
                    leading={<span aria-hidden="true">{ICONS[key] ?? '🚘'}</span>}
                    title={v.displayName}
                    pill={showRanking && v.ranking?.closeCall ? <Pill>Close call</Pill> : showRanking && v.ranking?.rank === 1 ? <Pill>{isFiltered ? `Best of the ${shown.length} shown` : '#1'}</Pill> : undefined}
                    meta={<>
                      <span className="block"><span aria-hidden="true">{STARS(v.comfortScore)}</span><span className="sr-only">Comfort rating {v.comfortScore} out of 5</span> · Capacity: {v.maxPassengers}{showRanking && v.ranking ? ` · est. ${v.ranking.adjustedDurationMin} min` : ''}</span>
                      {explanations.get(key) && <span className="mt-1 block text-foreground/80">{explanations.get(key)}</span>}
                      {showRanking && v.ranking && <span className="mt-1 flex flex-wrap gap-1">
                        <Pill className={cn('border text-[10px]', riskBadgeClass(v.ranking.riskBand, v.ranking.riskBasis))}>{riskBadgeLabel(v.ranking.riskBand, v.ranking.riskBasis)}</Pill>
                        <Pill className="text-[10px]">Score {scoreLabel(v.ranking.score)}</Pill>
                        {v.ranking.bestFor && <Pill className={cn('text-[10px]', bestForClass(v.ranking.bestFor))}>Best for {v.ranking.bestFor}{isFiltered ? ' of those shown' : ''}</Pill>}
                        {v.ranking.pros.map((pro) => <Pill key={`pro-${pro}`} className="bg-emerald-400/10 text-[10px] text-emerald-400">+ {pro}</Pill>)}
                        {v.ranking.cons.map((con) => <Pill key={`con-${con}`} className="bg-destructive/10 text-[10px] text-destructive">− {con}</Pill>)}
                      </span>}
                      {v.fareSourceNote && <span className="mt-1 block">{v.fareSourceNote}</span>}
                      {v.weatherRestricted && v.restrictionReason && <span className="mt-1 block text-primary">{v.restrictionReason}</span>}
                      {adjustmentLabel && <span className="mt-1 block text-primary">{adjustmentLabel}</span>}
                    </>}
                    trailing={<span className="block text-right"><span className="block text-sm font-semibold tabular-nums text-foreground">{formatFare(v.fare.low, v.fare.high, country)}</span>{getFareSourceLabel(v.fareSource) && <span className="block text-[10px] text-muted-foreground">{getFareSourceLabel(v.fareSource)}</span>}</span>}
                  />
                })}
              </div>
              </>}
              </div>
            </> : <EmptyState title="No services available right now" description="Passenger capacity or weather restrictions block every option." />}

            {unavailable.length > 0 && <section aria-labelledby="unavailable-heading" className="mt-2">
              <h2 id="unavailable-heading" className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Unavailable</h2>
              {hasCapacityExclusion(unavailable) && <p className="mb-2 text-xs text-muted-foreground">Some vehicles are too small for {passengers} passenger{passengers === 1 ? '' : 's'}. <Link href={`/?${new URLSearchParams({ tripHistoryId, routeId })}`} className="font-medium text-primary hover:underline">Change the passenger count in the planner</Link>.</p>}
              <div className="space-y-2">
                {unavailable.map((v) => <ListRow key={`${v.provider}-${v.vehicleType}`} disabled className="opacity-60"
                  leading={<span aria-hidden="true">{ICONS[`${v.provider}-${v.vehicleType}`] ?? '🚘'}</span>}
                  title={v.displayName} meta={describeUnavailable(v, passengers)}
                  trailing={<span className="text-sm font-semibold tabular-nums text-muted-foreground line-through">{formatFare(v.fare.low, v.fare.high, country)}</span>} />)}
              </div>
            </section>}
          </>}
          </div>
        </>}
        map={canShowMap && map?.origin && map?.destination ? (
          <RouteMap square choreographed country={country} origin={map.origin} destination={map.destination}
            stops={map.stops} routes={mapRoutes} activeRouteId={map.route.id} traffic={traffic}
            overlayReserve={selectedOption ? MAP_OVERLAY_RESERVE : null} />
        ) : <div className="flex h-full items-center justify-center bg-muted text-sm text-muted-foreground">{loading ? 'Loading map…' : failure ? 'The map could not be loaded.' : 'Map unavailable for this trip.'}</div>}
        overlay={selectedOption && <section aria-label="Selected fare details" className="planner-fade-up">
          <Panel className="bg-card/95 shadow-lg backdrop-blur">
            <h2 className="text-base font-semibold text-foreground">{selectedOption.displayName}</h2>
            <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">{formatFare(selectedOption.fare.low, selectedOption.fare.high, country)}</p>
            {getFareSourceLabel(selectedOption.fareSource) && <p className="mt-1 text-xs text-muted-foreground">{getFareSourceLabel(selectedOption.fareSource)}</p>}
            {showRanking && selectedOption.ranking && <p className="mt-3 text-sm font-medium text-foreground">{selectedOption.ranking.closeCall ? 'Close call' : isFiltered ? `#${selectedOption.ranking.rank} of the ${shown.length} shown` : `#${selectedOption.ranking.rank} overall`} · Score {scoreLabel(selectedOption.ranking.score)} / 100</p>}
            {confirmError && <p role="alert" className="mt-3 text-xs text-destructive">{confirmError}</p>}
            <button type="button" onClick={handleConfirm} disabled={confirming} className={buttonVariants({ size: 'form', className: 'mt-4' })}>{confirming ? 'Saving…' : 'Save plan'}</button>
            <p className="mt-2 text-center text-xs text-muted-foreground">This saves your choice. It does not book a ride.</p>
          </Panel>
        </section>}
      />
    </main>
  )
}
