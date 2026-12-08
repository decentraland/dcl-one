
import { openPopup } from '../../design'

export interface ArrivalPopup {
  kind: 'reward' | 'gift'
  key?: string
  render: Parameters<typeof openPopup>[0]
  backdropClickCloses: boolean
}

let queue: ArrivalPopup[] = []
let shown: { popup: ArrivalPopup; close: () => void } | null = null

function showNext(): void {
  shown = null
  const next = queue.shift()
  if (next == null) return
  const close = openPopup(next.render, { backdropClickCloses: next.backdropClickCloses, onClose: showNext })
  shown = { popup: next, close }
}

const same = (a: ArrivalPopup, b: ArrivalPopup): boolean => a.key != null && a.kind === b.kind && a.key === b.key

export function queueArrivalPopup(popup: ArrivalPopup): void {
  if ((shown != null && same(shown.popup, popup)) || queue.some((q) => same(q, popup))) return
  queue.push(popup)
  if (shown == null) showNext()
}

export function clearArrivalPopups(kind: ArrivalPopup['kind']): void {
  queue = queue.filter((q) => q.kind !== kind)
  const open = shown
  if (open == null || open.popup.kind !== kind) return
  shown = null
  open.close()
  // Closing shows the next one; a popup the layer no longer holds closes nothing, so show it here.
  if (shown == null) showNext()
}
