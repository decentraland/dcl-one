import { CloseButton, EmptyState, GeneralCamera, GeneralGallery, MaskIcon, MenusDelete, MenusDownload, ProgressBar, Spinner, Switch, Toast } from '@dcl/one-ui'
import { useEffect, useId, useRef, useState } from 'react'
import { registerCancelLayer } from '@explorer-core/lib/cancelLayers'
import { track } from '@explorer-core/lib/analytics'
import { PREF, getPref, setPref } from '@explorer-core/lib/prefs'
import type { GalleryPhoto } from '@explorer-core/engine/protocol'
import { ControlButton, GalleryFullCard, showConfirm } from '../../design'
import warningIcon from '../../assets/startup/warning.png'
import { useShopLinks } from '../shop/whereShopOpens'
import { pressedWith, releasePointerFocus } from '../../lib/pressedWith'
import { MainMenuShell } from '../menu/MainMenuShell'
import { MenuBackdrop } from '../menu/MenuBackdrop'
import { usePhotoViewer, type PhotoViewerProps } from './usePhotoViewer'
import { ReelGrid, reelMonthLabel, type ReelGridLayout, type ReelGridMenu } from './ReelGrid'
import { useReelList } from './useReelList'
import { useOwnReelActions } from './useOwnReelActions'
import { ZIP_WARN_OVER, deleteReels, dismissDeleteRetry, downloadOneReel, followReelBatches, downloadReels, useReelBatchBusy } from './reelBatch'
import type { GalleryState, ProfileState, TravelOutcome } from '../session/useEngineSession'
import { GALLERY_TOAST_PLACE, REEL_MESSAGES, confirmReelDelete, nameExtraFor, placeReelToasts, reelToast, type PhotoPlace } from './reelActions'
import type { ChatUser } from '../chat/ProfileCardPresentation'
import styles from './GalleryPage.module.css'

// Five columns of 368x207 (16:9) fill the 1920 canvas with its 32 px padding.
const GALLERY_LAYOUT: ReelGridLayout = {
  columns: 5,
  tileWidth: 368,
  tileHeight: 207,
  groupByMonth: true,
  paddingTop: 32,
  paddingBottom: 32,
  paddingLeft: 32,
  monthSpacing: 20,
  edgeFade: 50,
  scrollThumb: true
}
const COMPACT_GALLERY_LAYOUT: ReelGridLayout = { ...GALLERY_LAYOUT, tileWidth: 292, tileHeight: 219, paddingTop: 30, paddingBottom: 30, paddingLeft: 30 }

/** No photo picked. */
const NONE: ReadonlySet<string> = new Set()

export function GalleryPage({
  gallery,
  profile,
  onNavigate,
  onJumpIn,
  onViewProfile,
  compact,
  onTakePhoto
}: {
  gallery: GalleryState
  profile: ProfileState
  onNavigate: (page: string) => void
  /** Travel to where a photo was taken (closes the gallery). */
  onJumpIn: (place: PhotoPlace) => TravelOutcome
  /** Open a captured person's passport. */
  onViewProfile?: (user: ChatUser) => void
  /** Hosted in the lobby's section modal. */
  compact?: { onTravel: () => void }
  /** Opens the camera, from the empty Gallery; unset where the camera can't open. */
  onTakePhoto?: () => void
}): React.JSX.Element | null {
  const active = gallery.open || compact != null
  const reportedOpen = useRef(false)
  useEffect(() => {
    if (active && !reportedOpen.current) track('open_camera_reel')
    reportedOpen.current = active
  }, [active])
  // The full page's notices show on its header band; the lobby's compact one leaves them at the top of the screen.
  const ownsToasts = gallery.open && compact == null
  useEffect(() => (ownsToasts ? placeReelToasts(GALLERY_TOAST_PLACE) : undefined), [ownsToasts])
  const [index, setIndex] = useState<number | null>(null)
  // The page stays mounted while closed, so each open resets it and reads the reel from the top:
  // photos taken since the last open show up.
  const [opened, setOpened] = useState(0)
  const [wasOpen, setWasOpen] = useState(active)
  // null: not selecting. Ids, so the selection survives scrolling (rows unmount) and new pages.
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null)
  // A month picked before all of it was read: the rest is picked once the reel is read to its end.
  const monthRequest = useRef(0)
  const [pendingMonth, setPendingMonth] = useState<string | null>(null)
  const [fullCardOpen, setFullCardOpen] = useState(false)
  const [hintDismissed, setHintDismissed] = useState(() => getPref(PREF.galleryPublicHintDismissed) === '1')
  const shopLinks = useShopLinks()
  const busy = useReelBatchBusy()
  // A batch outlives a visit: it only touches the selection while it is still the visit that began it.
  const openedRef = useRef(opened)
  openedRef.current = opened
  // Whether this page is on screen: not closed, not unmounted. A Try again toast outlives a visit, so
  // leaving takes it down.
  const onScreen = useRef(false)
  useEffect(() => {
    if (!active) return
    onScreen.current = true
    return () => {
      onScreen.current = false
      dismissDeleteRetry()
    }
  }, [active])
  if (active !== wasOpen) {
    setWasOpen(active)
    setPicked(null)
    setPendingMonth(null)
    monthRequest.current++
    setFullCardOpen(false)
    if (active) {
      setOpened((n) => n + 1)
      setIndex(null)
    }
  }
  const list = useReelList(active ? `own:${opened}` : null, gallery.fetchPage)
  // A batch still deleting from another visit (the lobby's Gallery mounts a new list) keeps its photos
  // out of this one too, and settles it when it ends.
  const { removeMany, settleOne, settleRemoved, setStorage } = list
  useEffect(() => {
    if (active) followReelBatches({ removeMany, settleOne, settleRemoved, setStorage })
  }, [active, opened, removeMany, settleOne, settleRemoved, setStorage])
  const actions = useOwnReelActions(gallery, list)
  // Selecting starts with the first photo picked and ends when none is left picked.
  const pick = (ids: Iterable<string>, select: boolean): void =>
    setPicked((cur) => {
      const next = new Set(cur ?? [])
      for (const id of ids) {
        if (select) next.add(id)
        else next.delete(id)
      }
      return next.size === 0 ? null : next
    })

  // A photo deleted from its own menu leaves the selection with it.
  const menu: ReelGridMenu = {
    showDelete: true,
    onSetPublic: actions.setPublic,
    onDelete: (photo) =>
      void actions.remove(photo).then((removed) => {
        if (removed) pick([photo.id], false)
      })
  }

  const toggle = (photo: GalleryPhoto): void => pick([photo.id], picked?.has(photo.id) !== true)

  const clearSelection = (): void => {
    monthRequest.current++
    setPendingMonth(null)
    setPicked(null)
  }

  // A month whose end may be unread: what is loaded is picked now, the rest once the reel is read to its end.
  const toggleMonth = async (label: string, photos: GalleryPhoto[], select: boolean, partial: boolean): Promise<void> => {
    const request = ++monthRequest.current
    setPendingMonth(null)
    pick(
      photos.map((p) => p.id),
      select
    )
    if (!select || !partial) return
    const at = openedRef.current
    const result = await list.loadAll()
    // A reset is the Gallery being left or read again, not a failure: nothing to say.
    if (monthRequest.current !== request || result === 'reset' || openedRef.current !== at || !onScreen.current) return
    if (result === 'failed') reelToast(REEL_MESSAGES.loadAllFailed, 'error')
    else setPendingMonth(label)
  }

  // The reel has been read to its end: pick the rest of the month asked for.
  useEffect(() => {
    if (pendingMonth == null || !list.done) return
    setPendingMonth(null)
    pick(
      list.photos.filter((p) => reelMonthLabel(p.dateTime) === pendingMonth).map((p) => p.id),
      true
    )
  }, [pendingMonth, list.done, list.photos])

  const chosen = (): GalleryPhoto[] => (picked == null ? [] : list.photos.filter((p) => picked.has(p.id)))
  const chosenPhotos = chosen()
  // The selection is public when every photo in it is.
  const chosenPublic = chosenPhotos.length > 0 && chosenPhotos.every((p) => p.isPublic === true)
  const [publicChoice, setPublicChoice] = useState<boolean | null>(null)

  const setChosenPublic = async (next: boolean): Promise<void> => {
    const photos = chosen().filter((p) => (p.isPublic === true) !== next)
    if (photos.length === 0) return
    setPublicChoice(next)
    try {
      await actions.setPublicMany(photos, next)
    } finally {
      setPublicChoice(null)
    }
  }

  // Also the toast's Try again, with no second question.
  const runDelete = async (photos: GalleryPhoto[]): Promise<void> => {
    const at = openedRef.current
    setPicked((cur) => {
      if (cur == null) return cur
      const next = new Set(cur)
      for (const p of photos) next.delete(p.id)
      return next.size === 0 ? null : next
    })
    const failed = await deleteReels(photos, {
      del: gallery.remove,
      list,
      retry: (again) => void runDelete(again),
      current: () => onScreen.current && openedRef.current === at
    })
    if (openedRef.current !== at) return
    // The photos that stayed come back selected, also after a Cancel pressed during the batch. Selecting
    // ends once everything is gone, unless something else was picked meanwhile.
    setPicked((cur) => {
      if (failed.length > 0) return new Set([...(cur ?? []), ...failed.map((p) => p.id)])
      return cur == null || cur.size === 0 ? null : cur
    })
  }

  const deleteChosen = async (): Promise<void> => {
    const photos = chosen()
    if (photos.length === 0 || !(await confirmReelDelete(photos.length))) return
    await runDelete(photos)
  }

  const downloadChosen = async (): Promise<void> => {
    const photos = chosen()
    if (photos.length === 0) return
    if (photos.length === 1) {
      await downloadOneReel(photos[0])
      return
    }
    if (
      photos.length > ZIP_WARN_OVER &&
      !(await showConfirm({
        title: REEL_MESSAGES.confirmLargeZip(photos.length),
        body: REEL_MESSAGES.largeZipBody,
        cancelLabel: 'CANCEL',
        confirmLabel: 'DOWNLOAD'
      }))
    )
      return
    await downloadReels(photos)
  }

  const selected = active && index != null ? (list.photos[index] ?? null) : null
  const detail: PhotoViewerProps | null =
    selected != null && index != null
      ? {
          photos: list.photos,
          index,
          meta: gallery.metas[selected.id],
          canEdit: true,
          onIndex: (i) => {
            setIndex(i)
            list.loadMore(i)
          },
          onLoadMeta: gallery.loadPhoto,
          loadWearables: gallery.loadWearables,
          onClose: () => setIndex(null),
          onSetPublic: actions.setPublic,
          onJumpIn: (place) => {
            const outcome = onJumpIn(place)
            if (outcome === 'refused') return
            setIndex(null)
            if (compact != null) compact.onTravel()
            // over the startup lobby the pick has closed the gallery already
            else if (outcome === 'sent') gallery.toggle()
          },
          onDelete: (photo) =>
            void actions.remove(photo).then((removed) => {
              if (removed) setIndex(null)
            }),
          onViewPerson: onViewProfile
        }
      : null

  usePhotoViewer(detail)

  if (!active) return null

  const p = profile.data
  // Until the service has answered with a limit, the meter reads -/- over an empty bar.
  const counted = list.loaded && list.max > 0
  const full = counted && list.total >= list.max
  const selecting = picked != null
  const busyPublic = publicChoice != null
  const showHint = ownsToasts && !hintDismissed && !selecting && !fullCardOpen && list.loaded && list.photos.length > 0
  const dismissHint = (): void => {
    setHintDismissed(true)
    setPref(PREF.galleryPublicHintDismissed, '1')
  }

  const body = (
    <>
      {selecting ? (
        <div className={`${styles.head} ${styles.selectHead}`}>
          <div className={styles.selectInfo}>
            <CloseButton variant="filled" aria-label="Clear selection" onClick={clearSelection} />
            <span className={styles.selected} role="status">
              {picked.size === 1 ? '1 photo selected' : `${picked.size} photos selected`}
            </span>
          </div>
          <div className={styles.selectActions}>
            <Switch
              appearance="hud"
              className={styles.selectPublic}
              label="Set as Public"
              checked={publicChoice ?? chosenPublic}
              disabled={busyPublic || chosenPhotos.length === 0}
              onCheckedChange={(next) => void setChosenPublic(next)}
            />
            <span className={styles.divider} aria-hidden="true" />
            <ControlButton size="lg" variant="ghost" aria-pressed={undefined} aria-label="Download selected photos" disabled={busy} onClick={() => void downloadChosen()}>
              <MenusDownload size={20} aria-hidden="true" />
            </ControlButton>
            <ControlButton size="lg" variant="ghost" aria-pressed={undefined} aria-label="Delete selected photos" disabled={busy || busyPublic} onClick={() => void deleteChosen()}>
              <MenusDelete size={20} aria-hidden="true" />
            </ControlButton>
          </div>
        </div>
      ) : (
        <div className={styles.head}>
          <h1 className={styles.title}>Gallery</h1>
          <div className={styles.storage}>
            <span className={styles.storageText}>
              Storage {counted ? list.total : '-'}/{counted ? list.max : '-'} photos taken
            </span>
            <ProgressBar
              className={styles.storageBar}
              size="sm"
              aria-label="Storage"
              aria-valuetext={counted ? `${list.total} of ${list.max} photos` : 'Unknown'}
              value={counted ? list.total : 0}
              max={counted ? list.max : 1}
            />
          </div>
          {full && (
            <GalleryFullNotice
              open={fullCardOpen}
              onOpenChange={setFullCardOpen}
              nameExtra={nameExtraFor(p)}
              onGetName={() => {
                setFullCardOpen(false)
                shopLinks.names()
              }}
            />
          )}
          {showHint && (
            <Toast placement="inline" className={styles.hint} duration={0} closeButton closeLabel="Dismiss" onClose={dismissHint}>
              {REEL_MESSAGES.publicHint}
            </Toast>
          )}
        </div>
      )}

      {!list.loaded ? (
        <div className={styles.center}>
          <Spinner variant="chase" size={60} />
        </div>
      ) : list.error && list.photos.length === 0 ? (
        <EmptyState
          variant="screen"
          tone="error"
          title="Your photos couldn't be loaded"
          subtitle="Check your connection and try again."
          actions={[{ label: 'RETRY', onClick: list.retry }]}
        />
      ) : list.photos.length === 0 ? (
        <EmptyState
          size="lg"
          className={styles.empty}
          iconWash
          icon={<GeneralGallery size={48} />}
          title="You Haven't Taken Any Photos Yet"
          subtitle="Use the Camera to capture moments with your friends!"
          actions={onTakePhoto != null ? [{ label: 'TAKE A PHOTO', icon: <GeneralCamera size={24} />, onClick: onTakePhoto }] : undefined}
        />
      ) : (
        <ReelGrid
          photos={list.photos}
          layout={compact != null ? COMPACT_GALLERY_LAYOUT : GALLERY_LAYOUT}
          menu={menu}
          onOpen={setIndex}
          onVisibleIndex={list.loadMore}
          onRetry={list.error ? list.retry : undefined}
          selection={{
            picked: picked ?? NONE,
            active: selecting,
            onToggle: toggle,
            onToggleMonth: (label, photos, select, partial) => void toggleMonth(label, photos, select, partial),
            done: list.done,
            busy
          }}
          aria-label="Photos"
        />
      )}
    </>
  )
  if (compact != null) return <div className={styles.compact}>{body}</div>
  return (
    <MainMenuShell
      active="gallery"
      profileName={p?.name}
      profilePicture={p?.picture}
      profileAddress={p?.address}
      profileClaimed={p?.hasClaimedName}
      onNavigate={onNavigate}
      onClose={gallery.toggle}
      transparentBody
    >
      <div className={styles.page}>
        <MenuBackdrop />
        {body}
      </div>
    </MainMenuShell>
  )
}

/**
 * The storage warning right of the meter while the Gallery is full: pressing it opens the card that says why, beside
 * it, and a press anywhere else closes the card.
 */
function GalleryFullNotice({
  open,
  onOpenChange,
  nameExtra,
  onGetName
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  nameExtra?: number
  onGetName: () => void
}): React.JSX.Element {
  const id = useId()
  const root = useRef<HTMLDivElement>(null)
  const card = useRef<HTMLDivElement>(null)
  // Opened from the keyboard, the card takes the focus so it is read; from the pointer, nothing keeps it.
  const [focusCard, setFocusCard] = useState(false)
  useEffect(() => {
    if (!open) return
    const away = (event: PointerEvent): void => {
      if (!root.current?.contains(event.target as Node)) onOpenChange(false)
    }
    document.addEventListener('pointerdown', away, true)
    // Escape closes the card, not the Gallery under it, and gives a focus held inside back to the warning. A press
    // elsewhere leaves the focus to what it pressed.
    const unregister = registerCancelLayer(() => {
      const inside = card.current?.contains(document.activeElement) === true
      onOpenChange(false)
      if (inside) root.current?.querySelector<HTMLButtonElement>('button[aria-expanded]')?.focus()
    })
    return () => {
      document.removeEventListener('pointerdown', away, true)
      unregister()
    }
  }, [open, onOpenChange])
  useEffect(() => {
    if (open && focusCard) card.current?.focus()
  }, [open, focusCard])
  return (
    <div ref={root} className={styles.full}>
      <ControlButton
        size="lg"
        variant="ghost"
        className={styles.fullMark}
        aria-label="Your Gallery is full"
        aria-pressed={undefined}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={(event) => {
          setFocusCard(pressedWith(event) === 'keyboard')
          releasePointerFocus(event)
          onOpenChange(!open)
        }}
      >
        <MaskIcon src={warningIcon} size={20} />
      </ControlButton>
      {open && <GalleryFullCard ref={card} id={id} className={styles.fullCard} offer={nameExtra != null ? { extra: nameExtra, onGetName } : undefined} />}
    </div>
  )
}
