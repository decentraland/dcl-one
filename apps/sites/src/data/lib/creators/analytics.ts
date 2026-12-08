import type { TelemetryEvents } from '@/core/lib/telemetry/events'
import { withCreatorFunnel } from '@/core/lib/telemetry/creator-funnel'
import { track as sendPlain, type TrackContext } from '@/core/lib/telemetry/track'
import { isWalletRejection, isWalletStateError } from './walletErrors'

const send = withCreatorFunnel()

type CreatorsEvent = Extract<keyof TelemetryEvents, `bd_${string}`>

const NONE: TrackContext = { sid: '' }

let pageContext = NONE

export function setTrackContext(context: TrackContext | null): void {
  pageContext = context ?? NONE
}

export function track<K extends CreatorsEvent>(
  event: K,
  props: TelemetryEvents[K],
  context: TrackContext = pageContext
): void {
  if (!context.sid) return
  const isUpdate = (props as { is_update?: boolean }).is_update === true
  ;(isUpdate ? sendPlain : send)(event, props, context)
}

/**
 * A coarse bucket for a failed flow, never the raw message (it can carry ids, urls or wallet copy). Domain errors already carry the reason the UI branches on, so that is reported.
 */
export function errorCode(error: unknown): string {
  const reason = (error as { reason?: unknown } | null)?.reason
  if (typeof reason === 'string' && reason !== '') return reason
  if (isWalletRejection(error)) return 'rejected'
  if (isWalletStateError(error)) return 'wallet'
  return 'unknown'
}
