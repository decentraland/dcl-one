// React Communities — a full-screen page inside the shared MainMenuShell: a left column with "My Communities" and a main browse grid
// of community cards. The grid reads 20 communities a page from the service,
// the next page read when the grid's end scrolls into view, and the search run on the server
// (a second after typing stops, or at once on Enter). Each card shows Public or Private and
// offers Join, Request to Join or Cancel (or Accept and Reject for an invite), the user's friends in
// it, and its description on hover. The sidebar's Invites & Requests opens the user's invites, the
// join requests their communities received and their own requests.

import { Button, CommunityCard, CountBadge, EmptyState, GeneralAdd, GeneralMenu, GeneralRightArrow, GeneralStream, MaskIcon, ProfilePic, ScrollThumb, Skeleton, Spinner, Switch, Tag, TextArrow, TitleBar, Tooltip } from '@dcl/one-ui'
import { useEffect, useId, useRef, useState } from 'react'
import { Avatar, People, Search, SearchField, VerifiedBadge } from '../../design'
import { nameColor, splitName } from '@explorer-core/lib/identity'
import { knownUserColor } from '../session/profileStore'
import { MainMenuShell } from '../menu/MainMenuShell'
import { MenuBackdrop } from '../menu/MenuBackdrop'
import { confirmRejectInvite, openCommunityModal, SECTION_LOAD_ERROR } from './CommunityModal'
import { trackCommunityProfileClick } from '@explorer-core/features/communities/analytics'
import { roleLabel } from '@explorer-core/features/communities/roles'
import type { RequestAnswer } from './RequestRowActions'
import { openMemberMenu } from './MemberMenu'
import { openPassport } from '../profile/Passport'
import { openCommunityCreateModal } from './CommunityCreateModal'
import type { Community, CommunityInvitesMessage, CommunityRequestMember, CommunityRequestsGroup } from '@explorer-core/engine/protocol'
import type { CommunitiesState, EngineSession, ProfileState, VoiceChatSession } from '../session/useEngineSession'
import { inCommunityStream, startCallWith, streamLive } from '../voiceChat/callGate'
import { useOptionalSession } from '../session/SessionContext'
import styles from './CommunitiesPage.module.css'
import { LoadMore } from './LoadMore'
import { getHudScale } from '@explorer-core/lib/hudScale'
import { useRetriedPicture } from '../../design/Avatar'
import { nativeProfileImage } from '@hud-host'
import arrowLeftIcon from '../../assets/events/arrow-left.png'
import discoverArt from '../../assets/communities/discover-communities.png'

/** The wait after the last keystroke before searching, so typing sends one read. */
export const SEARCH_DELAY_MS = 1000

/** A community's picture in a rounded square (its initial on its colour while it has none), as the
 *  sidebar's My Communities rows and a Requests Received group show it. */
function CommunityThumb({ community, className }: { community: Pick<Community, 'id' | 'name' | 'thumbnail'>; className: string }): React.JSX.Element {
  const src = nativeProfileImage(community.thumbnail || undefined)
  const picture = useRetriedPicture(src)
  const shown = src != null && !picture.failed
  return (
    <span className={`${styles.thumb} ${className}`} style={shown ? undefined : { background: nameColor(community.id) }} aria-hidden="true">
      {shown ? <img src={src} alt="" onLoad={picture.onLoad} onError={picture.onError} /> : community.name.charAt(0).toUpperCase()}
    </span>
  )
}

/** One of My Communities: its picture, with the listening tag while the user is in its stream or
 *  else the stream tag with its listeners while it streams; its name; and, for an owner or moderator,
 *  the role tag over the join requests it received. */
function MyCommunityRow({
  c,
  listening,
  listeners,
  requests,
  onOpen
}: {
  c: Community
  listening: boolean
  /** The stream's listeners while it is live; null when it is not. */
  listeners: number | null
  requests: number
  onOpen: () => void
}): React.JSX.Element {
  const role = roleLabel(c.role)
  const managed = role != null
  const requestsText = `${requests} Request${requests > 1 ? 's' : ''} Received`
  const metaId = useId()
  const streamId = useId()
  const streamLabel = listening ? 'Listening to this stream' : listeners != null ? `Live stream, ${listeners} listening` : null
  // the stream's mark and the role line describe the row, which keeps the community's name
  const describedBy = [streamLabel != null ? streamId : null, managed ? metaId : null].filter((id) => id != null).join(' ')
  return (
    <div
      className={styles.sideRow}
      onClick={onOpen}
      role="button"
      tabIndex={0}
      aria-label={c.name}
      aria-describedby={describedBy === '' ? undefined : describedBy}
    >
      <span className={styles.sideThumbBox}>
        <CommunityThumb community={c} className={styles.sideThumb} />
        {listening ? (
          <Tag variant="listening" className={styles.streamTag} role="img" aria-label="Listening to this stream" />
        ) : listeners != null ? (
          <Tag variant="streaming" count={listeners} className={styles.streamTag} role="img" aria-label={`Live stream, ${listeners} listening`} />
        ) : null}
        {streamLabel != null && <span className={styles.srOnly} id={streamId}>{streamLabel}</span>}
      </span>
      <span className={styles.sideTexts}>
        <span className={styles.sideName} title={c.name}>{c.name}</span>
        {managed && (
          <span className={styles.sideMeta} id={metaId}>
            <Tag variant="label" emphasis="secondaryOnBrand" size="sm">{role}</Tag>
            {requests > 0 && (
              <span className={styles.requests}>
                {requestsText}
                <span className={styles.requestsDot} aria-hidden="true" />
              </span>
            )}
          </span>
        )}
      </span>
    </div>
  )
}

/** My Communities while they load: placeholder rows, a picture beside two lines. */
const LOADING_ROWS = 9
function MyCommunitiesLoading(): React.JSX.Element {
  return (
    <div className={styles.sideLoading} role="status" aria-busy="true" aria-label="Loading my communities">
      {Array.from({ length: LOADING_ROWS }, (_, i) => (
        <span key={i} className={styles.sideLoadingRow}>
          <Skeleton className={styles.sideLoadingThumb} />
          <span className={styles.sideLoadingTexts}>
            <Skeleton className={styles.sideLoadingName} />
            <Skeleton className={styles.sideLoadingLine} />
          </span>
        </span>
      ))}
    </div>
  )
}

/** My Communities with none: the "Discover Communities" panel, which points to the browse grid. */
const DISCOVER_TIPS = ['🎯 Connect over shared interests', '🔔 Get notified about community events', '💬 Chat in a shared channel']
function DiscoverCommunities(): React.JSX.Element {
  return (
    <div className={styles.discover}>
      <span className={styles.discoverHead}>
        <span className={styles.discoverTitle}>✨ Discover Communities</span>
        <span className={styles.discoverSubtitle}>Find your people and hang out!</span>
      </span>
      <img className={styles.discoverArt} src={discoverArt} alt="" draggable={false} />
      <ul className={styles.discoverTips}>
        {DISCOVER_TIPS.map((tip) => <li key={tip} className={styles.discoverTip}>{tip}</li>)}
      </ul>
    </div>
  )
}

function isMember(role: string): boolean {
  return role === 'owner' || role === 'moderator' || role === 'member'
}

interface CardActions {
  onJoin: (id: string) => void
  onRequestToJoin: (id: string) => void
  onCancelRequest: (id: string, requestId: string) => void
  onAcceptInvite: (id: string, inviteId: string) => void
  onRejectInvite: (id: string, inviteId: string) => void
}

// A member views; anyone invited accepts or rejects the invite (asked first); anyone may join a
// public community; a private one takes a request, which can be cancelled while it waits.
function CardButton({ c, onOpen, onJoin, onRequestToJoin, onCancelRequest, onAcceptInvite, onRejectInvite }: CardActions & { c: Community; onOpen: () => void }): React.JSX.Element {
  const inviteId = !isMember(c.role) ? c.pendingInviteId : undefined
  if (inviteId != null) {
    return (
      <span className={styles.cardBtns}>
        <Button size="md" variant="secondaryLight" className={styles.cardBtn} aria-label="Reject invite" onClick={() => void confirmRejectInvite(c).then((yes) => yes && onRejectInvite(c.id, inviteId))}>
          Reject
        </Button>
        <Button size="md" variant="primary" className={styles.cardBtn} aria-label="Accept invite" onClick={() => onAcceptInvite(c.id, inviteId)}>Accept</Button>
      </span>
    )
  }
  if (isMember(c.role)) {
    return <Button size="md" variant="secondaryLight" className={styles.cardBtn} onClick={onOpen}>View</Button>
  }
  if (c.privacy !== 'private') {
    return <Button size="md" variant="outline" className={styles.cardBtn} aria-label={'Join community: ' + c.name} onClick={() => onJoin(c.id)}>Join</Button>
  }
  const requestId = c.pendingRequestId
  if (requestId != null) {
    return (
      <Button size="md" variant="outline" className={`${styles.cardBtn} ${styles.requestSent}`} aria-label={'Cancel request to join community: ' + c.name} onClick={() => onCancelRequest(c.id, requestId)}>
        <span className={styles.requestSentIdle}>Request Sent</span>
        <span className={styles.requestSentCancel}>Cancel Request</span>
      </Button>
    )
  }
  return <Button size="md" variant="outline" className={styles.cardBtn} aria-label={'Request to join community: ' + c.name} onClick={() => onRequestToJoin(c.id)}>Request to Join</Button>
}

/** A community's live voice stream as its card shows it: how many listen, and whether the user is one of them. */
type CardStream = { listening: boolean; listeners: number } | null

function BrowseCommunityCard({ c, stream, onOpen, ...actions }: CardActions & { c: Community; stream: CardStream; onOpen: () => void }): React.JSX.Element {
  const friends = c.friends ?? []
  return (
    <CommunityCard
      name={c.name}
      openLabel={`Open community: ${c.name}`}
      openAction={onOpen}
      image={c.thumbnail}
      imageFallback={<span className={styles.coverInitial} style={{ background: nameColor(c.id) }} aria-hidden="true">{c.name.charAt(0).toUpperCase()}</span>}
      privacy={c.privacy === 'private' ? 'private' : 'public'}
      requestPending={c.pendingRequestId != null}
      description={c.description}
      ownerName={c.ownerName ? `by ${c.ownerName}` : undefined}
      coverBadge={stream == null ? null : stream.listening ? (
        <Tag variant="listening" aria-label="Listening to this stream" role="img" />
      ) : (
        <Tag variant="streaming" count={stream.listeners} countLabel={`Live stream, ${stream.listeners} listening`} />
      )}
      ownerAdornment={friends.length > 0 && (
        <span className={styles.friends} aria-label={`Friends in this community: ${friends.map((f) => f.name).join(', ')}`}>
          {friends.map((f) => (
            <Tooltip appearance="hud" key={f.address} label={f.name} side="top" className={styles.friend}>
              <Avatar src={f.picture} name={f.name} color={nameColor(f.address)} size={20} />
            </Tooltip>
          ))}
        </span>
      )}
      actions={<CardButton c={c} onOpen={onOpen} {...actions} />}
    />
  )
}

/** The ⋮ menu on a request's card: the member menu without owner actions, its header offering every
 *  friendship step (the card has no friendship button) and Invite to Community right after Call (View
 *  Profile, Chat, Call, Invite to Community, Gift, Block, Report). */
function openRequestMenu(member: CommunityRequestMember, anchor: HTMLElement, session: EngineSession | null, onClose: () => void): void {
  openMemberMenu(member, anchor, getHudScale() || 1, {
    communityActions: [],
    inWorld: session?.phase === 'world',
    friendshipSteps: true,
    inviteAfterCall: true,
    onMessage: (address) => session?.chat.openConversation(address),
    onCall: (address) => {
      if (session != null) startCallWith(session, address)
    },
    onClose
  })
}

/** One join request in Requests Received. Selecting the card outside its buttons and menu opens the
 *  passport: the picture and name are a button whose hit area covers the card. */
function RequestCard({
  member,
  self,
  busy,
  menuOpen,
  onAnswer,
  onView,
  onMenu
}: {
  member: CommunityRequestMember
  /** The signed-in user's own request, or the user is not known yet: no menu. */
  self: boolean
  busy: boolean
  menuOpen: boolean
  onAnswer: (intention: RequestAnswer) => void
  onView: () => void
  onMenu: (anchor: HTMLElement) => void
}): React.JSX.Element {
  const color = knownUserColor(member.address, member.name)
  const { base, tag } = splitName(member.name)
  const src = nativeProfileImage(member.picture)
  const picture = useRetriedPicture(src)
  return (
    <div className={`${styles.requestCard} ${menuOpen ? styles.requestCardActive : ''}`.trim()}>
      <button type="button" className={styles.requestCardMain} aria-label={`View ${base}'s profile`} onClick={onView}>
        <ProfilePic className={styles.requestCardPic} size={48} name={base} alt="" src={src && !picture.failed ? src : undefined} nameColor={color} onPictureLoad={picture.onLoad} onPictureError={picture.onError} />
        <span className={styles.requestCardName}>
          <span className={styles.requestCardBase} style={{ color }}>{base}</span>
          {member.hasClaimedName === true ? <VerifiedBadge /> : <span className={styles.requestCardTag}>{tag !== '' ? tag : `#${member.address.slice(-4)}`}</span>}
        </span>
      </button>
      <span className={styles.requestCardActions}>
        <Button size="md" variant="secondaryLight" className={styles.requestCardBtn} disabled={busy} onClick={() => onAnswer('rejected')}>REJECT</Button>
        <Button size="md" className={styles.requestCardBtn} disabled={busy} onClick={() => onAnswer('accepted')}>ACCEPT</Button>
      </span>
      {!self && (
        <Button
          iconOnly
          square="md"
          variant="transparentLight"
          className={styles.requestCardMenu}
          aria-label={`More options for ${base}`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={busy}
          onClick={(e) => onMenu(e.currentTarget)}
        >
          <GeneralMenu />
        </Button>
      )}
    </div>
  )
}

function RequestsGroup({
  group,
  me,
  onOpen,
  onManage
}: {
  group: CommunityRequestsGroup
  me: string | undefined
  onOpen: () => void
  onManage: (member: CommunityRequestMember, intention: RequestAnswer) => void
}): React.JSX.Element {
  const session = useOptionalSession()
  const [acting, setActing] = useState<ReadonlySet<string>>(new Set())
  const [menuFor, setMenuFor] = useState<string | null>(null)
  // released when the group is read again (after any answer)
  useEffect(() => setActing(new Set()), [group])
  const manage = (m: CommunityRequestMember, intention: RequestAnswer): void => {
    setActing((prev) => new Set(prev).add(m.address))
    onManage(m, intention)
  }
  const n = group.total
  return (
    <div className={styles.requestsGroup}>
      <button type="button" className={styles.requestsGroupHead} onClick={onOpen}>
        <CommunityThumb community={group.community} className={styles.requestsGroupThumb} />
        <span className={styles.requestsGroupTexts}>
          <span className={styles.requestsGroupName}>{group.community.name}</span>
          <span className={styles.requestsGroupCount}>{`${n} Request${n > 1 ? 's' : ''} Received`}</span>
        </span>
      </button>
      <div className={styles.requestsGrid}>
        {group.requests.map((m) => (
          <RequestCard
            key={m.address}
            member={m}
            self={me == null || me.toLowerCase() === m.address.toLowerCase()}
            busy={acting.has(m.address)}
            menuOpen={menuFor === m.address}
            onAnswer={(intention) => manage(m, intention)}
            onView={() => openPassport(m.address)}
            onMenu={(anchor) => {
              setMenuFor(m.address)
              openRequestMenu(m, anchor, session, () => setMenuFor(null))
            }}
          />
        ))}
      </div>
    </div>
  )
}

/** The browser's Invites & Requests section: Invites, Requests Received (for owners and moderators) and Requests Sent, each titled with its
 *  count, or one line when all three are empty. */
function InvitesAndRequests({
  invites,
  canManage,
  me,
  stream,
  actions,
  onOpen,
  onManage,
  onRetry
}: {
  invites: CommunityInvitesMessage | null
  /** The user owns or moderates a community: Requests Received is shown. */
  canManage: boolean
  me: string | undefined
  stream: (c: Community) => CardStream
  actions: CardActions
  onOpen: (id: string) => void
  onManage: (communityId: string, member: CommunityRequestMember, intention: RequestAnswer) => void
  /** Read the section again (a list could not be read). */
  onRetry: () => void
}): React.JSX.Element {
  if (invites == null) return <div className={styles.loading}><Spinner variant="thin" /></div>
  // a list that could not be read says so, rather than claiming nothing is pending
  const failed = (list: CommunityInvitesMessage['failed'][number]): boolean => invites.failed.includes(list)
  const unread = <EmptyState variant="inline" tone="error" title={SECTION_LOAD_ERROR} actions={[{ label: 'RETRY', variant: 'outline', onClick: onRetry }]} />
  if (failed('invites') && failed('requestsReceived') && failed('requestsSent')) return unread
  // the service's totals, as the sidebar's counter counts them
  const received = invites.requestsReceived.reduce((n, g) => n + g.total, 0)
  if (invites.failed.length === 0 && invites.invites.length === 0 && received === 0 && invites.requestsSent.length === 0) {
    return <EmptyState variant="inline" title="No pending invites or requests." />
  }
  const cards = (list: Community[]): React.JSX.Element => (
    <div className={styles.grid}>
      {list.map((c) => <BrowseCommunityCard key={c.id} c={c} stream={stream(c)} onOpen={() => onOpen(c.id)} {...actions} />)}
    </div>
  )
  return (
    <div className={styles.invitesSection}>
      <h2 className={styles.invitesHead}>{`Invites (${invites.invites.length})`}</h2>
      {failed('invites') ? unread : invites.invites.length > 0 ? cards(invites.invites) : <EmptyState variant="inline" title="No Invites" />}
      {canManage && (
        <>
          <h2 className={styles.invitesHead}>{`Requests Received (${received})`}</h2>
          {failed('requestsReceived') ? unread : received > 0 ? (
            invites.requestsReceived.map((g) => (
              <RequestsGroup key={g.community.id} group={g} me={me} onOpen={() => onOpen(g.community.id)} onManage={(m, intention) => onManage(g.community.id, m, intention)} />
            ))
          ) : (
            <EmptyState variant="inline" title="No Requests" />
          )}
        </>
      )}
      <h2 className={styles.invitesHead}>{`Requests Sent (${invites.requestsSent.length})`}</h2>
      {failed('requestsSent') ? unread : invites.requestsSent.length > 0 ? cards(invites.requestsSent) : <EmptyState variant="inline" title="No Requests" />}
    </div>
  )
}

export function CommunitiesPage({
  communities,
  profile,
  voiceChat,
  compact,
  onNavigate
}: {
  communities: CommunitiesState
  profile: ProfileState
  /** The live streams; without them the communities' own snapshot says what is live. */
  voiceChat?: VoiceChatSession
  /** Hosted in the lobby's section modal. */
  compact?: { onTravel: () => void }
  onNavigate: (page: string) => void
}): React.JSX.Element | null {
  const active = communities.open || compact != null
  // The search field's text; the grid shows the search last run (communities.browse.search).
  const [query, setQuery] = useState('')
  const [openId, setOpenId] = useState<string | null>(null)
  // Main area shows the browse grid, all of "My Communities" (via VIEW ALL), or Invites & Requests.
  const [tab, setTab] = useState<'browse' | 'mine' | 'invites'>('browse')
  // The Voice Streaming switch: only the communities with a live voice stream.
  const [streaming, setStreaming] = useState(false)
  // My Communities' rows scroll under their own handle, their top fading once they have moved.
  const sideList = useRef<HTMLDivElement>(null)
  const [sideScrolled, setSideScrolled] = useState(false)
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const { loadBrowse, loadMoreBrowse, browse, loadInvites, loadInvitesCount } = communities
  // what a delayed search compares with: the grid as it is when the delay ends
  const shown = useRef({ search: browse.search, tab })
  shown.current = { search: browse.search, tab }

  // The community detail modal lives in the HUD-wide popup layer (openCommunityModal), not this page's
  // own JSX — CommunityModalContainer reads live data itself. Re-opens on a different selection; closes
  // when the page closes (`active` → false) or a selection clears, via the effect cleanup.
  const wantOpen = active ? openId : null
  useEffect(() => {
    if (wantOpen == null) return
    // Only clear if `wantOpen` (captured here) is still the current selection: when switching directly
    // from one community to another, this same callback fires for the OLD id as its cleanup — by then
    // `openId` already holds the NEW id, so the identity check keeps it from clobbering the new popup.
    return openCommunityModal(wantOpen, () => setOpenId((id) => (id === wantOpen ? null : id)))
  }, [wantOpen])

  const cancelSearch = (): void => {
    if (searchTimer.current != null) clearTimeout(searchTimer.current)
    searchTimer.current = null
  }
  // Every opening shows every community, with the search cleared.
  useEffect(() => {
    if (!active) return
    setQuery('')
    setTab('browse')
    loadBrowse('')
    // the sidebar's counter alone: the section is read when it opens
    loadInvitesCount()
    return cancelSearch
  }, [active, loadBrowse, loadInvitesCount])

  // The same text again does nothing; empty text lists
  // every community; a search always shows the grid, even from My Communities.
  const runSearch = (text: string): void => {
    cancelSearch()
    if (text === shown.current.search && shown.current.tab === 'browse') return
    setTab('browse')
    loadBrowse(text)
  }
  const onQuery = (text: string): void => {
    setQuery(text)
    cancelSearch()
    searchTimer.current = setTimeout(() => runSearch(text), SEARCH_DELAY_MS)
  }
  const clearSearch = (): void => {
    cancelSearch()
    setQuery('')
    setTab('browse')
    loadBrowse('')
  }

  if (!active) return null

  const mine = communities.list.filter((c) => isMember(c.role))
  const showingInvites = tab === 'invites'
  const showingMine = tab === 'mine'
  const searching = !showingMine && browse.search !== ''
  const live = (c: Community): boolean => streamLive(voiceChat, c.id, c.voiceChatStatus?.isActive)
  const cardStream = (c: Community): CardStream =>
    live(c)
      ? { listening: inCommunityStream(voiceChat?.state ?? null, c.id), listeners: voiceChat?.active.find((v) => v.communityId === c.id)?.participantCount ?? c.voiceChatStatus?.participantCount ?? 0 }
      : null
  // The Streaming filter narrows the communities already read to the live ones
  const sourceList = showingMine ? mine : browse.items
  const gridList = sourceList.filter((c) => !streaming || live(c))
  const actions: CardActions = {
    onJoin: communities.join,
    onRequestToJoin: communities.requestToJoin,
    onCancelRequest: communities.cancelRequest,
    onAcceptInvite: (id, inviteId) => communities.manageRequest(id, inviteId, 'accepted'),
    onRejectInvite: (id, inviteId) => communities.manageRequest(id, inviteId, 'rejected')
  }
  const pendingCount = communities.pendingCount ?? 0
  const viewCommunity = (id: string): void => {
    trackCommunityProfileClick(id)
    setOpenId(id)
  }
  const openInvites = (): void => {
    cancelSearch()
    setTab('invites')
    loadInvites()
  }
  // The count is the service's total, blank while the first page loads; filtered, the cards shown
  const title = showingMine ? 'My Communities' : searching ? `Results for '${browse.search}'` : 'Browse Communities'
  const count = showingMine || streaming ? `(${gridList.length})` : browse.loading || browse.failed === true ? '' : `(${browse.total})`

  const p = profile.data
  const body = (
    <>
      <TitleBar
        variant="communities"
        title="Communities"
        headingLevel={1}
        className={styles.head}
        controls={{
          filters: <Switch label="Voice streaming" labelStyle="caps" checked={streaming} onCheckedChange={setStreaming} />,
          search: <SearchField variant="light" value={query} onChange={onQuery} onSubmit={runSearch} clearable onClear={clearSearch} placeholder="Search" />
        }}
      />

      <div className={styles.layout}>
        <aside className={styles.side}>
          <div className={styles.createSlot}>
            <Button
              variant="outline"
              size="lg"
              className={styles.createBtn}
              startIcon={<GeneralAdd size={24} />}
              aria-label="+ CREATE A COMMUNITY"
              onClick={() => openCommunityCreateModal(!!p && p.hasClaimedName && !p.isGuest, (id) => id !== '' && setOpenId(id))}
            >
              Create a community
            </Button>
          </div>
          {/* not while My Communities loads */}
          {communities.loaded && (
            <div className={styles.invitesSlot}>
              <button
                type="button"
                className={styles.invitesBtn}
                aria-pressed={showingInvites}
                aria-label={pendingCount > 0 ? `Invites & Requests, ${pendingCount} pending` : 'Invites & Requests'}
                onClick={openInvites}
              >
                <span className={styles.invitesLabel}>Invites &amp; Requests</span>
                <CountBadge count={pendingCount} size="xs" />
                <GeneralRightArrow className={styles.chevron} size={24} aria-hidden="true" />
              </button>
            </div>
          )}
          {/* with none, the panel stands in for the whole section, its title too */}
          {communities.loaded && mine.length === 0 ? (
            <DiscoverCommunities />
          ) : (
            <>
              <div className={styles.myHead}>
                {/* the title opens them all, as VIEW ALL does; while they load it is plain text, with no VIEW ALL */}
                {mine.length > 0 ? (
                  <>
                    <button type="button" className={styles.sideHead} aria-pressed={showingMine} onClick={() => setTab('mine')}>My Communities</button>
                    <TextArrow as="button" label="VIEW ALL" aria-label="VIEW ALL ›" onClick={() => setTab('mine')} />
                  </>
                ) : (
                  <span className={styles.sideHead}>My Communities</span>
                )}
              </div>
              {mine.length === 0 ? (
                <MyCommunitiesLoading />
              ) : (
                <div className={styles.sideScroll}>
                  <div
                    ref={sideList}
                    className={sideScrolled ? `${styles.sideList} ${styles.sideListScrolled}` : styles.sideList}
                    onScroll={(e) => setSideScrolled(e.currentTarget.scrollTop > 0)}
                  >
                    {mine.map((c) => (
                      <MyCommunityRow
                        key={c.id}
                        c={c}
                        listening={inCommunityStream(voiceChat?.state ?? null, c.id)}
                        listeners={live(c) ? (voiceChat?.active.find((v) => v.communityId === c.id)?.participantCount ?? c.voiceChatStatus?.participantCount ?? 0) : null}
                        requests={communities.requestsReceived[c.id] ?? 0}
                        onOpen={() => viewCommunity(c.id)}
                      />
                    ))}
                  </div>
                  <ScrollThumb target={sideList} className={styles.sideThumbBar} />
                </div>
              )}
            </>
          )}
        </aside>

        <section className={styles.main}>
          {showingInvites ? (
            <>
              <div className={styles.browseHead}>
                <button type="button" className={styles.back} aria-label="Back to Browse Communities" onClick={() => setTab('browse')}><MaskIcon src={arrowLeftIcon} size={18} /></button>
                <span>Invites &amp; Requests</span>
              </div>
              <InvitesAndRequests
                invites={communities.invites}
                canManage={mine.some((c) => c.role === 'owner' || c.role === 'moderator')}
                me={p?.address}
                stream={cardStream}
                actions={actions}
                onOpen={viewCommunity}
                onManage={(id, m, intention) => communities.manageRequest(id, m.requestId, intention, m.address)}
                onRetry={loadInvites}
              />
            </>
          ) : (
          <>
          <div className={styles.browseHead}>
            {/* My Communities has its way back here, since VIEW ALL no longer turns into BACK */}
            {(searching || showingMine) && (
              <button type="button" className={styles.back} aria-label="Back to Browse Communities" onClick={showingMine ? () => setTab('browse') : clearSearch}><MaskIcon src={arrowLeftIcon} size={18} /></button>
            )}
            <span>{title}</span>
            {count !== '' && <span className={styles.count}>{count}</span>}
          </div>
          {!showingMine && browse.loading ? (
            <div className={styles.grid}>
              <CommunityCard loading loadingLabel="Loading communities" />
            </div>
          ) : !showingMine && browse.failed === true ? null : gridList.length === 0 ? (
            // communities were read, so the Voice Streaming switch hid them all
            sourceList.length > 0 ? (
              <div className={styles.streamingEmpty}>
                <EmptyState size="lg" iconWash icon={<GeneralStream size={48} />} title="No Communities Voice Streaming" />
              </div>
            ) : showingMine ? (
              <EmptyState variant="inline" icon={<People size={34} />} title="You haven’t joined any communities yet." />
            ) : (
              <EmptyState variant="inline" icon={<Search size={34} />} title="No Communities match your search terms." />
            )
          ) : (
            <>
              <div className={styles.grid}>
                {gridList.map((c) => (
                  <BrowseCommunityCard key={c.id} c={c} stream={cardStream(c)} onOpen={() => viewCommunity(c.id)} {...actions} />
                ))}
              </div>
              {!showingMine && browse.items.length < browse.total && <LoadMore count={browse.items.length} onVisible={loadMoreBrowse} />}
              {!showingMine && browse.loadingMore && <div className={styles.loadingMore}><Spinner variant="thin" size={22} /></div>}
            </>
          )}
          </>
          )}
        </section>
      </div>
    </>
  )
  if (compact != null) return <div className={`${styles.page} ${styles.compact}`}>{body}</div>
  return (
    <MainMenuShell
      active="communities"
      profileName={p?.name}
      profilePicture={p?.picture}
      profileAddress={p?.address}
      profileClaimed={p?.hasClaimedName}
      onNavigate={onNavigate}
      onClose={communities.toggle}
      transparentBody
    >
      <div className={styles.page}>
        <MenuBackdrop />
        {body}
      </div>
    </MainMenuShell>
  )
}
