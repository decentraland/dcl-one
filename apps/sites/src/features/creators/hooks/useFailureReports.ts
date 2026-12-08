import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { captureError } from '@/data/lib/creators/monitoring'
import { domainOf } from '@/data/lib/creators/queryKeys'
import { isExpectedWalletError } from '@/data/lib/creators/walletErrors'

const SITE_DOMAINS = new Set(['chrome'])

export function useFailureReports(): void {
  const client = useQueryClient()
  useEffect(() => {
    const stopQueries = client.getQueryCache().subscribe(event => {
      if (event.type !== 'updated' || event.action.type !== 'error') return
      const { error } = event.action
      const domain = domainOf(event.query.queryKey)
      const status = (error as { status?: unknown } | null)?.status
      if ((domain && SITE_DOMAINS.has(domain)) || isExpectedWalletError(error)) return
      captureError(error, {
        flow: 'query',
        query_key: domain,
        ...(typeof status === 'number' ? { http_status: status } : {})
      })
    })
    const stopMutations = client.getMutationCache().subscribe(event => {
      if (event.type !== 'updated' || event.action.type !== 'error') return
      const { error } = event.action
      if (isExpectedWalletError(error)) return
      captureError(error, { flow: 'mutation', mutation_key: domainOf(event.mutation.options.mutationKey) })
    })
    return () => {
      stopQueries()
      stopMutations()
    }
  }, [client])
}
