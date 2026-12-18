// The card's place lacks the player's own votes and favourite: a signed read on opening adds them
// (`usePlaceActions`, which also holds the votes, favourite, home, share and JUMP IN).

import { useMemo, useSyncExternalStore, type CSSProperties } from 'react'
import { Avatar, openPopup } from '../../design'
import navigationIcon from '../../assets/map/panel/navigation.png'
import type { SignedPlace } from '@explorer-core/engine/protocol'
import { isRouteTo, navigation, placeParcel } from '@explorer-core/features/map/navigation'
import type { WorldAccessVerdict as WorldAccess } from '@explorer-core/engine/generated'
import { placeOnline } from '@explorer-core/features/lobby/lobbyApi'
import { userColor } from '@explorer-core/lib/identity'
import { lobbyEvents } from '../events/eventsStore'
import { ConnectedFriends, type ConnectedFriend } from '../lobby/LobbyCards'
import { openPassport } from '../profile/Passport'
import { useSession } from '../session/SessionContext'
import { useProfile } from '../session/profileStore'
import { compactNumber, creatorFallback, isWorldPlace, likeRateText, updatedText } from './placeDetailFormat'
import { canJumpToPlace, PlaceActionButtons, PlaceJumpIn, usePlaceActions, type DetailPlace } from './PlaceActions'
import styles from './PlaceDetail.module.css'
import { Button, GeneralLocked, GeneralPrivateAllowedUnlocked, JumpInCTA, MaskIcon, PlaceDetailPanel } from '@dcl/one-ui'

export type { DetailPlace }

export interface PlaceDetailOptions {
  place: DetailPlace
  /** Travels to the place; false when it could not, and the detail stays open. */
  onJumpIn: (place: DetailPlace) => boolean
}

function Creator({ place, signed }: { place: DetailPlace; signed: SignedPlace | null }): React.JSX.Element {
  const address = signed?.creator_address ?? place.creator_address ?? ''
  const profile = useProfile(address)
  const name = profile?.name != null && profile.name !== '' ? profile.name : creatorFallback(place)
  const color = profile != null ? userColor(profile.address, profile.name, profile.hasClaimedName, profile.nameColor) : 'var(--text)'
  return (
    <p className={styles.creator}>
      {profile?.picture != null && (
        <button type="button" className={styles.creatorPicture} style={{ '--creator-color': color } as CSSProperties} aria-label={`Open ${name}'s passport`} onClick={() => openPassport(profile.address)}>
          <Avatar src={profile.picture} name={name} alt="" aria-hidden="true" color={color} size={24} className={styles.creatorAvatar} />
        </button>
      )}
      <span>created by</span>
      <b style={{ color }}>{name}</b>
    </p>
  )
}

const ACCESS_TEXT: Partial<Record<WorldAccess, string>> = { denied: 'INVITE ONLY', password: 'PASSWORD REQUIRED', invited: 'YOU ARE INVITED' }

function PlaceDetail({ place, onJumpIn, onClose }: PlaceDetailOptions & { onClose: () => void }): React.JSX.Element {
  const session = useSession()
  const actions = usePlaceActions(place)
  const { signed, counts, access } = actions
  const world = isWorldPlace(place)

  const destination = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot)
  const navigating = isRouteTo(destination, place)
  const routable = !world && placeParcel(place) != null

  const jumpIn = (): void => {
    if (!onJumpIn(place)) return
    if (isRouteTo(navigation.getSnapshot(), place)) navigation.stop()
    onClose()
  }

  // `null` is an answer (the server could not count): it must not fall back to the list's roster
  const connected = signed?.connected_addresses !== undefined ? signed.connected_addresses : place.connected_addresses
  // a signed answer that has a count keeps it (and its own roster, null included): count and roster come from one reading
  const online =
    signed?.user_count !== undefined
      ? placeOnline({ connected_addresses: signed.connected_addresses, user_count: signed.user_count })
      : placeOnline({ connected_addresses: connected, user_count: place.user_count })
  const friendList = session.friends.list
  const friends = useMemo((): ConnectedFriend[] => {
    const here = new Set((connected ?? []).map((a) => a.toLowerCase()))
    return friendList
      .filter((f) => f.status !== 'offline' && here.has(f.address.toLowerCase()))
      .map((f) => ({ address: f.address, name: f.name, color: userColor(f.address, f.name, f.claimed, f.nameColor), picture: f.picture ?? null }))
  }, [connected, friendList])
  const eventStore = session.events.data.store
  const liveName = useMemo(() => lobbyEvents(eventStore).find((e) => e.live && e.place_id === place.id)?.name ?? place.live_event_name ?? null, [eventStore, place.id, place.live_event_name])
  const accessText = access !== 'checking' ? ACCESS_TEXT[access] : undefined

  return (
    <PlaceDetailPanel
      title={place.title}
      image={place.image}
      description={place.description}
      location={world ? place.world_name : place.base_position}
      categoryIds={place.categories ?? undefined}
      online={online ?? undefined}
      live={place.live === true}
      liveName={liveName}
      parcels={place.positions.length}
      visits={compactNumber(signed?.user_visits ?? place.user_visits)}
      likeRate={likeRateText(counts.likeRate !== undefined ? counts.likeRate : (signed?.like_rate ?? place.like_rate))}
      favorites={compactNumber(counts.favorites ?? signed?.favorites ?? place.favorites)}
      updated={updatedText(signed?.updated_at ?? place.updated_at)}
      creator={<Creator place={place} signed={signed} />}
      friends={<ConnectedFriends friends={friends} />}
      access={
        accessText != null && (
          <p className={`${styles.access} ${access === 'invited' ? styles.accessOpen : ''}`.trim()}>
            {access === 'invited' ? <GeneralPrivateAllowedUnlocked size={24} aria-hidden="true" /> : <GeneralLocked size={24} aria-hidden="true" />}
            {accessText}
          </p>
        )
      }
      actions={<PlaceActionButtons actions={actions} toggle={styles.action} share={styles.action} />}
      travel={
        <>
          {routable &&
            (navigating ? (
              <Button appearance="hud" size="bare" radius="md" variant="navigateExit" className={`${styles.wide} ${styles.navigation}`} onClick={navigation.stop}>
                exit navigation
              </Button>
            ) : (
              <Button appearance="hud" size="bare" radius="md" variant="navigate" className={`${styles.wide} ${styles.navigation}`} onClick={() => navigation.start(place)}>
                <MaskIcon src={navigationIcon} size={19} />
                start navigation
              </Button>
            ))}
          {canJumpToPlace(access) && (
            <JumpInCTA
              size="xl"
              label="JUMP IN"
              aria-label={`Jump in to ${place.title}`}
              disabled={actions.signingIn}
              onClick={jumpIn}
            />
          )}
          {access === 'password' && <PlaceJumpIn actions={actions} className={styles.wide} onJumpIn={jumpIn} />}
        </>
      }
      onClose={onClose}
    />
  )
}

export function openPlaceDetail(options: PlaceDetailOptions): void {
  openPopup((close) => <PlaceDetail {...options} onClose={close} />, { deep: true })
}
