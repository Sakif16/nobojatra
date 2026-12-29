'use client'

import { ArrowRight, CalendarClock, ChevronRight, MapPin, X } from 'lucide-react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useEffect, useMemo, useRef, useState } from 'react'
import { COUNTRY_CONFIG, formatAmount, formatFare, type CountryCode } from '@/lib/country-config'
import type { RecentTrip, TripHistoryActivityData } from '@/lib/trip-history'
import { readHistoryLocation, writeHistoryLocation, type HistoryLocation, type HistoryView } from '@/lib/history-view'
import { requestJson } from '@/lib/request-error'
import { formatTripDateTime } from '@/lib/trip-time'
import { useLoad } from '@/lib/use-load'
import MonthlySummary, { type InsightsResponse } from '@/components/activity/MonthlySummary'
import { buttonVariants } from '@/components/ui/button'
import PageHeader from '@/components/ui/page-header'
import PageContainer from '@/components/ui/page-container'
import Panel from '@/components/ui/panel'
import SelectField from '@/components/ui/select-field'
import ListRow from '@/components/ui/list-row'
import Chip from '@/components/ui/chip'
import EmptyState from '@/components/ui/empty-state'
import LoadError from '@/components/ui/load-error'
import { SkeletonRows } from '@/components/ui/skeleton'

interface HistoryVehicleOption {
  provider: string
  vehicleType: string
  displayName: string
}

interface HistoryTrip {
  id: string
  country: CountryCode
  originLabel: string
  destinationLabel: string
  vehicleProvider: string | null
  vehicleType: string | null
  vehicleDisplayName: string | null
  fareLow: number | null
  fareHigh: number | null
  fareMid: number | null
  distanceKm: number | null
  durationMin: number | null
  timeZone: string
  /** When the trip is. Null if the record has no date. */
  tripDate: string | null
  selectedAt: string | null
  createdAt: string
}

interface HistorySummary {
  tripCount: number
  totalCost: number
  averageCost: number
  mostUsedVehicle: string | null
  // History can span countries. The cost figures cover only the trips planned
  // in `costCountry`, and `costTripCount` says how many of the listed trips
  // that is — see getTripHistoryPage in lib/trip-history.
  costCountry: CountryCode
  costTripCount: number
}

export interface HistoryResponse {
  trips?: HistoryTrip[]
  summary?: HistorySummary | null
  vehicles?: HistoryVehicleOption[]
  truncated?: boolean
  limit?: number
}

const LOAD_FALLBACK = 'Something went wrong while loading your saved plans. Please try again.'
const SEARCHES_FALLBACK = 'Something went wrong while loading your route searches. Please try again.'
// One empty list, so nothing looks new on every render before the first load.
const NO_VEHICLES: HistoryVehicleOption[] = []

const DATE_PAUSE_MS = 400
// As long as a tab of the app is kept (next.config.ts).
const KEEP_MONTHS_MS = 30_000

const NO_SEARCHES: TripHistoryActivityData = {
  lastSevenDays: [],
  monthlyGroups: [],
  lastSevenDaysTruncated: false,
  monthlyTruncated: false,
}

/** The page loads the tab it opens on. The other one loads when it is chosen. */
type Props = {
  initialPlans?: HistoryResponse
  initialSearches?: TripHistoryActivityData
}

// The two kinds of record this page holds. A saved plan is a trip a vehicle was
// chosen for; a route search is every time routes were looked up, whether or
// not anything came of it. They are separate tabs so a search is never read as
// a plan, let alone as a journey taken.
const VIEWS: Array<{ value: HistoryView; label: string }> = [
  { value: 'plans', label: 'Saved plans' },
  { value: 'searches', label: 'Route searches' },
  { value: 'monthly', label: 'Monthly summary' },
]
const LAST_SEVEN_DAYS_VIEW = 'last-7-days'

const ICONS: Record<string, string> = {
  'uber-go': '🚗',
  'uber-moto': '🛵',
  'uber-premier': '🚙',
  'pathao-bike': '🏍️',
  'pathao-car': '🚕',
  'cng-auto': '🛺',
  'uber-xl': '🚐',
}

function formatActivityMetrics(trip: RecentTrip) {
  const parts: string[] = []

  if (trip.distanceKm !== null) parts.push(`${trip.distanceKm} km`)
  if (trip.durationMin !== null) parts.push(`${trip.durationMin} min`)
  if (trip.stopCount > 0) {
    parts.push(`${trip.stopCount} stop${trip.stopCount === 1 ? '' : 's'}`)
  }
  parts.push(`${trip.passengerCount} passenger${trip.passengerCount === 1 ? '' : 's'}`)

  return parts.join(' · ')
}

/**
 * Origin → destination, stacked on a phone.
 *
 * Side by side, two long addresses each truncate to a handful of characters in
 * a 400px row — "শ্যামলী… → BracU Regist…" names neither place. One per line
 * gives each the full column, with the arrow turned to point down the stack.
 */
function RouteLine({ from, to }: { from: string; to: string }) {
  return (
    <span className="flex min-w-0 flex-col text-sm font-medium text-foreground sm:flex-row sm:items-center sm:gap-2">
      <span className="truncate">{from}</span>
      <ArrowRight className="my-0.5 size-3 shrink-0 rotate-90 text-muted-foreground sm:my-0 sm:size-3.5 sm:rotate-0" />
      <span className="truncate">{to}</span>
    </span>
  )
}

function ActivityRows({ trips }: { trips: RecentTrip[] }) {
  return (
    <Panel padding="sm"><ul className="space-y-1">
      {trips.map((trip) => (
        <li key={trip.id}>
          <ListRow staticRow leading={trip.departureMode === 'scheduled' ? <CalendarClock className="size-4 text-primary" aria-hidden /> : <MapPin className="size-4 text-primary" aria-hidden />}
            title={<RouteLine from={trip.originLabel} to={trip.destinationLabel} />}
            meta={<>{formatTripDateTime(trip.scheduledAt ?? trip.createdAt, trip.timeZone, { weekday: false })} · {formatActivityMetrics(trip)}</>} />
        </li>
      ))}
    </ul></Panel>
  )
}

export default function TripHistoryList({ initialPlans, initialSearches }: Props) {
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [vehicleKey, setVehicleKey] = useState('')
  // In the address, so a month can be linked to and a refresh keeps it.
  const searchParams = useSearchParams()
  const { view, month } = readHistoryLocation(searchParams)
  const [searchPeriod, setSearchPeriod] = useState(LAST_SEVEN_DAYS_VIEW)

  // Kept here so leaving the tab and coming back shows the month at once.
  const [months, setMonths] = useState<{ at: number; loaded: Record<string, InsightsResponse> }>({ at: 0, loaded: {} })

  const hasFilters = Boolean(from || to || vehicleKey)

  // Typing a date changes it once per part, so the plans wait for a pause.
  const [dates, setDates] = useState({ from, to })
  useEffect(() => {
    const timer = setTimeout(() => setDates({ from, to }), DATE_PAUSE_MS)
    return () => clearTimeout(timer)
  }, [from, to])

  const params = new URLSearchParams()
  if (dates.from) params.set('from', dates.from)
  if (dates.to) params.set('to', dates.to)
  if (vehicleKey) {
    const [provider, vehicleType] = vehicleKey.split('::')
    if (provider) params.set('provider', provider)
    if (vehicleType) params.set('vehicleType', vehicleType)
  }
  const query = params.toString()

  // The filter's vehicles don't depend on what is filtered, so they are only
  // asked for once.
  const vehiclesRef = useRef(initialPlans?.vehicles)

  // Everything below belongs to these filters. The totals used to stay up
  // while new ones loaded, and above the error when that failed.
  const { data, failure, loading, latest, retry, regionRef } = useLoad(
    query,
    async (signal) => {
      const known = vehiclesRef.current
      const plans = await requestJson<HistoryResponse>(
        `/api/trip-input/history?${known ? `${query}&vehicles=0` : query}`,
        { signal, fallback: LOAD_FALLBACK },
      )
      vehiclesRef.current = plans.vehicles ?? known
      return { ...plans, vehicles: vehiclesRef.current }
    },
    LOAD_FALLBACK,
    { initial: initialPlans, enabled: view === 'plans' },
  )
  const { data: searches, failure: searchesFailure, loading: searchesLoading, retry: retrySearches, regionRef: searchesRef } = useLoad(
    'searches',
    (signal) => requestJson<TripHistoryActivityData>('/api/trip-input/searches', { signal, fallback: SEARCHES_FALLBACK }),
    SEARCHES_FALLBACK,
    { initial: initialSearches, enabled: view === 'searches' },
  )
  const activityData = searches ?? NO_SEARCHES
  const trips = data?.trips ?? []
  const summary = data?.summary ?? null
  const plansTruncated = data?.truncated ? (data.limit ?? null) : null
  // The filter's own choices stay while its results load.
  const vehicles = latest?.vehicles ?? NO_VEHICLES
  const planCount = summary?.tripCount ?? trips.length
  const plansSubtitle = loading
    ? 'Loading saved plans…'
    : failure
      ? 'Your saved plans could not be shown.'
      : `${planCount} saved plan${planCount === 1 ? '' : 's'}${hasFilters ? ' in these filters' : ''}`

  const vehicleOptions = useMemo(
    () =>
      vehicles.map((v) => ({
        key: `${v.provider}::${v.vehicleType}`,
        label: v.displayName,
      })),
    [vehicles],
  )

  const selectedMonth = useMemo(
    () => activityData.monthlyGroups.find((group) => group.monthKey === searchPeriod) ?? null,
    [activityData.monthlyGroups, searchPeriod],
  )

  const showingLastSevenDays = searchPeriod === LAST_SEVEN_DAYS_VIEW
  const selectedActivityTrips = showingLastSevenDays
    ? activityData.lastSevenDays
    : selectedMonth?.trips ?? []
  const selectedActivityLabel = showingLastSevenDays
    ? 'Last 7 days'
    : selectedMonth?.monthLabel ?? 'Route searches'
  const selectedActivityEmpty = showingLastSevenDays
    ? 'No route searches in the last 7 days.'
    : 'No route searches found for this month.'
  // Each list is capped; say so when the cap was reached, so a missing older
  // search reads as "not loaded" and not as "never happened".
  const searchesTruncated = showingLastSevenDays
    ? activityData.lastSevenDaysTruncated
    : activityData.monthlyTruncated

  // Replaces the address rather than adding to the history, so Back leaves
  // the page.
  function showView(location: HistoryLocation) {
    const search = writeHistoryLocation(location)
    window.history.replaceState(null, '', search ? `${window.location.pathname}?${search}` : window.location.pathname)
  }

  const subtitle = {
    plans: plansSubtitle,
    searches: searchesLoading
      ? 'Loading route searches…'
      : searchesFailure
        ? 'Your route searches could not be shown.'
        : `${selectedActivityTrips.length} route search${selectedActivityTrips.length === 1 ? '' : 'es'} in ${selectedActivityLabel}`,
    monthly: 'Your saved plans, added up month by month.',
  }[view]

  function keepMonth(query: string, loaded: InsightsResponse) {
    setMonths((current) => ({ at: Date.now(), loaded: { ...current.loaded, [query]: loaded } }))
  }

  function clearFilters() {
    setFrom('')
    setTo('')
    setVehicleKey('')
  }

  return (
    <PageContainer>
        <div className="mb-6">
          <PageHeader title="Trip history" back={{ href: '/', label: 'Back to planner' }} subtitle={subtitle} />
        </div>

        {/* Two views of the same history, switched like every other filter in
            the app. Pressed buttons rather than tabs: the tab role promised
            arrow-key movement and linked panels that were never there. */}
        <div role="group" aria-label="Show" className="mb-6 flex flex-wrap gap-2">
          {VIEWS.map((option) => (
            <Chip key={option.value} selected={view === option.value} className="min-h-11" buttonProps={{ onClick: () => {
              if (Date.now() - months.at > KEEP_MONTHS_MS) setMonths({ at: 0, loaded: {} })
              showView({ view: option.value, month: null })
            } }}>
              {option.label}
            </Chip>
          ))}
        </div>

        {view === 'monthly' ? (
          <MonthlySummary month={month} loaded={months.loaded} onLoaded={keepMonth} onMonthChange={(next) => showView({ view: 'monthly', month: next })} />
        ) : view === 'searches' ? (
          <>
            <p className="mb-4 text-sm text-muted-foreground">
              Every time you looked up routes, whether or not you went on to save a plan. A
              search is not a trip taken.
            </p>

            <div ref={searchesRef} tabIndex={-1} className="outline-none">
            {searchesLoading ? (
              <SkeletonRows label="Loading route searches…" />
            ) : searchesFailure ? (
              <LoadError failure={searchesFailure} title="Could not load your route searches" onRetry={retrySearches} />
            ) : (
            <>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              {/* One period control: "Last 7 days" used to be a chip and also
                  the first entry of this list beside it. */}
              <SelectField aria-label="Period" variant="filter" value={searchPeriod} onChange={(e) => setSearchPeriod(e.target.value)}>
                <option value={LAST_SEVEN_DAYS_VIEW}>Last 7 days</option>
                {activityData.monthlyGroups.map((group) => (
                  <option key={group.monthKey} value={group.monthKey}>
                    {group.monthLabel}
                  </option>
                ))}
              </SelectField>

              <span className="rounded-full border border-border bg-secondary px-2.5 py-1 text-xs font-medium text-secondary-foreground">
                {selectedActivityTrips.length} search{selectedActivityTrips.length === 1 ? '' : 'es'}
              </span>
            </div>

            <h2 className="mb-3 text-xl font-semibold text-foreground">
              {selectedActivityLabel}
            </h2>
            {searchesTruncated && (
              <p className="mb-3 rounded-xl border border-border bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
                Only your most recent searches are loaded here. Older ones are kept but not
                shown.
              </p>
            )}
            {selectedActivityTrips.length > 0 ? (
              <ActivityRows trips={selectedActivityTrips} />
            ) : (
              <EmptyState title={selectedActivityEmpty} description="Routes you look up in the planner are listed here." action={<Link href="/" className={buttonVariants({ variant: 'outline', size: 'md', className: 'mt-2' })}>Plan a trip</Link>} />
            )}
            </>
            )}
            </div>
          </>
        ) : (
          <>
        {/* Filters */}
        <Panel className="mb-6 flex flex-wrap items-end gap-3">
          <p className="w-full text-xs text-muted-foreground">
            Dates are when each trip leaves, or when you planned it if it was to leave straight away.
          </p>
          <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
            From
            <input
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
              className="h-11 rounded-xl border border-input bg-background/60 px-3 text-base text-foreground scheme-dark sm:text-sm [&::-webkit-calendar-picker-indicator]:opacity-70 [&::-webkit-calendar-picker-indicator]:brightness-0 [&::-webkit-calendar-picker-indicator]:invert [&::-webkit-calendar-picker-indicator]:hover:opacity-100"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
            To
            <input
              type="date"
              value={to}
              onChange={(e) => setTo(e.target.value)}
              className="h-11 rounded-xl border border-input bg-background/60 px-3 text-base text-foreground scheme-dark sm:text-sm [&::-webkit-calendar-picker-indicator]:opacity-70 [&::-webkit-calendar-picker-indicator]:brightness-0 [&::-webkit-calendar-picker-indicator]:invert [&::-webkit-calendar-picker-indicator]:hover:opacity-100"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-medium text-muted-foreground">
            Vehicle
            <SelectField
              value={vehicleKey}
              onChange={(e) => setVehicleKey(e.target.value)}
            >
              <option value="">All vehicles</option>
              {vehicleOptions.map((option) => (
                <option key={option.key} value={option.key}>
                  {option.label}
                </option>
              ))}
            </SelectField>
          </label>

          {hasFilters && (
            <button
              type="button"
              onClick={clearFilters}
              className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <X className="size-3.5" />
              Clear filters
            </button>
          )}
        </Panel>

        <div ref={regionRef} tabIndex={-1} className="outline-none">
        {plansTruncated !== null && (
          <p className="mb-6 rounded-xl border border-border bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
            Showing your latest {trips.length} saved plans. The figures below cover these
            only; use the filters to reach older ones.
          </p>
        )}

        {/* Summary header */}
        {summary && summary.tripCount > 0 && (
          <Panel className="mb-6">
          {/* Two up on a phone, with the vehicle name given the full row
              underneath — at three across its cell is too narrow to show more
              than "Uber Pre…". order-last keeps the DOM order (and so the
              three-across order) intact from sm up. */}
          <div className="grid grid-cols-2 gap-3 text-center sm:grid-cols-3">
            <div>
              <p className="text-xs text-muted-foreground">Estimated total</p>
              <p className="mt-0.5 text-lg font-bold tabular-nums text-foreground">
                {formatAmount(summary.totalCost, summary.costCountry)}
              </p>
            </div>
            <div className="order-last col-span-2 sm:order-none sm:col-span-1">
              <p className="text-xs text-muted-foreground">Most-used vehicle</p>
              <p className="mt-0.5 truncate text-lg font-bold text-foreground">
                {summary.mostUsedVehicle ?? '—'}
              </p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Average estimate</p>
              <p className="mt-0.5 text-lg font-bold tabular-nums text-foreground">
                {formatAmount(summary.averageCost, summary.costCountry)}
              </p>
            </div>
          </div>
          {/* Only shown once history actually spans more than one country, so
              the common single-country case stays uncluttered. */}
          {summary.costTripCount < summary.tripCount && (
            <p className="mt-3 border-t border-border pt-3 text-center text-xs text-muted-foreground">
              Estimates cover the {summary.costTripCount} of {summary.tripCount} trips planned in{' '}
              {COUNTRY_CONFIG[summary.costCountry].label}. Trips from other countries are listed
              but not totalled, since their fares are in a different currency.
            </p>
          )}
          </Panel>
        )}

        {loading ? (
          <SkeletonRows label="Loading trip history…" />
        ) : failure ? (
          <LoadError failure={failure} title="Could not load your saved plans" onRetry={retry} />
        ) : trips.length === 0 ? (
          hasFilters ? (
            <EmptyState title="No plans match these filters" description="Try other dates or another vehicle." action={<button type="button" onClick={() => { regionRef.current?.focus({ preventScroll: true }); clearFilters() }} className={buttonVariants({ variant: 'outline', size: 'md', className: 'mt-2' })}>Clear filters</button>} />
          ) : (
            <EmptyState title="No saved plans yet" description="Choose a ride on the fares page and save it, and the plan will be listed here." action={<Link href="/" className={buttonVariants({ size: 'md', className: 'mt-2' })}>Plan a trip</Link>} />
          )
        ) : (
          <Panel padding="sm"><ul className="space-y-1">
            {trips.map((trip) => {
              const key = trip.vehicleProvider && trip.vehicleType ? `${trip.vehicleProvider}-${trip.vehicleType}` : ''
              return <li key={trip.id}>
                <ListRow href={`/trip-summary?tripHistoryId=${trip.id}&source=history`}
                  leading={ICONS[key] ?? '🚘'} title={<RouteLine from={trip.originLabel} to={trip.destinationLabel} />}
                  meta={<>{trip.tripDate ? formatTripDateTime(trip.tripDate, trip.timeZone, { weekday: false }) : 'Date not recorded'}{trip.vehicleDisplayName && ` · ${trip.vehicleDisplayName}`}{trip.distanceKm != null && ` · ${trip.distanceKm} km`}{trip.durationMin != null && ` · ${trip.durationMin} min`}{trip.selectedAt && <span className="block">Saved on {formatTripDateTime(trip.selectedAt, trip.timeZone, { weekday: false })}</span>}</>}
                  trailing={<span className="flex items-center gap-2"><span className="text-sm font-semibold tabular-nums text-foreground">{trip.fareLow != null && trip.fareHigh != null ? formatFare(trip.fareLow, trip.fareHigh, trip.country) : '—'}</span><ChevronRight className="size-4 text-muted-foreground" aria-hidden /></span>} />
              </li>
            })}
          </ul></Panel>
        )}
        </div>
          </>
        )}
      </PageContainer>
  )
}
