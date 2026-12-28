import { useId, type ReactNode } from 'react'
import { Button, EmptyState, PlaceCard, Tabs, TabsBar, type PlaceCardProps } from '../../../index'
import {
  GeneralFavorites,
  GeneralMapPin,
  GeneralSecondaryBarMyPlaces,
  GeneralPublic,
  GeneralVerifiedOutline
} from '../../../foundations/icons'

import styles from './ProfilePlaces.module.css'
import { profileCopy, useProfileCopy } from './profile-copy'

type PlacesView = 'places' | 'favorites'

/** One desktop row of the five-column grid, as Figma's loading Places draws it. */
const LOADING_PLACES = 5

/** The English title; a localized page reads `placesEmptyTitle` from the profile copy. */
export const OWNER_EMPTY_TITLE = profileCopy.en.placesEmptyTitle

export type PlacesPanelState =
  | { kind: 'loading' }
  /** A read failed: say so, with the way to try again. Never shown as an empty list. */
  | { kind: 'error'; message: string; action: ReactNode }
  /** Nothing to list: the empty message, announced by its title. */
  | { kind: 'empty'; title: string; children: ReactNode }
  | { kind: 'empty-note'; message: string }
  | { kind: 'list'; count: string; cards: readonly (PlaceCardProps & { id: string })[] }

/** The owner's empty My Places: someone without a NAME needs one, someone with one needs to publish. */
export function PlacesOwnerEmpty({
  hasClaimedName,
  manageWorldHref,
  getNameHref
}: {
  hasClaimedName: boolean
  manageWorldHref: string
  getNameHref: string
}) {
  const copy = useProfileCopy()
  return hasClaimedName ? (
    <EmptyState
      size="lg"
      iconWash
      icon={<GeneralSecondaryBarMyPlaces size={48} />}
      title={copy.placesEmptyTitle}
      titleAnnouncedSeparately
      subtitle={copy.placesEmptyWithName}
      actions={
        <Button href={manageWorldHref} size="lg" leadingIcon={<GeneralPublic size={20} />}>
          {copy.manageWorld}
        </Button>
      }
    />
  ) : (
    <EmptyState
      size="lg"
      iconWash
      icon={<GeneralSecondaryBarMyPlaces size={48} />}
      title={copy.placesEmptyTitle}
      titleAnnouncedSeparately
      subtitle={copy.placesEmptyWithoutName}
      actions={
        <Button href={getNameHref} size="lg" leadingIcon={<GeneralVerifiedOutline size={20} />}>
          {copy.getName}
        </Button>
      }
    />
  )
}

/** One live region, always mounted, so a screen reader hears how loading ended. */
function StatusLine({ state }: { state: PlacesPanelState }) {
  const copy = useProfileCopy()
  return (
    <p
      className={state.kind === 'list' || state.kind === 'loading' ? styles.count : styles.status}
      role="status"
    >
      {state.kind === 'loading' ? (
        <>
          {/* The line the count takes once loaded, so the grid does not move when it arrives. */}
          <span aria-hidden="true">{'\u00a0'}</span>
          <span className={styles.visuallyHidden}>{copy.loadingPlaces}</span>
        </>
      ) : state.kind === 'error' ? (
        state.message
      ) : state.kind === 'empty-note' ? (
        <span className={styles.note}>{state.message}</span>
      ) : state.kind === 'list' ? (
        state.count
      ) : (
        // The empty message below shows this title; the region only announces it.
        <span className={styles.visuallyHidden}>{state.title}</span>
      )}
    </p>
  )
}

export function ProfilePlaces({
  own,
  view,
  onView,
  state
}: {
  own: boolean
  view: PlacesView
  onView: (view: PlacesView) => void
  state: PlacesPanelState
}) {
  const copy = useProfileCopy()
  const ids = useId()
  const tabId = (id: PlacesView) => `${ids}-${id}`
  const panelId = `${ids}-panel`
  const filters = own ? (
    <TabsBar label={copy.placesShown} variant="pill" className={styles.filters}>
      <Tabs
        id={tabId('places')}
        variant="pill"
        selected={view === 'places'}
        aria-controls={panelId}
        onClick={() => onView('places')}
        label={
          <span className={styles.tabLabel}>
            <GeneralMapPin size={20} aria-hidden="true" />
            {copy.tabs.myPlaces}
          </span>
        }
      />
      <Tabs
        id={tabId('favorites')}
        variant="pill"
        selected={view === 'favorites'}
        aria-controls={panelId}
        onClick={() => onView('favorites')}
        label={
          <span className={styles.tabLabel}>
            <GeneralFavorites size={20} aria-hidden="true" />
            {copy.favourites}
          </span>
        }
      />
    </TabsBar>
  ) : null

  const panel = own ? { role: 'tabpanel', id: panelId, 'aria-labelledby': tabId(view) } : {}

  return (
    <div className={styles.root}>
      {filters}
      <div {...panel}>
        <StatusLine state={state} />
        {state.kind === 'error' ? <div className={styles.errorAction}>{state.action}</div> : null}
        {state.kind === 'empty' ? <div className={styles.empty}>{state.children}</div> : null}
        {state.kind === 'loading' ? (
          <ul className={styles.grid} aria-hidden="true">
            {Array.from({ length: LOADING_PLACES }, (_, index) => (
              <li key={index} className={styles.item}>
                <PlaceCard loading loadingLabel={copy.loadingPlaces} />
              </li>
            ))}
          </ul>
        ) : null}
        {state.kind === 'list' ? (
          <ul className={styles.grid}>
            {state.cards.map(({ id, ...card }) => (
              <li key={id} className={styles.item}>
                <PlaceCard byLabel={copy.placeBy} jumpLabel={copy.placeJump} {...card} />
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  )
}
