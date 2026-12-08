
import { useEffect, useSyncExternalStore, type HTMLAttributes } from 'react'
import { nativeProfileImage } from '@hud-host'
import { ProfilePic } from '@dcl/one-ui'

const RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 32_000]

interface Failure {
  attempt: number
  timer?: ReturnType<typeof setTimeout>
  probing?: boolean
}
const failedAttempts = new Map<string, Failure>()
const listeners = new Set<() => void>()
const shown = new Map<string, number>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function show(src: string): () => void {
  shown.set(src, (shown.get(src) ?? 0) + 1)
  const failure = failedAttempts.get(src)
  if (failure && failure.timer === undefined && !failure.probing) scheduleProbe(src, failure)
  return () => {
    const count = (shown.get(src) ?? 1) - 1
    if (count > 0) {
      shown.set(src, count)
      return
    }
    shown.delete(src)
    const pending = failedAttempts.get(src)
    if (pending) {
      clearTimeout(pending.timer)
      failedAttempts.delete(src)
      notify()
    }
  }
}

function notify(): void {
  for (const listener of listeners) listener()
}

function loaded(src: string): void {
  const failure = failedAttempts.get(src)
  if (!failure) return
  clearTimeout(failure.timer)
  failedAttempts.delete(src)
  notify()
}

function failed(src: string): void {
  if (failedAttempts.has(src)) return
  const failure: Failure = { attempt: 0 }
  failedAttempts.set(src, failure)
  notify()
  scheduleProbe(src, failure)
}

function scheduleProbe(src: string, failure: Failure): void {
  if (failure.attempt >= RETRY_DELAYS_MS.length) {
    failedAttempts.delete(src)
    return
  }
  if (!shown.has(src)) return
  failure.timer = setTimeout(() => {
    failure.timer = undefined
    if (failedAttempts.get(src) !== failure) return
    failure.probing = true
    const probe = new Image()
    probe.onload = () => loaded(src)
    probe.onerror = () => {
      failure.probing = false
      if (failedAttempts.get(src) !== failure) return
      failure.attempt += 1
      scheduleProbe(src, failure)
    }
    probe.src = src
  }, RETRY_DELAYS_MS[failure.attempt])
}

type Status = 'online' | 'away' | 'offline'

export function useRetriedPicture(src: string | undefined): { failed: boolean; onLoad?: () => void; onError?: () => void } {
  const isFailed = useSyncExternalStore(subscribe, () => src != null && failedAttempts.has(src))
  useEffect(() => (src ? show(src) : undefined), [src])
  return { failed: isFailed, onLoad: src ? () => loaded(src) : undefined, onError: src ? () => failed(src) : undefined }
}

interface AvatarProps extends Omit<HTMLAttributes<HTMLSpanElement>, 'children' | 'color'> {
  src?: string
  name: string
  alt?: string
  color?: string
  size?: number
  status?: Status
  framed?: boolean
  dotPosition?: 'bottom' | 'top'
}

export function Avatar({
  src: snapshot,
  name,
  color = 'var(--fill-4)',
  size = 32,
  status,
  framed = false,
  dotPosition = 'bottom',
  ...rest
}: AvatarProps): React.JSX.Element {
  const src = nativeProfileImage(snapshot)
  const picture = useRetriedPicture(src)
  return (
    <ProfilePic
      {...rest}
      appearance="hud"
      name={name}
      src={src && !picture.failed ? src : undefined}
      nameColor={color}
      size={size}
      status={status}
      framed={framed}
      dotPosition={dotPosition}
      onPictureLoad={picture.onLoad}
      onPictureError={picture.onError}
    />
  )
}
