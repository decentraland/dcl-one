import {
  Button,
  CloseButton,
  CopyFeedback,
  Modal,
  NavArrow,
  ProfilePic,
  ScrollThumb,
  SearchBar,
  Spinner
} from '../../../index'
import { FriendEntry } from '../../../components/FriendEntry/FriendEntry'
import {
  GeneralPlayers,
  GeneralSearch,
  GeneralVerified,
  MenusShare
} from '../../../foundations/icons'
import { GeneralShareOutline } from '../../../foundations/icon-additions'
import { palette } from '../../../foundations/colors/colors'
import { mixColors, mixWithWhite, readableOnDark } from '../../../components/ProfilePic/nameColor'

import {
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type RefObject
} from 'react'
import { ProfileMoreActions } from './ProfileMoreActions'
import styles from './ProfileOwnerActions.module.css'

// The titled modal's lower glow peaks at its bottom edge, 12% from the centre of a 30% radius.
const glow = mixColors(palette.brand.purpleDark, palette.rarities.mythic, 0.42 * (1 - 12 / 30))
const NAME_SURFACES = [palette.brand.purpleDark, glow].flatMap((surface) => [
  surface,
  mixWithWhite(surface, 0.1)
])

/** The member's colour, lifted toward white only as far as the name needs to read on the card and its hover. */
function readableNameColor(color: string): string {
  return readableOnDark(color, NAME_SURFACES)
}

type Friend = {
  key: string
  href: string
  name: string
  addressLabel: string
  picture?: string
  /** The member's own name colour, as their profile shows it. */
  nameColor?: string
  /** A claimed NAME shows the verified mark beside it. */
  verified?: boolean
}
type FriendLink = ComponentType<{
  to: string
  className?: string
  onClick?: (event: MouseEvent<HTMLAnchorElement>) => void
  children?: ReactNode
}>

/**
 * Asks for the next page once the end of the list scrolls into view. Without an IntersectionObserver the list shows
 * its Load more button instead.
 */
function useLoadOnScroll(
  list: RefObject<HTMLElement | null>,
  end: RefObject<HTMLElement | null>,
  rows: number,
  enabled: boolean,
  onMore: () => void
) {
  const more = useRef(onMore)
  useEffect(() => {
    more.current = onMore
  })
  const [supported] = useState(() => typeof IntersectionObserver === 'function')
  useEffect(() => {
    const root = list.current
    const target = end.current
    if (!supported || !enabled || !root || !target) return
    // A fast page can leave the end visible between samples. Observe it afresh as rows arrive.
    let active = true
    const observer = new IntersectionObserver(
      (entries) => {
        if (active && entries.some((entry) => entry.isIntersecting)) more.current()
      },
      { root, rootMargin: '0px 0px 120px 0px' }
    )
    observer.observe(target)
    return () => {
      active = false
      observer.disconnect()
    }
  }, [list, end, rows, enabled, supported])
  return supported
}

/** Whether the list has rows under its visible part, for the fade at its bottom edge. */
function useMoreBelow(list: RefObject<HTMLElement | null>, rows: number) {
  const [below, setBelow] = useState(false)
  useEffect(() => {
    const el = list.current
    if (!el) return
    const read = () => setBelow(el.scrollTop + el.clientHeight < el.scrollHeight - 1)
    read()
    el.addEventListener('scroll', read, { passive: true })
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(read) : null
    resize?.observe(el)
    return () => {
      el.removeEventListener('scroll', read)
      resize?.disconnect()
    }
  }, [list, rows])
  return below
}

export function ProfileFriendsDialog({
  mutual = false,
  total,
  friends,
  pending,
  failed,
  loadingMore,
  showMore,
  moreFailed,
  close,
  onRetry,
  onMore,
  returnFocusRef,
  returnFocusFallbackRef,
  profileView,
  onViewProfile,
  linkComponent: Link
}: {
  mutual?: boolean
  total: number
  profileView?: { title: string; content: ReactNode; onBack: () => void }
  onViewProfile?: (address: string) => void
  friends?: readonly Friend[]
  pending: boolean
  failed: boolean
  loadingMore: boolean
  showMore: boolean
  moreFailed: boolean
  close: () => void
  onRetry: () => void
  onMore: () => void
  returnFocusRef?: RefObject<HTMLElement | null>
  returnFocusFallbackRef?: RefObject<HTMLElement | null>
  linkComponent: FriendLink
}) {
  const [search, setSearch] = useState('')
  const back = useRef<HTMLButtonElement>(null)
  const opener = useRef<HTMLAnchorElement>(null)
  const showingProfile = Boolean(profileView)
  useEffect(() => {
    if (showingProfile) back.current?.focus({ preventScroll: true })
    else opener.current?.focus({ preventScroll: true })
  }, [showingProfile])
  const listRef = useRef<HTMLUListElement>(null)
  const endRef = useRef<HTMLLIElement>(null)
  const needle = search.trim().toLowerCase()
  const visible = friends?.filter(
    ({ name, key, addressLabel }) =>
      name.toLowerCase().includes(needle) ||
      key.toLowerCase().includes(needle) ||
      addressLabel.toLowerCase().includes(needle)
  )
  const matches = visible?.length ?? 0
  const noMatch = Boolean(needle && friends?.length && matches === 0)
  const noMatchMessage = showMore
    ? 'No matches in the loaded friends.'
    : 'No friends match your search.'
  const title = `${mutual ? 'Mutual friends' : 'Friends'} (${total})`
  // A search filters the loaded rows only, so it does not page in more while it runs.
  const autoLoad = useLoadOnScroll(
    listRef,
    endRef,
    matches,
    !showingProfile && showMore && !loadingMore && !moreFailed && !needle,
    onMore
  )
  const moreBelow = useMoreBelow(listRef, matches)

  return (
    <Modal
      layout={profileView ? 'gallery' : 'titled'}
      closeButton={!profileView}
      className={profileView ? styles.profileDialog : styles.friendsDialog}
      title={profileView?.title ?? title}
      returnFocusRef={returnFocusRef}
      returnFocusFallbackRef={returnFocusFallbackRef}
      onClose={close}
    >
      {profileView && (
        <>
          <div className={styles.profileBar}>
            <NavArrow
              ref={back}
              direction="left"
              appearance="none"
              viewport="responsive"
              aria-label={mutual ? 'Back to mutual friends' : 'Back to friends'}
              onClick={profileView.onBack}
            />
            <CloseButton variant="thick" onClick={close} />
          </div>
          <div className={styles.profileScroll}>{profileView.content}</div>
        </>
      )}
      <div className={styles.friendsBody} hidden={showingProfile}>
        <SearchBar
          appearance="semiTransparent"
          label="Search friends"
          placeholder="Search friends"
          value={search}
          onValueChange={setSearch}
          onClear={() => setSearch('')}
          leading={<GeneralSearch size={22} />}
        />
        {pending ? <Spinner label={mutual ? 'Loading mutual friends' : 'Loading friends'} /> : null}
        {failed ? (
          <div role="status">
            <p>
              {mutual
                ? 'Mutual friends are unavailable right now.'
                : 'Friends are unavailable right now.'}
            </p>
            <Button variant="outline" size="sm" onClick={onRetry}>
              Try again
            </Button>
          </div>
        ) : null}
        {friends?.length === 0 ? (
          <p className={styles.empty}>
            {mutual ? 'You have no mutual friends.' : "You don't have any friends yet."}
          </p>
        ) : null}
        <p className={noMatch ? styles.empty : styles.srOnly} role="status">
          {noMatch
            ? noMatchMessage
            : needle && matches > 0
              ? `${matches} ${matches === 1 ? 'friend matches' : 'friends match'} your search.`
              : null}
        </p>
        {visible?.length ? (
          <div className={styles.listArea} data-more-below={moreBelow || undefined}>
            <ul ref={listRef} className={styles.friends}>
              {visible.map((friend) => (
                <li key={friend.key}>
                  <FriendEntry
                    appearance="web"
                    href={friend.href}
                    linkComponent={Link}
                    onOpen={(event) => {
                      if (
                        event.metaKey ||
                        event.ctrlKey ||
                        event.shiftKey ||
                        event.altKey ||
                        event.button !== 0
                      )
                        return
                      if (!onViewProfile) return close()
                      event.preventDefault()
                      opener.current = event.currentTarget
                      onViewProfile(friend.key)
                    }}
                    cta={
                      <Button variant="secondaryLight" size="sm" viewport="desktop">
                        View profile
                      </Button>
                    }
                    avatar={
                      <ProfilePic
                        name={friend.name}
                        src={friend.picture}
                        nameColor={friend.nameColor}
                        size={40}
                        alt=""
                      />
                    }
                    name={
                      <span
                        className={styles.friendName}
                        style={
                          friend.nameColor
                            ? ({
                                '--name-color': readableNameColor(friend.nameColor)
                              } as CSSProperties)
                            : undefined
                        }
                      >
                        <span className={styles.friendNameText}>{friend.name}</span>
                        {friend.verified ? (
                          <span
                            className={styles.verified}
                            role="img"
                            aria-label="Verified"
                            title="Verified"
                          >
                            <GeneralVerified size={12} aria-hidden="true" />
                          </span>
                        ) : null}
                      </span>
                    }
                    description={
                      friend.addressLabel === friend.name ? undefined : friend.addressLabel
                    }
                  />
                </li>
              ))}
              {showMore && !needle ? (
                <li ref={endRef} className={styles.listEnd}>
                  {loadingMore ? <Spinner label="Loading more friends" /> : null}
                </li>
              ) : null}
            </ul>
            <ScrollThumb target={listRef} tone="web" className={styles.thumb} />
          </div>
        ) : null}
        {showMore && (moreFailed || !autoLoad || needle) ? (
          <div className={styles.more}>
            {moreFailed ? <p role="status">More friends could not be loaded.</p> : null}
            <Button variant="outline" size="sm" loading={loadingMore} onClick={onMore}>
              {moreFailed ? 'Try again' : 'Load more'}
            </Button>
          </div>
        ) : null}
      </div>
    </Modal>
  )
}

export function ProfileFriendsButton({
  count,
  mutual = false,
  onOpen,
  triggerRef
}: {
  count: number
  mutual?: boolean
  onOpen: () => void
  triggerRef?: RefObject<HTMLButtonElement | null>
}) {
  const label = mutual ? `${count} Mutual` : `${count} ${count === 1 ? 'Friend' : 'Friends'}`
  return (
    <Button
      ref={triggerRef}
      variant={mutual ? 'text' : 'outline'}
      size="md"
      aria-haspopup="dialog"
      aria-label={mutual ? `${label} ${count === 1 ? 'friend' : 'friends'}` : undefined}
      leadingIcon={<GeneralPlayers size={18} aria-hidden="true" />}
      onClick={onOpen}
    >
      {label}
    </Button>
  )
}
/** The owner's three-dot button: Share profile copies the profile's own link, as another member's menu does. */
export function ProfileShareMenu({ href }: { href: string }) {
  return (
    <CopyFeedback
      as="div"
      value={href}
      successAnnouncement="Profile link copied"
      errorAnnouncement="Couldn't copy the link"
    >
      {(copy) => (
        <ProfileMoreActions
          actions={[
            {
              label: 'Share profile',
              icon: <GeneralShareOutline size={18} aria-hidden="true" />,
              onSelect: copy
            }
          ]}
        />
      )}
    </CopyFeedback>
  )
}

export function ProfileInviteButton({ href }: { href: string }) {
  return (
    <CopyFeedback
      value={href}
      successAnnouncement="Invite link copied."
      errorAnnouncement="Couldn't copy the invite link."
      showTooltip={false}
    >
      {(copy, state) => (
        <Button
          variant="outline"
          size="md"
          leadingIcon={<MenusShare size={18} aria-hidden="true" />}
          onClick={copy}
        >
          {state === 'copied'
            ? 'Invite Copied'
            : state === 'failed'
              ? 'Copy failed'
              : 'Invite Friends'}
        </Button>
      )}
    </CopyFeedback>
  )
}
