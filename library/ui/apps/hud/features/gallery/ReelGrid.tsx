// Rows have fixed heights, so only the ones near the viewport are mounted.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnchoredMenu, type ContextMenuItem } from '../../design'
import { photoTime } from '../session/useEngineSession'
import { useOptionalSession } from '../session/SessionContext'
import type { GalleryPhoto } from '@explorer-core/engine/protocol'
import { copyReelLink, downloadReel, shareReelToX } from './reelActions'
import { track } from '@explorer-core/lib/analytics'
import { releasePointerFocus, useMenuOpener, type PressedWith } from '../../lib/pressedWith'
import styles from './ReelGrid.module.css'
import { Button, Checkbox, MenusDelete, MenusDownload, MenusLink, MenusX, Photo, ScrollThumb } from '@dcl/one-ui'

export interface ReelGridLayout {
  columns: number
  /** Thumbnail size in canvas px. With `fitWidth` the width follows the grid's width and the height
   *  keeps this aspect. */
  tileWidth: number
  tileHeight: number
  fitWidth?: boolean
  groupByMonth: boolean
  paddingTop: number
  paddingBottom: number
  paddingLeft: number
  monthSpacing: number
  /** The scroller fades out over this many px at its top and bottom. */
  edgeFade?: number
  /** Draw the scroll handle down the right edge, in place of the browser's scrollbar: the white pill, or
   *  with `dark` the dark 12px one, which `thumbClassName` places. */
  scrollThumb?: boolean | 'dark'
  thumbClassName?: string
}

/** Picking photos (the player's own Gallery). Each photo and each month heading carries a checkbox that shows on hover;
 *  once something is picked (`active`), every checkbox stays and pressing a photo picks it instead of opening it. */
export interface ReelGridSelection {
  picked: ReadonlySet<string>
  active: boolean
  onToggle: (photo: GalleryPhoto) => void
  /** A month heading's checkbox: `photos` are the month's loaded photos, `partial` says more of it may be unread. */
  onToggleMonth: (label: string, photos: GalleryPhoto[], select: boolean, partial: boolean) => void
  /** The reel has no page left to read. */
  done: boolean
  /** A delete batch is running: reading the rest of the reel waits for it, so a month that may go on is not offered. */
  busy?: boolean
}

export interface ReelGridMenu {
  showDelete: boolean
  /** Resolves whether the service took the change. */
  onSetPublic: (photo: GalleryPhoto, isPublic: boolean) => Promise<boolean>
  onDelete?: (photo: GalleryPhoto) => void
}

// The header is one 18 px line, or the 24 px month checkbox beside it.
const GAP = 4
const HEADER_SPACING = 20
const HEADER_HEIGHT = 24
const OVERSCAN = 600
const MENU_WIDTH = 240
const MENU_ICON = 20

type Row =
  | { kind: 'padding'; top: number; height: number }
  | { kind: 'header'; top: number; height: number; label: string; start: number; end: number }
  | { kind: 'thumbs'; top: number; height: number; start: number; count: number }

export function reelMonthLabel(dateTime: string): string {
  return new Date(photoTime(dateTime)).toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
}

// Made once: every tile's label goes through it on each render.
const PICK_TIME = new Intl.DateTimeFormat('en-US', { day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' })

/** The tile's checkbox names the photo by when it was taken, so a screen reader can tell them apart. */
export function reelPickLabel(dateTime: string): string {
  const time = photoTime(dateTime)
  return time ? `Select photo from ${PICK_TIME.format(time)}` : 'Select photo'
}

type RowInit = Row extends infer R ? (R extends Row ? Omit<R, 'top'> : never) : never

export function buildReelRows(photos: GalleryPhoto[], layout: ReelGridLayout, tileHeight: number): { rows: Row[]; height: number } {
  const rows: Row[] = []
  let top = 0
  const push = (row: RowInit): void => {
    rows.push({ ...row, top } as Row)
    top += row.height
  }
  push({ kind: 'padding', height: layout.paddingTop })
  let start = 0
  while (start < photos.length) {
    const label = reelMonthLabel(photos[start].dateTime)
    let end = photos.length
    if (layout.groupByMonth) {
      end = start + 1
      while (end < photos.length && reelMonthLabel(photos[end].dateTime) === label) end++
      push({ kind: 'header', height: HEADER_HEIGHT + HEADER_SPACING, label, start, end })
    }
    for (let at = start; at < end; at += layout.columns) {
      const count = Math.min(layout.columns, end - at)
      const last = at + count >= end
      const after = !last ? GAP : end >= photos.length ? 0 : layout.monthSpacing
      push({ kind: 'thumbs', height: tileHeight + after, start: at, count })
    }
    start = end
  }
  push({ kind: 'padding', height: layout.paddingBottom })
  return { rows, height: top }
}

export function ReelGrid({
  photos,
  layout,
  menu,
  onOpen,
  onVisibleIndex,
  onRetry,
  selection,
  'aria-label': ariaLabel
}: {
  photos: GalleryPhoto[]
  layout: ReelGridLayout
  /** The photo options; null where the reel isn't yours. */
  menu: ReelGridMenu | null
  onOpen: (index: number) => void
  onVisibleIndex: (index: number) => void
  /** Set when the next page failed: the grid ends with a row that asks for it again. */
  onRetry?: () => void
  /** Picking photos; unset where the reel isn't yours to manage. */
  selection?: ReelGridSelection
  'aria-label'?: string
}): React.JSX.Element {
  const scrollRef = useRef<HTMLDivElement>(null)
  // `measured` is false until the viewport has been read once: the first render can't know what is
  // on screen, and reporting every row as visible then would read pages nobody scrolled to.
  const [view, setView] = useState({ top: 0, height: 0, width: 0, measured: false })

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el == null) return
    const measure = (): void => setView({ top: el.scrollTop, height: el.clientHeight, width: el.clientWidth, measured: true })
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const tileWidth = layout.fitWidth && view.width > 0 ? (view.width - layout.paddingLeft - GAP * (layout.columns - 1)) / layout.columns : layout.tileWidth
  const tileHeight = layout.fitWidth && view.width > 0 ? (tileWidth * layout.tileHeight) / layout.tileWidth : layout.tileHeight
  const { rows, height } = useMemo(() => buildReelRows(photos, layout, tileHeight), [photos, layout, tileHeight])

  // A viewport with no height (no layout, as in a test DOM): mount every row rather than none.
  const all = view.height === 0
  const visible = rows.filter((r) => all || (r.top + r.height >= view.top - OVERSCAN && r.top <= view.top + view.height + OVERSCAN))

  let lastOnScreen = -1
  for (const r of rows) {
    if (r.kind === 'thumbs' && (all || r.top <= view.top + view.height)) lastOnScreen = r.start + r.count - 1
  }
  useEffect(() => {
    if (view.measured) onVisibleIndex(lastOnScreen)
  }, [view.measured, lastOnScreen, photos.length, onVisibleIndex])

  const photoMenu = useMenuOpener<{ photo: GalleryPhoto; anchor: { x: number; y: number }; trigger: HTMLElement }>()
  const menuFor = photoMenu.target
  const closeMenu = photoMenu.close
  const openPhoto = menuFor != null ? photos.find((p) => p.id === menuFor.photo.id) : undefined
  useEffect(() => {
    if (menuFor != null && openPhoto == null) closeMenu()
  }, [menuFor, openPhoto, closeMenu])

  return (
    <div className={styles.grid}>
      <div
        ref={scrollRef}
        className={[styles.scroll, layout.edgeFade != null && styles.fade, layout.scrollThumb && styles.bare].filter(Boolean).join(' ')}
        style={layout.edgeFade != null ? ({ '--edge-fade': `${layout.edgeFade}px` } as React.CSSProperties) : undefined}
        aria-label={ariaLabel}
        onScroll={(e) => {
          const el = e.currentTarget
          setView((v) => (v.top === el.scrollTop ? v : { ...v, top: el.scrollTop }))
          // The menu is placed once, at its ⋮: a scroll would leave it floating over another photo, or
          // over none once the row unmounts.
          if (menuFor != null) closeMenu()
        }}
      >
        <div className={styles.canvas} style={{ height }}>
          {visible.map((r) => {
            if (r.kind === 'padding') return null
            if (r.kind === 'header') {
              if (selection == null) {
                return (
                  <h2 key={`h${r.top}`} className={styles.month} style={{ top: r.top, left: layout.paddingLeft }}>
                    {r.label}
                  </h2>
                )
              }
              const month = photos.slice(r.start, r.end)
              const partial = r.end >= photos.length && !selection.done
              const pickedCount = month.reduce((n, p) => n + (selection.picked.has(p.id) ? 1 : 0), 0)
              const all = pickedCount === month.length && !partial
              return (
                <div
                  key={`h${r.top}`}
                  className={[styles.monthRow, selection.active && styles.monthPicking].filter(Boolean).join(' ')}
                  style={{ top: r.top, left: layout.paddingLeft }}
                >
                  <Checkbox
                    className={styles.monthPick}
                    variant="filled"
                    size="lg"
                    aria-label={`Select photos from ${r.label}`}
                    checked={all}
                    indeterminate={pickedCount > 0 && !all}
                    disabled={partial && selection.busy === true}
                    onCheckedChange={() => selection.onToggleMonth(r.label, month, !all, partial)}
                  />
                  <h2 className={styles.month}>{r.label}</h2>
                </div>
              )
            }
            return (
              <div key={photos[r.start].id} className={styles.row} style={{ top: r.top, left: layout.paddingLeft, gap: GAP }}>
                {photos.slice(r.start, r.start + r.count).map((photo, i) => (
                  <Thumbnail
                    key={photo.id}
                    photo={photo}
                    width={tileWidth}
                    height={tileHeight}
                    hasMenu={menu != null}
                    pick={
                      selection != null
                        ? { picked: selection.picked.has(photo.id), shown: selection.active, onToggle: () => selection.onToggle(photo) }
                        : undefined
                    }
                    menuOpen={menuFor?.photo.id === photo.id}
                    onOpen={selection?.active ? () => selection.onToggle(photo) : () => onOpen(r.start + i)}
                    onMenu={(event) => {
                      if (menuFor?.photo.id === photo.id) {
                        releasePointerFocus(event)
                        closeMenu()
                        return
                      }
                      const trigger = event.currentTarget
                      const box = trigger.getBoundingClientRect()
                      photoMenu.press(event, { photo, trigger, anchor: { x: box.left + box.width / 2, y: box.top + box.height / 2 } })
                    }}
                  />
                ))}
              </div>
            )
          })}
        </div>
        {onRetry != null && (
          <div className={styles.retry} role="status" style={{ paddingLeft: layout.paddingLeft }}>
            <span>Couldn't load more photos.</span>
            <Button appearance="hud" variant="secondary" size="sm" onClick={onRetry}>
              RETRY
            </Button>
          </div>
        )}
        {menu != null && menuFor != null && openPhoto != null && (
          <ReelMenu key={openPhoto.id} photo={openPhoto} anchor={menuFor.anchor} trigger={menuFor.trigger} openedWith={photoMenu.openedWith ?? 'pointer'} menu={menu} onClose={closeMenu} />
        )}
      </div>
      {layout.scrollThumb === 'dark' ? (
        <ScrollThumb target={scrollRef} tone="dark" size="md" className={layout.thumbClassName} />
      ) : (
        layout.scrollThumb && <ScrollThumb target={scrollRef} tone="solid" className={styles.thumb} />
      )}
    </div>
  )
}

function Thumbnail({
  photo,
  width,
  height,
  hasMenu,
  pick,
  menuOpen,
  onOpen,
  onMenu
}: {
  photo: GalleryPhoto
  width: number
  height: number
  hasMenu: boolean
  pick?: { picked: boolean; shown: boolean; onToggle: () => void }
  menuOpen: boolean
  onOpen: () => void
  onMenu: (event: React.MouseEvent<HTMLElement>) => void
}): React.JSX.Element {
  const src = photo.thumbnailUrl ?? photo.url
  // While picking, pressing a photo picks it: a photo whose thumbnail failed can still be picked, since it is the full
  // image that is downloaded and the photo that is deleted.
  const picking = pick?.shown === true
  return (
    <Photo
      appearance="hud"
      src={src}
      label={picking ? reelPickLabel(photo.dateTime) : 'Open photo'}
      style={{ width, height }}
      waitForImage={!picking}
      onOpen={onOpen}
      pick={pick != null ? { label: reelPickLabel(photo.dateTime), checked: pick.picked, shown: pick.shown, onChange: pick.onToggle } : undefined}
      menu={
        hasMenu
          ? {
              label: 'Photo options',
              expanded: menuOpen,
              onClick: onMenu
            }
          : undefined
      }
    />
  )
}

function ReelMenu({
  photo,
  anchor,
  trigger,
  openedWith,
  menu,
  onClose
}: {
  photo: GalleryPhoto
  anchor: { x: number; y: number }
  trigger: HTMLElement
  openedWith: PressedWith
  menu: ReelGridMenu
  onClose: () => void
}): React.JSX.Element {
  const [choice, setChoice] = useState<{ isPublic: boolean; turn: number } | null>(null)
  const choiceTurn = useRef(0)
  const openExternalUrl = useOptionalSession()?.openExternalUrl
  const items: ContextMenuItem[] = [
    {
      kind: 'toggle',
      label: 'Set as Public',
      checked: choice?.isPublic ?? photo.isPublic === true,
      onChange: (next) => {
        const turn = ++choiceTurn.current
        setChoice({ isPublic: next, turn })
        void menu.onSetPublic(photo, next).then(() => setChoice((cur) => (cur?.turn === turn ? null : cur)))
      }
    },
    { kind: 'separator' },
    {
      label: 'Share on X',
      icon: <MenusX size={MENU_ICON} />,
      onClick: () => {
        shareReelToX(photo.id, openExternalUrl)
        track('share_photo')
      }
    },
    { label: 'Copy Link', icon: <MenusLink size={MENU_ICON} />, onClick: () => copyReelLink(photo.id) },
    {
      label: 'Download',
      icon: <MenusDownload size={MENU_ICON} />,
      onClick: () => void downloadReel(photo.url).then((saved) => {
        if (saved) track('download_photo')
      })
    }
  ]
  if (menu.showDelete && menu.onDelete != null) {
    const onDelete = menu.onDelete
    items.push({ label: 'Delete', icon: <MenusDelete size={MENU_ICON} />, danger: true, onClick: () => onDelete(photo) })
  }
  return <AnchoredMenu anchor={anchor} items={items} onClose={onClose} ignore={trigger} openedWith={openedWith} width={MENU_WIDTH} aria-label="Photo options" />
}
