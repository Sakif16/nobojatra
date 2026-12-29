import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import TripHistoryList, { type HistoryResponse } from '@/components/TripHistoryList'
import { getHistoryPlans } from '@/lib/history-plans'
import { readHistoryLocation } from '@/lib/history-view'
import { loadForPage } from '@/lib/page-data'
import { getRequestSession } from '@/lib/request-context'
import { getTripHistoryActivityData, type TripHistoryActivityData } from '@/lib/trip-history'

export const metadata: Metadata = { title: 'Trip history' }

interface Props {
  searchParams: Promise<{ view?: string | string[] }>
}

export default async function TripHistoryPage({ searchParams }: Props) {
  const session = await getRequestSession()

  if (!session) {
    redirect('/signin')
  }

  const userId = session.user.id
  const params = new URLSearchParams([['view', String((await searchParams).view ?? '')]])
  const { view } = readHistoryLocation(params)

  // Only the tab being opened. The others load when they are chosen.
  const [initialPlans, initialSearches] = await Promise.all([
    view === 'plans'
      ? loadForPage<HistoryResponse>('trip-history', () => getHistoryPlans(userId))
      : undefined,
    view === 'searches'
      ? loadForPage<TripHistoryActivityData>('route-searches', () => getTripHistoryActivityData(userId))
      : undefined,
  ])

  return <TripHistoryList initialPlans={initialPlans} initialSearches={initialSearches} />
}
