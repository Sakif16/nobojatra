import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import TripSummary, { type TripSummaryResponse } from '@/components/TripSummary'
import { loadForPage } from '@/lib/page-data'
import { getRequestSession } from '@/lib/request-context'
import { getTripSummary } from '@/lib/trip-history'

export const metadata: Metadata = { title: 'Trip plan' }

interface Props {
  searchParams: Promise<{ source?: string; tripHistoryId?: string }>
}

export default async function TripSummaryPage({ searchParams }: Props) {
  const session = await getRequestSession()

  if (!session) redirect('/signin')

  const params = await searchParams
  const tripHistoryId = params.tripHistoryId?.trim()
  const source = params.source?.trim()

  if (!tripHistoryId) redirect('/')

  const initial = await loadForPage<TripSummaryResponse>('trip-summary', async () => {
    const trip = await getTripSummary(session.user.id, tripHistoryId)
    return trip && { trip }
  })

  return <TripSummary tripHistoryId={tripHistoryId} initial={initial} viewMode={source === 'history' ? 'history' : 'confirmed'} />
}
