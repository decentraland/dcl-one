import { Component, createContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ModalShell } from './Modal'
import { useFocusTrap } from '../lib/useFocusTrap'
import { isInputLocked, subscribeInputLock } from '@explorer-core/lib/inputLock'
import { nextLayerOrder } from '@explorer-core/lib/cancelLayers'
import { subscribeHudScale } from '@explorer-core/lib/hudScale'
import { useEngineWindow, windowClip, type EngineWindow } from '../lib/engineWindow'
import { Button, ModalBackdrop } from '@dcl/one-ui'

type PopupRender = (close: () => void) => ReactNode

export interface PopupOptions {
  className?: string
  backdrop?: boolean
  dim?: boolean
  deep?: boolean
  fixed?: boolean
  backdropClickCloses?: boolean | (() => boolean)
  /** Asked on deliberate closes (× / Cancel, Escape); return false to stay open. The backdrop uses `backdropClickCloses`; the openPopup handle bypasses this. */
  confirmClose?: () => boolean | Promise<boolean>
  /** Runs once when the popup leaves the stack by any path, so owners holding state settle it here. */
  onClose?: () => void
}
type ResolvedOptions = Required<Omit<PopupOptions, 'onClose' | 'confirmClose'>> &
  Pick<PopupOptions, 'onClose' | 'confirmClose'>
const DEFAULTS: Required<Omit<PopupOptions, 'onClose' | 'confirmClose'>> = {
  className: '',
  backdrop: true,
  dim: true,
  deep: false,
  fixed: false,
  backdropClickCloses: true
}
const closesOnBackdrop = (o: ResolvedOptions): boolean =>
  typeof o.backdropClickCloses === 'function' ? o.backdropClickCloses() : o.backdropClickCloses
type PopupNode = { id: number; order: number; render: PopupRender; options: ResolvedOptions }

let stack: PopupNode[] = []
let nextId = 0
const listeners = new Set<() => void>()
const emit = (): void => listeners.forEach((l) => l())
// Remove the node first, then run its onClose, so every close path is idempotent: a re-entrant close
// (an owner whose onClose fires its own handle) finds no node and stops here.
const closeById = (id: number): void => {
  const node = stack.find((n) => n.id === id)
  if (!node) return
  stack = stack.filter((n) => n.id !== id)
  emit()
  node.options.onClose?.()
}

const requestCloseById = (id: number): void => {
  const node = stack.find((n) => n.id === id)
  if (!node) return
  const guard = node.options.confirmClose
  if (guard == null) {
    closeById(id)
    return
  }
  // A guard that answers synchronously closes synchronously: only a popup that actually needs to
  // ask (and so opens a dialog) defers, and nothing downstream has to learn a new timing.
  const answer = guard()
  if (typeof answer === 'boolean') {
    if (answer) closeById(id)
    return
  }
  void answer.then((ok) => {
    if (ok) closeById(id)
  })
}

export function closeTopPopup(): void {
  if (stack.length > 0) requestCloseById(stack[stack.length - 1].id)
}

export function subscribePopups(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export function hasOpenPopup(): boolean {
  return stack.length > 0
}

export function topPopupOrder(): number {
  return stack.length > 0 ? stack[stack.length - 1].order : 0
}

export function openPopup(render: PopupRender, options?: PopupOptions): () => void {
  const id = ++nextId
  stack = [...stack, { id, order: nextLayerOrder(), render, options: { ...DEFAULTS, ...options } }]
  emit()
  return () => closeById(id)
}

export function resetPopups(): void {
  stack = []
  emit()
}

// getSnapshot must return a stable reference between changes (updates replace `stack` immutably),
// or useSyncExternalStore loops. `subscribe`/`getSnapshot` are module-stable, so no useCallback.
const subscribe = (cb: () => void): (() => void) => {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
const getSnapshot = (): typeof stack => stack

export const PopupIdContext = createContext(-1)

function PopupLayer({ node, isTop, locked, hole }: { node: PopupNode; isTop: boolean; locked: boolean; hole?: { window: EngineWindow; own: boolean } }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [cut, setCut] = useState<string>()
  useLayoutEffect(() => {
    const el = ref.current
    if (hole == null || el == null) {
      setCut(undefined)
      return
    }
    const measure = (): void => {
      const box = el.getBoundingClientRect()
      setCut(windowClip(hole.window, { x: box.left, y: box.top }, el.offsetWidth > 0 ? box.width / el.offsetWidth : 1))
    }
    measure()
    return subscribeHudScale(measure)
  }, [hole?.window, hole == null])
  const holeStyle = cut == null || hole == null ? undefined : hole.own ? ({ '--popup-hole': cut } as React.CSSProperties) : { clipPath: cut }
  const close = (): void => requestCloseById(node.id)
  const content = <PopupIdContext.Provider value={node.id}>{node.render(close)}</PopupIdContext.Provider>

  useFocusTrap(ref, isTop && !locked)

  if (!node.options.backdrop) return <>{content}</>
  const tone = !node.options.dim ? 'clear' : node.options.deep ? 'deep' : 'dim'
  return (
    <ModalBackdrop
      ref={ref}
      tone={tone}
      fixed={node.options.fixed}
      className={node.options.className}
      style={holeStyle}
      tabIndex={-1}
      onClick={() => { if (closesOnBackdrop(node.options)) close() }}
    >
      {content}
    </ModalBackdrop>
  )
}

class PopupBoundary extends Component<{ id: number; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  componentDidCatch(error: Error): void {
    console.error('[popup] crashed', error)
    closeById(this.props.id)
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children
  }
}

export function PopupHost(): React.JSX.Element {
  const snap = useSyncExternalStore(subscribe, getSnapshot)
  const locked = useSyncExternalStore(subscribeInputLock, isInputLocked)
  const engineWindow = useEngineWindow()
  const owner = engineWindow == null ? -1 : snap.findIndex((n) => n.id === engineWindow.popup)
  // Cancel reaches the engine as a system action, which closes the top popup. Before a world exists, useEngineSession installs a DOM fallback.
  return (
    <>
      {snap.map((n, i) => (
        <PopupBoundary key={n.id} id={n.id}>
          <PopupLayer node={n} isTop={i === snap.length - 1} locked={locked} hole={engineWindow != null && i <= owner ? { window: engineWindow, own: i === owner } : undefined} />
        </PopupBoundary>
      ))}
    </>
  )
}

type DialogButtonVariant = 'primary' | 'secondary' | 'ghost'

export interface DialogAction {
  id: string
  label: string
  variant?: DialogButtonVariant
}

export interface DialogOptions {
  title: string
  body?: ReactNode
  actions: DialogAction[]
  width?: number
  actionsEqual?: boolean
  dismissible?: boolean
  fixed?: boolean
  signal?: AbortSignal
}

export function showDialog(opts: DialogOptions): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false
    const settle = (value: string | null): void => {
      if (settled) return
      settled = true
      opts.signal?.removeEventListener('abort', abort)
      resolve(value)
    }
    const abort = (): void => close()
    if (opts.signal?.aborted) return resolve(null)
    const close = openPopup(
      (close) => (
        <ModalShell
          title={opts.title}
          ariaLabel={opts.title}
          onClose={close}
          closeButton={opts.dismissible ?? true}
          width={opts.width ?? 420}
          actionsEqual={opts.actionsEqual ?? opts.actions.length === 2}
          actions={opts.actions.map((a) => (
            <Button appearance="hud"
              key={a.id}
              variant={a.variant ?? 'primary'}
              onClick={() => {
                settle(a.id)
                close()
              }}
            >
              {a.label}
            </Button>
          ))}
        >
          {opts.body}
        </ModalShell>
      ),
      { onClose: () => settle(null), backdropClickCloses: opts.dismissible ?? true, fixed: opts.fixed ?? false }
    )
    opts.signal?.addEventListener('abort', abort)
  })
}

export interface ConfirmOptions {
  title: string
  body?: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  confirmVariant?: DialogButtonVariant
}

export function showConfirm(opts: ConfirmOptions): Promise<boolean> {
  return showDialog({
    title: opts.title,
    body: opts.body,
    actions: [
      { id: 'cancel', label: opts.cancelLabel ?? 'Cancel', variant: 'ghost' },
      { id: 'confirm', label: opts.confirmLabel ?? 'Confirm', variant: opts.confirmVariant ?? 'primary' }
    ]
  }).then((r) => r === 'confirm')
}
