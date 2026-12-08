import { useEffect, useState } from 'react'
import { CreditsServerError, pollCreditsOrder, type CreditsOrderOutcome } from '@/data/lib/creators/credits'
import { captureError } from '@/data/lib/creators/monitoring'

export type OrderOutcomeState = { status: 'confirming' } | CreditsOrderOutcome

export function useCreditsOrderOutcome(address: string, orderId: string): OrderOutcomeState {
  const [state, setState] = useState<OrderOutcomeState>({ status: 'confirming' })

  useEffect(() => {
    const controller = new AbortController()
    setState({ status: 'confirming' })
    pollCreditsOrder(address, orderId, { signal: controller.signal })
      .then(outcome => {
        if (!controller.signal.aborted) setState(outcome)
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        if (!(error instanceof CreditsServerError) && !(error instanceof TypeError)) {
          captureError(error, { orderId, flow: 'credits-top-up' })
        }
        setState({ status: 'pending' })
      })
    return () => controller.abort()
  }, [address, orderId])

  return state
}
