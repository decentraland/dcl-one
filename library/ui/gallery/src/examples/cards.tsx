import { useEffect, useRef, useState } from 'react'
import {
  BackpackUpperBody,
  BlogBanner,
  BlogCard,
  CampaignBanner,
  Button,
  CardActionButton,
  CartItem,
  CommunityCard,
  EquippedItemCard,
  CopyFeedback,
  EventBanner,
  EventCard,
  EventCardAction,
  EventCardActionLink,
  EventCardEmptySlot,
  EventCardHost,
  EventCardSkeleton,
  EventDetailPanel,
  GeneralAddToCalendar,
  GeneralDislike,
  GeneralDislikeFilled,
  GeneralFavorites,
  GeneralFavoritesFilled,
  GeneralExternalLink,
  GeneralHome,
  GeneralHomeFilled,
  GeneralLike,
  GeneralLikeFilled,
  GeneralReminderOff,
  GeneralReminderOn,
  JumpInCTA,
  MenusShare,
  Modal,
  Photo,
  PlaceCard,
  PlaceDetailPanel,
  ProfilePic,
  ShopCard,
  ShopCardFavorite,
  ShopCardPrice,
  ShopCardSkeleton,
  ShopDiscountBadge,
  WearableCard,
  WearableSlot,
  EmoteSlot,
  OutfitSlot,
  GeneralHidePreview,
  type ShopCardRarity,
  type WearableCardRarity,
  VideoCard
} from '@dcl/one-ui'
import type { GalleryEntry } from '../registry'
import { covers, people, placeholderFace } from './data'
import layout from './layout.module.css'

const host = { name: people.ada.name, avatar: people.ada.picture, profileHref: '#ada' }
const rarities: ShopCardRarity[] = [
  'base',
  'common',
  'rare',
  'epic',
  'legendary',
  'mythic',
  'unique'
]

const itemRarities: WearableCardRarity[] = [
  'common',
  'uncommon',
  'rare',
  'epic',
  'legendary',
  'mythic',
  'unique',
  'exotic',
  'base'
]
const glyph = <BackpackUpperBody size={16} aria-hidden="true" />
const titled = (rarity: string) => `${rarity.charAt(0).toUpperCase()}${rarity.slice(1)}`

function SelectableWearableCards() {
  const [selected, setSelected] = useState('rare')
  return (
    <div className={layout.tiles}>
      {(['epic', 'rare', 'common'] as const).map((rarity, index) => (
        <WearableCard
          key={rarity}
          pick
          name={`${titled(rarity)} gloves`}
          thumbnail={covers.wearable}
          rarity={rarity}
          categoryIcon={glyph}
          count={index === 0 ? 3 : undefined}
          coverNote={index === 2 ? 'Equipped' : undefined}
          selected={selected === rarity}
          onClick={() => setSelected(rarity)}
        />
      ))}
    </div>
  )
}

type EventExampleProps = {
  title: string
  image: string
  time: string
  live?: boolean
  initiallyReminded?: boolean
} & (
  | {
      variant: 'small'
      /** The cover first, as in the phone's day list. */
      coverStart?: boolean
    }
  | { variant: 'day'; coverStart?: never }
)

function EventExample({
  variant,
  title,
  image,
  time,
  live = false,
  initiallyReminded = false,
  coverStart = false
}: EventExampleProps) {
  const [active, setActive] = useState(initiallyReminded)
  const href =
    '?component=EventCard#' +
    (variant === 'day' ? 'day' : coverStart ? 'small-cover-start' : live ? 'small-live' : 'small')
  const Reminder = active ? GeneralReminderOn : GeneralReminderOff
  return (
    <EventCard
      {...(variant === 'small'
        ? { variant, coverPosition: coverStart ? 'start' : 'end' }
        : { variant })}
      title={title}
      image={image}
      href={href}
      creator={host}
      time={{ label: time }}
      live={live}
      players={live ? 128 : undefined}
      playersLabel={live ? '128 online' : undefined}
      attendees={live ? { label: 'Event attendees', people: attendees } : undefined}
      actions={
        <>
          {live ? (
            <JumpInCTA size={variant === 'day' ? 'lg' : 'sm'} href="/play" />
          ) : (
            <>
              <EventCardAction
                aria-label="Remind me"
                aria-pressed={active}
                label={variant === 'day' ? 'Remind me' : undefined}
                onClick={() => setActive((previous) => !previous)}
                icon={<Reminder size={24} aria-hidden="true" />}
              />
              <EventCardActionLink
                aria-label="Add to calendar"
                target="_blank"
                rel="noopener noreferrer"
                href={
                  'https://calendar.google.com/calendar/render?' +
                  new URLSearchParams({ action: 'TEMPLATE', text: title })
                }
                icon={<GeneralAddToCalendar size={24} aria-hidden="true" />}
              />
            </>
          )}
          <CopyFeedback value={new URL(href, window.location.href).href}>
            {(copy) => (
              <EventCardAction
                aria-label="Share"
                onClick={copy}
                icon={<MenusShare size={24} aria-hidden="true" />}
              />
            )}
          </CopyFeedback>
        </>
      }
    />
  )
}

const eventWidth = { width: 340, maxWidth: '100%' }

/** The Explorer calendar's banner: a carousel of highlighted events, each live or upcoming. */
function EventBannerExample({ live }: { live: boolean }) {
  const [page, setPage] = useState(0)
  const [reminded, setReminded] = useState(false)
  return (
    <div style={{ width: 358, height: 907, maxWidth: '100%' }}>
      <EventBanner
        title="Decentraland MVMF 2026"
        image={covers.festival}
        onOpen={() => undefined}
        host="DCL Foundation"
        time={{ label: 'Mon, Jul 24 · 2:00 PM', dateTime: '2026-07-24T14:00:00Z' }}
        live={live}
        players={live ? 24 : undefined}
        playersLabel={live ? '24 online' : undefined}
        attendees={live ? { label: 'Friends here', people: attendees } : undefined}
        reminded={reminded}
        onRemind={() => setReminded((previous) => !previous)}
        onAddToCalendar={() => undefined}
        onJumpIn={() => undefined}
        onShare={() => undefined}
        pagination={{
          count: 3,
          current: page,
          onSelect: setPage,
          pageLabel: (n, total) => `Highlighted event ${n} of ${total}`
        }}
      />
    </div>
  )
}

const calendarLink = 'https://calendar.google.com/calendar/render?action=TEMPLATE&text=Media+Nights'

function EventDetailContent({ live = false, onClose }: { live?: boolean; onClose?: () => void }) {
  const [reminded, setReminded] = useState(false)
  return (
    <EventDetailPanel
      title="Media Nights in DCL"
      image={covers.festival}
      live={live}
      time={live ? 'Started 5 min ago' : 'Mon, JUL 24 @ 02:00pm'}
      organizer={host.name}
      description={
        'Challenge 1: Parkour. Finish the course and share a screenshot to receive a wearable crown.\n\n' +
        'Challenge 2: Find the keys. Locate three hidden keys within the scene for a Cyber Optic wearable.'
      }
      dates={['Aug 30', 'Sep 06', 'Sep 13'].map((day) => ({
        id: day,
        label: `Wednesday, ${day} from 04:00pm to 05:00pm (UTC-3)`,
        addToCalendar: { href: calendarLink }
      }))}
      location="Fairyland (37,-4)"
      reminded={reminded}
      onRemind={() => setReminded((previous) => !previous)}
      addToCalendar={{ href: calendarLink }}
      onShare={() => {}}
      jumpIn={{ href: '#fairyland' }}
      onClose={onClose}
    />
  )
}

function EventDetailPreview({ live = false }: { live?: boolean }) {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        {live ? 'Open live event' : 'Open upcoming event'}
      </Button>
      {open && (
        <div className={layout.eventDetailBackdrop} onClick={() => setOpen(false)}>
          <EventDetailContent live={live} onClose={() => setOpen(false)} />
        </div>
      )}
    </>
  )
}

function PlaceDetailPreview({ showMobileBackLabel = false }: { showMobileBackLabel?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button onClick={() => setOpen(true)}>Open place details</Button>
      <Modal
        open={open}
        layout="detail"
        title="Genesis Plaza"
        className={layout.placeDetails}
        mobileBackLabel={showMobileBackLabel ? 'Back to Places' : 'Back to gallery'}
        showMobileBackLabel={showMobileBackLabel}
        onClose={() => setOpen(false)}
        image={
          <PlaceDetailPanel
            title="Genesis Plaza"
            image={covers.plaza}
            description="Welcome to Genesis Plaza."
            location="0,0"
            online={2}
            parcels={4}
            categoryIds={['social']}
            favorites="12"
            likeRate="98%"
            visits="813"
            travel={<JumpInCTA href="#genesis" label="Jump in" />}
          />
        }
      />
    </>
  )
}

const attendees = Object.entries(people).map(([id, person]) => ({
  id,
  name: person.name,
  avatarUrl: person.picture
}))

function PlaceCardPreview({
  product,
  title = 'Place Name',
  access = 'private'
}: {
  product: 'web' | 'explorer'
  title?: string
  access?: 'private' | 'no-access' | 'password'
}) {
  const [vote, setVote] = useState<'like' | 'dislike' | null>('like')
  const [favorite, setFavorite] = useState(true)
  const [home, setHome] = useState(false)
  const Like = vote === 'like' ? GeneralLikeFilled : GeneralLike
  const Dislike = vote === 'dislike' ? GeneralDislikeFilled : GeneralDislike
  const Favorite = favorite ? GeneralFavoritesFilled : GeneralFavorites
  const Home = home ? GeneralHomeFilled : GeneralHome

  return (
    <PlaceCard
      product={product}
      title={title}
      href="#place"
      jumpHref="#jump"
      image={covers.place}
      access={access}
      accessAction={access === 'password' ? <Button>Enter password</Button> : undefined}
      live
      featured
      coords="100,91"
      creator={{ name: 'PlayerName', avatar: people.ada.picture, profileHref: '#player-profile' }}
      players={24}
      playersLabel="24 online"
      rating={87}
      friends={
        <div className={layout.placeFriends}>
          <ProfilePic name={people.ada.name} src={people.ada.picture} size={24} />
          <ProfilePic name={people.grace.name} src={people.grace.picture} size={24} />
          <ProfilePic name="Alex" src={placeholderFace} size={24} />
          <span className={layout.placeFriendsCount} aria-label="5 more friends">
            +5
          </span>
        </div>
      }
      actions={
        <>
          <CardActionButton
            aria-label="Like"
            aria-pressed={vote === 'like'}
            icon={<Like size={24} aria-hidden="true" />}
            onClick={() => setVote(vote === 'like' ? null : 'like')}
          />
          <CardActionButton
            aria-label="Dislike"
            aria-pressed={vote === 'dislike'}
            icon={<Dislike size={24} aria-hidden="true" />}
            onClick={() => setVote(vote === 'dislike' ? null : 'dislike')}
          />
          <CardActionButton
            aria-label="Favorite"
            aria-pressed={favorite}
            icon={
              <Favorite
                size={24}
                aria-hidden="true"
                className={favorite ? layout.placeFavorite : undefined}
              />
            }
            onClick={() => setFavorite((value) => !value)}
          />
          <CardActionButton
            aria-label="Home"
            aria-pressed={home}
            icon={<Home size={24} aria-hidden="true" />}
            onClick={() => setHome((value) => !value)}
          />
          <CardActionButton aria-label="Share" icon={<MenusShare size={24} aria-hidden="true" />} />
        </>
      }
    />
  )
}

function SelectableShopCard() {
  const [selected, setSelected] = useState(false)
  const [saved, setSaved] = useState(false)
  return (
    <ShopCard
      name="Selectable gloves"
      image={covers.wearable}
      rarity="rare"
      selected={selected}
      onSelect={() => setSelected((value) => !value)}
      favorite={
        <ShopCardFavorite
          saved={saved}
          label={saved ? 'Remove from favorites' : 'Save to favorites'}
          onClick={() => setSaved((value) => !value)}
        />
      }
      price={<ShopCardPrice kind="credits" amount="120" />}
    />
  )
}

const blogPosts = [
  {
    title: "What's new in Decentraland this season",
    cover: covers.blog,
    category: 'Announcements',
    date: 'Jan 2, 2026'
  },
  {
    title: 'A walk through Genesis Plaza',
    cover: covers.plaza,
    category: 'Guides',
    date: 'Dec 18, 2025'
  },
  {
    title: 'Career Mondays: meet the builders',
    cover: covers.festival,
    category: 'Events',
    date: 'Dec 4, 2025'
  }
]

// A title that takes two lines in every grid column, from a phone to the widest desktop: what a loading card reserves.
const loadedTitle = 'Creator Fund: rewards for indie game creators'

// Keyboard focus draws the card's hover treatment. The page never moves focus on its own: the reviewer asks for it, as
// keyboard users reach the card by Tab.
function FocusedBlogCard() {
  const card = useRef<HTMLUListElement>(null)
  return (
    <div className={layout.blogGrids}>
      <div className={layout.row}>
        <Button
          variant="secondary"
          size="sm"
          label="Focus the card"
          onClick={() =>
            card.current
              ?.querySelector<HTMLAnchorElement>('h3 a')
              ?.focus({ preventScroll: true, focusVisible: true } as FocusOptions)
          }
        />
      </div>
      <ul ref={card} className={layout.blogIndex}>
        <li>
          <BlogCard
            title="Focused like a hovered card"
            href="#post"
            cover={<img src={covers.gallery} alt="" />}
            category="Events"
            metadata="Nov 20, 2025"
            author={people.grace.name}
          />
        </li>
      </ul>
    </div>
  )
}

const videoLabels = {
  play: 'Play',
  pause: 'Pause',
  mute: 'Mute',
  unmute: 'Unmute',
  seek: 'Seek video',
  loading: 'Loading video'
}

function PickedPhotos() {
  const [picked, setPicked] = useState<ReadonlySet<number>>(() => new Set([1]))
  const toggle = (n: number, on: boolean): void =>
    setPicked((cur) => {
      const next = new Set(cur)
      if (on) next.add(n)
      else next.delete(n)
      return next
    })
  return (
    <div className={layout.row}>
      {[0, 1].map((n) => (
        <Photo
          key={n}
          appearance="hud"
          style={{ width: 306, height: 230 }}
          src={covers.gallery}
          label="Open gallery photo"
          onOpen={() => undefined}
          menu={{ label: 'Photo options', onClick: () => undefined }}
          pick={{
            label: `Select photo ${n + 1}`,
            checked: picked.has(n),
            shown: picked.size > 0,
            onChange: (on) => toggle(n, on)
          }}
        />
      ))}
    </div>
  )
}

const outfitLabels = (slot: number) => ({
  save: `Save outfit in slot ${slot}`,
  preview: `Outfit ${slot}`,
  delete: `Delete outfit ${slot}`,
  busy: `Saving outfit ${slot}`
})

export const cardEntries: GalleryEntry[] = [
  {
    name: 'CartItem',
    group: 'Cards',
    summary:
      'One item in a cart or a purchase: its card, name, creator and price, with an optional quantity.',
    components: ['CartItem'],
    examples: [
      {
        id: 'purchase',
        title: 'In a purchase (no quantity) and in a cart (with one)',
        render: () => (
          <div className={layout.purchaseSurface}>
            <CartItem
              art={
                <img
                  src={covers.wearable}
                  alt=""
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
              }
              title="Cyberpunk gloves"
              creator={{ name: people.ada.name, avatar: <img src={people.ada.picture} alt="" /> }}
              price={<span>97 Credits</span>}
            />
            <CartItem
              art={
                <img
                  src={covers.emote}
                  alt=""
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
              }
              title="Unicycle with a name long enough to end in an ellipsis"
              creator={{ name: people.grace.name }}
              price={<span>1,200 MANA</span>}
              quantity={<span>×2</span>}
            />
          </div>
        )
      },
      {
        id: 'purchased',
        title: 'Large, on the page a purchase ends on',
        render: () => (
          <CartItem
            size="lg"
            art={
              <img
                src={covers.wearable}
                alt=""
                style={{ width: '100%', height: '100%', objectFit: 'cover' }}
              />
            }
            title="Cyberpunk gloves with a name on two lines"
            creator={{ name: people.ada.name, avatar: <img src={people.ada.picture} alt="" /> }}
            price={<span>97 Credits</span>}
          />
        )
      }
    ]
  },
  {
    name: 'EventCard',
    group: 'Cards',
    summary:
      'An event in a list (small), a day column (day) or a recurring event’s artwork alone (web), with its host, attendees and actions. The cover uses the internal CardImage.',
    components: [
      'EventCard',
      'EventCardHost',
      'EventCardAction',
      'EventCardActionLink',
      'EventCardEmptySlot',
      'EventCardSkeleton'
    ],
    examples: [
      {
        id: 'small',
        title: 'Small, upcoming',
        render: () => (
          <div style={eventWidth}>
            <EventExample
              variant="small"
              title="Morning yoga"
              image={covers.gallery}
              time="9:00 AM"
            />
          </div>
        )
      },
      {
        id: 'small-live',
        title: 'Small, live with players and JUMP IN',
        render: () => (
          <div style={eventWidth}>
            <EventExample
              variant="small"
              title="Music festival main stage"
              image={covers.festival}
              time="Started 5 min ago"
              live
            />
          </div>
        )
      },
      {
        id: 'small-cover-start',
        title: 'Small, cover first (the phone day list): upcoming and live',
        render: () => (
          <div className={layout.row}>
            <div style={eventWidth}>
              <EventExample
                variant="small"
                title="Morning yoga"
                image={covers.gallery}
                time="9:00 AM"
                coverStart
              />
            </div>
            <div style={eventWidth}>
              <EventExample
                variant="small"
                title="Music festival main stage"
                image={covers.festival}
                time="Started 5 min ago"
                live
                coverStart
              />
            </div>
          </div>
        )
      },
      {
        id: 'day',
        title: 'Day (large): upcoming, reminder on, live, and without a cover',
        render: () => (
          <div className={layout.row}>
            <div style={eventWidth}>
              <EventExample
                variant="day"
                title="Art gallery opening"
                image={covers.gallery}
                time="18:00"
              />
            </div>
            <div style={eventWidth}>
              <EventExample
                variant="day"
                title="Reminder set"
                image={covers.gallery}
                time="20:00"
                initiallyReminded
              />
            </div>
            <div style={eventWidth}>
              <EventExample
                variant="day"
                title="Music festival main stage"
                image={covers.festival}
                time="Started 5 min ago"
                live
              />
            </div>
            <div style={eventWidth}>
              <EventCard
                variant="day"
                title="Without a cover"
                href="#event"
                creator={{ name: people.grace.name }}
                time={{ label: '20:00' }}
              />
            </div>
          </div>
        )
      },
      {
        id: 'web',
        title: "Web: a recurring event's artwork, Cerise ring on hover",
        render: () => (
          <div style={{ width: 750, maxWidth: '100%' }}>
            <EventCard
              variant="web"
              title="Art gallery opening"
              href="?component=EventCard#web"
              image={covers.gallery}
            />
          </div>
        )
      },
      {
        id: 'announcement',
        title: 'Visible announcement',
        render: () => (
          <div className={layout.cards}>
            <EventCard
              variant="day"
              title="Reminder set"
              href="#event"
              image={covers.plaza}
              time={{ label: '21:00' }}
              announcement="We will remind you before it starts."
              showAnnouncement
            />
          </div>
        )
      },
      {
        id: 'host',
        title: 'EventCardHost on its own',
        render: () => (
          <div className={layout.stack}>
            <EventCardHost creator={host} />
            <EventCardHost creator={{ name: people.grace.name }} byLabel="hosted by" />
          </div>
        )
      },
      {
        id: 'explorer',
        title:
          'Day, opened by a button (no route), with its community and named faces: upcoming and live',
        note: 'Hover the community logo or a face for the name.',
        render: () => (
          <div className={layout.row}>
            <div style={eventWidth}>
              <EventCard
                variant="day"
                title="Builders meetup"
                onOpen={() => undefined}
                image={covers.plaza}
                creator={{ name: people.grace.name }}
                time={{ label: '2:00 PM' }}
                community={{ name: 'Builders Guild', thumbnail: covers.place }}
                actions={
                  <EventCardAction
                    aria-label="Remind me"
                    aria-pressed={false}
                    label="Remind me"
                    icon={<GeneralReminderOff size={24} aria-hidden="true" />}
                  />
                }
              />
            </div>
            <div style={eventWidth}>
              <EventCard
                variant="day"
                title="Music festival main stage"
                onOpen={() => undefined}
                image={covers.festival}
                creator={host}
                time={{ label: 'Started 5 min ago' }}
                live
                players={24}
                playersLabel="24 online"
                attendees={{ label: 'Friends here', people: attendees }}
                attendeeNames
                community={{ name: 'Festival Crew', thumbnail: covers.place }}
                actions={
                  <>
                    <JumpInCTA size="lg" onClick={() => undefined} />
                    <EventCardAction
                      aria-label="Share"
                      icon={<MenusShare size={24} aria-hidden="true" />}
                    />
                  </>
                }
              />
            </div>
          </div>
        )
      },
      {
        id: 'slots',
        title: 'Day slots: empty, create (hover or focus it) and loading',
        render: () => (
          <div className={layout.row}>
            <div style={eventWidth}>
              <EventCardEmptySlot />
            </div>
            <div style={eventWidth}>
              <EventCardEmptySlot onCreate={() => undefined} />
            </div>
            <div style={eventWidth}>
              <EventCardSkeleton />
            </div>
          </div>
        )
      }
    ]
  },
  {
    name: 'EventBanner',
    group: 'Cards',
    summary:
      'The highlighted event beside the Explorer calendar, as tall as its container: upcoming (date, REMIND ME, add to calendar, share) or live (scene tag, JUMP IN, share, live bar), with its pagination dots.',
    components: ['EventBanner'],
    examples: [
      { id: 'default', title: 'Upcoming', render: () => <EventBannerExample live={false} /> },
      { id: 'live', title: 'Live', render: () => <EventBannerExample live /> }
    ]
  },
  {
    name: 'CommunityCard',
    group: 'Cards',
    summary:
      'A community in a grid. Hover or keyboard focus shrinks the cover and reveals the description.',
    components: ['CommunityCard'],
    examples: [
      {
        id: 'profile',
        title: 'Profile communities with a 16:9 cover',
        render: () => (
          <div className={layout.cards}>
            <CommunityCard
              wideCover
              name="Builders Guild"
              href="#community"
              image={covers.plaza}
              ownerName="By A community founder with a very long display name"
              privacy="public"
            />
            <CommunityCard wideCover loading />
          </div>
        )
      },
      {
        id: 'privacy',
        title: 'Public and private',
        render: () => (
          <div className={layout.cards}>
            <CommunityCard
              name="Builders Guild"
              href="#community"
              image={covers.plaza}
              ownerName={people.ada.name}
              membersLabel="1,340 members"
              description="Scene creators sharing tips, assets and feedback."
            />
            <CommunityCard
              name="Night Owls"
              href="#community"
              image={covers.festival}
              ownerName={people.grace.name}
              privacy="private"
              membersLabel="58 members"
              description="Late-night events, invite only."
            />
          </div>
        )
      },
      {
        id: 'minimal',
        title: 'No cover, owner, count or link, and custom labels',
        render: () => (
          <div className={layout.cards}>
            <CommunityCard name="New community" />
            <CommunityCard
              name="Comunidad"
              href="#community"
              image={covers.gallery}
              privacy="private"
              labels={{ public: 'Pública', private: 'Privada', view: 'Ver' }}
            />
          </div>
        )
      },
      {
        id: 'loading',
        title: 'Loading',
        render: () => (
          <div className={layout.cards}>
            <CommunityCard loading loadingLabel="Loading community" />
          </div>
        )
      }
    ]
  },
  {
    name: 'Photo',
    group: 'Cards',
    summary: 'A photo thumbnail with a separate options trigger.',
    components: ['Photo'],
    examples: [
      {
        id: 'states',
        title: 'Photo, options and loading',
        render: () => (
          <div className={layout.row}>
            <div style={{ width: 288 }}>
              <Photo
                src={covers.gallery}
                label="Open gallery photo"
                onOpen={() => undefined}
                menu={{ label: 'Photo options', onClick: () => undefined }}
              />
            </div>
            <div style={{ width: 288 }}>
              <Photo label="Loading photo" />
            </div>
          </div>
        )
      },
      {
        id: 'hud',
        title: 'The Explorer HUD tile',
        note: 'The photo fills its frame; hover, keyboard focus or an open menu draw a 3px Cerise outline over its edge and show the options trigger on its darker square.',
        render: () => (
          <div className={layout.row}>
            <Photo
              appearance="hud"
              style={{ width: 306, height: 230 }}
              src={covers.gallery}
              label="Open gallery photo"
              onOpen={() => undefined}
              menu={{ label: 'Photo options', onClick: () => undefined }}
            />
            <Photo
              appearance="hud"
              style={{ width: 306, height: 230 }}
              src={covers.gallery}
              label="Open gallery photo"
              onOpen={() => undefined}
              menu={{ label: 'Photo options', expanded: true, onClick: () => undefined }}
            />
            <Photo appearance="hud" style={{ width: 306, height: 230 }} label="Loading photo" />
          </div>
        )
      },
      {
        id: 'pick',
        title: 'Picking photos',
        note: 'With `pick`, hover or keyboard focus shows a checkbox in the top left corner that picks the photo without opening it; a picked photo keeps a solid Ruby outline over a darker plate, and while picking every checkbox stays shown.',
        render: () => <PickedPhotos />
      }
    ]
  },
  {
    name: 'EventDetailPanel',
    group: 'Cards',
    summary: 'An event’s picture, actions, description, dates and place, over a backdrop.',
    components: ['EventDetailPanel'],
    examples: [
      { id: 'upcoming', title: 'Upcoming', render: () => <EventDetailPreview /> },
      { id: 'live', title: 'Live', render: () => <EventDetailPreview live /> },
      {
        id: 'hosted',
        title: 'In the host’s dialog',
        note: 'Without onClose the host draws the dialog, its name and its close control.',
        render: () => (
          <div className={layout.eventDetailFrame}>
            <EventDetailContent />
          </div>
        )
      }
    ]
  },
  {
    name: 'PlaceDetailPanel',
    group: 'Cards',
    summary: 'A place’s live activity, actions and destination.',
    components: ['PlaceDetailPanel'],
    examples: [
      { id: 'details', title: 'Place details', render: () => <PlaceDetailPreview /> },
      {
        id: 'mobile-back-label',
        title: 'Place details with a visible back label on phones',
        render: () => <PlaceDetailPreview showMobileBackLabel />
      }
    ]
  },
  {
    name: 'PlaceCard',
    group: 'Cards',
    summary: 'A place in the Explore grid or the Live Now rail.',
    components: ['PlaceCard'],
    examples: [
      {
        id: 'below',
        title: 'Web and Explorer at 358 px',
        render: () => (
          <div className={`${layout.placeCards} ${layout.placeComparison}`}>
            {(['web', 'explorer'] as const).map((product) => (
              <div key={product}>
                <h3>{product === 'web' ? 'Web' : 'Explorer'}</h3>
                <PlaceCardPreview product={product} />
                <PlaceCard product={product} loading loadingLabel={`Loading ${product} place`} />
              </div>
            ))}
          </div>
        )
      },
      {
        id: 'access',
        title: 'Invite-only and password-protected places',
        render: () => (
          <div className={layout.placeCards}>
            <div>
              <PlaceCardPreview product="web" access="no-access" title="Members' gallery" />
            </div>
            <div>
              <PlaceCardPreview product="explorer" access="password" title="Private festival" />
            </div>
          </div>
        )
      },
      {
        id: 'grid',
        title: 'Grid: default, featured and live',
        render: () => (
          <div className={layout.cards}>
            <PlaceCard
              title="Genesis Plaza"
              href="#place"
              jumpHref="#jump"
              image={covers.plaza}
              coords="0,0"
              creator={{ name: people.ada.name, avatar: people.ada.picture }}
              players={12}
              playersLabel="12 online"
            />
            <PlaceCard
              title="Featured gallery"
              href="#place"
              jumpHref="#jump"
              image={covers.gallery}
              coords="-30,12"
              featured
            />
            <PlaceCard
              title="Festival grounds"
              href="#place"
              jumpHref="#jump"
              image={covers.festival}
              coords="52,-8"
              live
              liveEventName="Music festival"
              players={240}
            />
          </div>
        )
      },
      {
        id: 'live',
        title: 'Live rail variant',
        render: () => (
          <div className={layout.cards}>
            <PlaceCard
              variant="live"
              title="Festival grounds"
              href="#place"
              jumpHref="#jump"
              image={covers.festival}
              live
              players={240}
              creator={{ name: people.grace.name, avatar: people.grace.picture }}
            />
          </div>
        )
      },
      {
        id: 'states',
        title: 'Loading, no JUMP IN and no cover',
        render: () => (
          <div className={layout.cards}>
            <PlaceCard loading loadingLabel="Loading place" />
            <PlaceCard loading="with-actions" loadingLabel="Loading place with actions" />
            <PlaceCard title="Details only" href="#place" image={covers.plaza} coords="10,10" />
            <PlaceCard title="No cover" coords="1,1" />
          </div>
        )
      }
    ]
  },
  {
    name: 'ShopCard',
    group: 'Cards',
    summary: 'An item in the Shop or a catalogue grid, with its price and loading skeleton.',
    components: [
      'ShopCard',
      'ShopCardFavorite',
      'ShopCardPrice',
      'ShopCardSkeleton',
      'ShopDiscountBadge'
    ],
    examples: [
      {
        id: 'rarities',
        title: 'Rarities',
        render: () => (
          <div className={layout.cards}>
            {rarities.map((rarity) => (
              <ShopCard
                key={rarity}
                name={`${rarity} gloves`}
                image={covers.wearable}
                rarity={rarity}
                categoryIcon={<BackpackUpperBody size={16} aria-hidden="true" />}
                creator={people.ada}
                price={<ShopCardPrice kind="credits" amount="120" />}
                href="#item"
              />
            ))}
          </div>
        )
      },
      {
        id: 'prices',
        title: 'Prices, discount and actions',
        render: () => (
          <div className={layout.cards}>
            <ShopCard
              name="On sale"
              image={covers.emote}
              rarity="epic"
              discount="-20%"
              price={<ShopCardPrice kind="mana" amount="45" network="polygon" />}
              actions={<CardActionButton aria-label="Add to favourites" />}
              href="#item"
            />
            <ShopCard
              name="Ethereum item"
              image={covers.wearable}
              rarity="legendary"
              price={<ShopCardPrice kind="mana" amount="1,200" network="ethereum" />}
              href="#item"
            />
            <ShopCard
              name="Not for sale"
              placeholder={<BackpackUpperBody size={48} aria-hidden="true" />}
              price={<ShopCardPrice kind="none" label="Not for sale" />}
              href="#item"
            />
          </div>
        )
      },
      {
        id: 'note',
        title: "A suggestion's note",
        note: 'The reason a suggestion was made, one line under the creator: on a hovering desktop it shows with the actions, and the card grows by its height.',
        render: () => (
          <div className={layout.cards}>
            <ShopCard
              name="Suggested gloves"
              image={covers.wearable}
              rarity="rare"
              creator={people.ada}
              price={<ShopCardPrice kind="credits" amount="120" />}
              note="Because you own items from this creator"
              href="#item"
            />
          </div>
        )
      },
      {
        id: 'price-start',
        title: 'Price leading its row',
        note: 'priceAlign="start", as the NAMEs card draws it (no tags before the price).',
        render: () => (
          <div className={layout.cards}>
            <ShopCard
              variant="catalogue"
              name="nacho.dcl.eth"
              placeholder={<BackpackUpperBody size={48} aria-hidden="true" />}
              subtitle="Decentraland Name"
              price={<ShopCardPrice kind="mana" amount="250" network="ethereum" />}
              priceAlign="start"
              href="#item"
            />
          </div>
        )
      },
      {
        id: 'price-bottom',
        title: 'Prices on one line across a row',
        note: 'priceAlign="bottom", as the catalogue draws what an item is resold for on Ethereum: one long price drops under its tags on a wide window, and the cards beside it keep theirs at the same height.',
        render: () => (
          <div className={layout.cards}>
            {['60', '1,250,000.5', '95'].map((amount) => (
              <ShopCard
                key={amount}
                variant="catalogue"
                name="Pumpkin Mouth"
                rarity="legendary"
                image={covers.wearable}
                categoryIcon={<BackpackUpperBody size={16} aria-hidden="true" />}
                creator={people.ada}
                price={<ShopCardPrice kind="mana" amount={amount} network="ethereum" />}
                priceAlign="bottom"
                href="#item"
              />
            ))}
          </div>
        )
      },
      {
        id: 'large-flap-status',
        title: 'Large flap and a status price',
        note: 'flapSize="large" and priceStatus, as the in-world Shop grid draws its 187px cards: the 74px flap, and a status on one line, beside the tags where it fits, under them beside the widest.',
        render: () => (
          <div className={layout.cards}>
            <ShopCard
              name="Common, not for sale"
              image={covers.wearable}
              rarity="common"
              categoryIcon={<BackpackUpperBody size={26} aria-hidden="true" />}
              flapSize="large"
              price="Not for sale"
              priceStatus
              href="#item"
            />
            <ShopCard
              name="Legendary, not for sale"
              image={covers.emote}
              rarity="legendary"
              categoryIcon={<BackpackUpperBody size={26} aria-hidden="true" />}
              flapSize="large"
              price="Not for sale"
              priceStatus
              href="#item"
            />
          </div>
        )
      },
      {
        id: 'catalogue',
        title: 'Catalogue variant and toggle selection',
        render: () => (
          <div className={layout.cards}>
            <ShopCard
              variant="catalogue"
              name="Catalogue gloves"
              image={covers.wearable}
              rarity="uncommon"
              creator={people.grace}
              price={<ShopCardPrice kind="credits" amount="1,234,567" />}
              href="#item"
            />
            <SelectableShopCard />
          </div>
        )
      },
      {
        id: 'discount-badge',
        title: 'ShopDiscountBadge',
        render: () => (
          <div className={layout.row}>
            <ShopDiscountBadge label="-20%" />
            <ShopDiscountBadge label="-35%" size="lg" />
          </div>
        )
      },
      {
        id: 'tile',
        title: 'Tile: a profile grid, the price under the rarity tag and the actions on hover',
        note: 'Point at a card, or tab to its actions: they take the place of the tag and the price. The last has none and does not answer the pointer.',
        render: () => (
          <div className={layout.shopTiles}>
            <ShopCard
              variant="tile"
              name="Swing this way"
              image={covers.emote}
              rarity="epic"
              categoryIcon={<BackpackUpperBody size={20} aria-hidden="true" />}
              price={<ShopCardPrice kind="credits" coin amount="13" />}
              headingLevel={3}
              actions={
                <>
                  <Button size="sm">Buy</Button>
                  <Button
                    variant="secondaryLight"
                    size="sm"
                    href="#item"
                    aria-label="Open Swing this way on the web"
                  >
                    <GeneralExternalLink size={16} aria-hidden="true" />
                  </Button>
                </>
              }
            />
            <ShopCard
              variant="tile"
              name="Golden gloves"
              image={covers.wearable}
              rarity="legendary"
              categoryIcon={<BackpackUpperBody size={20} aria-hidden="true" />}
              headingLevel={3}
              actions={
                <Button
                  variant="secondaryLight"
                  size="sm"
                  href="#item"
                  endIcon={<GeneralExternalLink aria-hidden="true" />}
                >
                  View
                </Button>
              }
            />
            <ShopCard
              variant="tile"
              name="Plain gloves"
              image={covers.wearable}
              rarity="base"
              categoryIcon={<BackpackUpperBody size={20} aria-hidden="true" />}
              headingLevel={3}
            />
          </div>
        )
      },
      {
        id: 'ribbon',
        title: 'Ribbon on a Shop card',
        render: () => (
          <div className={layout.cards}>
            <ShopCard
              name="Ribbon gloves"
              image={covers.wearable}
              rarity="rare"
              ribbon="On sale"
              price={<ShopCardPrice kind="credits" amount="120" />}
              href="#item"
            />
          </div>
        )
      },
      {
        id: 'skeleton',
        title: 'ShopCardSkeleton',
        render: () => (
          <div className={layout.cards}>
            <ShopCardSkeleton />
            <ShopCardSkeleton />
          </div>
        )
      }
    ]
  },
  {
    name: 'WearableCard',
    group: 'Cards',
    summary:
      'An item tile of the Explorer HUD backpack: its thumbnail on its rarity, an equipped ring, and an action on hover.',
    components: ['WearableCard'],
    examples: [
      {
        id: 'rarities',
        title: 'Every rarity and none, drawn without a host picture',
        note: 'Point at a card for its lift and its EQUIP action. A host passes its own tile, flap, ring and panel pictures.',
        render: () => (
          <div className={layout.tiles}>
            {itemRarities.map((rarity) => (
              <WearableCard
                key={rarity}
                name={`${titled(rarity)} gloves`}
                thumbnail={covers.wearable}
                rarity={rarity}
                categoryIcon={glyph}
              />
            ))}
          </div>
        )
      },
      {
        id: 'states',
        title:
          'Equipped, selected, new, smart, in an emote slot, incompatible, one that cannot be taken off, and without a picture',
        note: 'The incompatible card says why on hover. A missing thumbnail leaves the tile alone.',
        render: () => (
          <div className={layout.tiles}>
            <WearableCard
              name="Equipped gloves"
              thumbnail={covers.wearable}
              rarity="legendary"
              categoryIcon={glyph}
              equipped
            />
            <WearableCard
              name="Selected gloves"
              thumbnail={covers.wearable}
              rarity="epic"
              categoryIcon={glyph}
              selected
            />
            <WearableCard
              name="New gloves"
              thumbnail={covers.wearable}
              rarity="uncommon"
              categoryIcon={glyph}
              isNew
            />
            <WearableCard
              name="Smart gloves"
              thumbnail={covers.wearable}
              rarity="mythic"
              categoryIcon={glyph}
              isSmart
            />
            <WearableCard
              name="Unicycle"
              thumbnail={covers.emote}
              rarity="rare"
              categoryIcon={glyph}
              equipped
              slotNumber={3}
            />
            <WearableCard
              name="Incompatible gloves"
              thumbnail={covers.wearable}
              rarity="common"
              categoryIcon={glyph}
              incompatible
            />
            <WearableCard
              name="Body shape"
              thumbnail={covers.wearable}
              categoryIcon={glyph}
              equipped
              unequippable={false}
            />
            <WearableCard name="No picture" rarity="unique" categoryIcon={glyph} />
          </div>
        )
      },
      {
        id: 'pick',
        title: 'Tiles to pick: a count, the chosen one ringed, and one a note covers',
        note: 'Press a tile to choose it. The covered one takes no press.',
        render: () => <SelectableWearableCards />
      }
    ]
  },
  {
    name: 'EmoteSlot',
    group: 'Cards',
    summary:
      "An emote slot of the Explorer HUD backpack: the slot's number, its emote's name and picture, orange while the next equip fills it.",
    components: ['EmoteSlot'],
    examples: [
      {
        id: 'states',
        title: 'Empty, holding an emote, and the selected slot',
        note: 'Point at a slot that holds an emote for its unequip button. A host passes its own deck and rarity tile.',
        render: () => (
          <div className={layout.stack}>
            <EmoteSlot number={1} />
            <EmoteSlot
              number={2}
              name="Wave"
              thumbnail={covers.emote}
              rarity="epic"
              onUnequip={() => undefined}
            />
            <EmoteSlot
              number={3}
              name="Dance with me"
              thumbnail={covers.emote}
              rarity="legendary"
              selected
            />
          </div>
        )
      }
    ]
  },
  {
    name: 'OutfitSlot',
    group: 'Cards',
    summary:
      'A saved outfit slot of the Explorer HUD backpack: empty, inviting a save, busy, or holding an outfit.',
    components: ['OutfitSlot'],
    examples: [
      {
        id: 'states',
        title: 'Empty, inviting a save, busy, and a saved outfit',
        note: 'Point at the saved outfit for its delete and EQUIP buttons. A host passes its own silhouette and picture.',
        render: () => (
          <div className={layout.row}>
            <OutfitSlot state="empty" labels={outfitLabels(1)} />
            <OutfitSlot state="empty" invite labels={outfitLabels(2)} />
            <OutfitSlot state="busy" labels={outfitLabels(3)} />
            <OutfitSlot state="outfit" equipped labels={outfitLabels(4)} picture={covers.emote} />
          </div>
        )
      }
    ]
  },
  {
    name: 'WearableSlot',
    group: 'Cards',
    summary:
      "A category slot of the Explorer HUD backpack: the category's glyph and the equipped item on its rarity, orange while it filters.",
    components: ['WearableSlot'],
    examples: [
      {
        id: 'states',
        title: 'Empty, holding an item, selected, and hidden by another item',
        note: 'Point at a slot that holds an item for its unequip button. A host passes its own rarity tile.',
        render: () => (
          <div className={layout.tiles}>
            <WearableSlot
              label="Upper body"
              icon={<BackpackUpperBody size={40} aria-hidden="true" />}
            />
            <WearableSlot
              label="Upper body"
              icon={<BackpackUpperBody size={40} aria-hidden="true" />}
              thumbnail={covers.wearable}
              rarity="epic"
              onUnequip={() => undefined}
            />
            <WearableSlot
              label="Upper body"
              icon={<BackpackUpperBody size={40} aria-hidden="true" />}
              thumbnail={covers.wearable}
              rarity="legendary"
              selected
            />
            <WearableSlot
              label="Upper body"
              icon={<BackpackUpperBody size={40} aria-hidden="true" />}
              thumbnail={covers.wearable}
              rarity="rare"
              hidden
              onToggleHidden={() => undefined}
              hiddenIcon={<GeneralHidePreview size={20} aria-hidden="true" />}
            />
          </div>
        )
      }
    ]
  },
  {
    name: 'EquippedItemCard',
    group: 'Cards',
    summary:
      'An item a profile shows: its thumbnail on its rarity, its name, a rarity tag and a link to its sale.',
    components: ['EquippedItemCard'],
    examples: [
      {
        id: 'rarities',
        title: 'Every rarity, none, and one the foundations do not colour',
        note: 'Every other card is on sale: point at it for its frame and its link.',
        render: () => (
          <div className={layout.itemCards}>
            {[...itemRarities.slice(0, 8), undefined, 'golden'].map((rarity, index) => (
              <EquippedItemCard
                key={rarity ?? 'none'}
                name={rarity ? `${titled(rarity)} gloves` : 'Plain gloves'}
                thumbnail={covers.wearable}
                rarity={rarity}
                shopUrl={index % 2 === 0 ? '#item' : undefined}
                categoryIcon={glyph}
              />
            ))}
          </div>
        )
      },
      {
        id: 'pinned',
        title: 'The link kept in the card, with a price, a long name and no picture',
        render: () => (
          <div className={layout.itemCards}>
            <EquippedItemCard
              name="Epic gloves"
              thumbnail={covers.wearable}
              rarity="epic"
              shopUrl="#item"
              shopLabel="Buy"
              price="25 Credits"
              pinShop
              categoryIcon={glyph}
            />
            <EquippedItemCard
              name="A pair of gloves whose name is far too long for one line"
              thumbnail={covers.wearable}
              rarity="legendary"
              shopUrl="#item"
              shopLabel="View"
              pinShop
              categoryIcon={glyph}
            />
            <EquippedItemCard name="No picture" rarity="rare" shopUrl="#item" pinShop />
            <EquippedItemCard rarity="unique" price="120 MANA" />
          </div>
        )
      },
      {
        id: 'action',
        title: 'With an action: the picture is a button, and a click anywhere on the card runs it',
        render: () => (
          <div className={layout.itemCards}>
            <EquippedItemCard
              name="Disco"
              thumbnail={covers.wearable}
              rarity="epic"
              categoryIcon={glyph}
              onAction={() => undefined}
              actionLabel="Play Disco"
            />
            <EquippedItemCard
              name="Disco, on sale"
              thumbnail={covers.wearable}
              rarity="rare"
              shopUrl="#item"
              categoryIcon={glyph}
              onAction={() => undefined}
              actionLabel="Play Disco, on sale"
            />
          </div>
        )
      }
    ]
  },
  {
    name: 'VideoCard',
    group: 'Cards',
    summary: "Figma's video-card: a looping clip that plays inside the card.",
    components: ['VideoCard'],
    examples: [
      {
        id: 'default',
        title: 'Clip at rest',
        note: 'Poster, play button and duration. On a desktop mouse, hovering plays it muted; on touch a tap plays it. The gallery has no clip file, so playing returns to the poster.',
        render: () => (
          <VideoCard
            as="div"
            item={{
              id: 'clip',
              image: covers.plaza,
              video: '',
              creator: { name: people.ada.name, avatarUrl: people.ada.picture }
            }}
            labels={videoLabels}
          />
        )
      },
      {
        id: 'creator-info',
        title: 'With creator info',
        note: "Figma's creator-info line at the end of the footer, and the creator's name as a profile link.",
        render: () => (
          <VideoCard
            as="div"
            item={{
              id: 'clip-info',
              image: covers.gallery,
              video: '',
              creator: {
                name: people.grace.name,
                href: '#profile',
                avatarUrl: people.grace.picture
              },
              info: 'Creator info'
            }}
            labels={videoLabels}
          />
        )
      }
    ]
  },
  {
    name: 'BlogCard',
    group: 'Cards',
    summary: 'A blog post in a list, standard or related.',
    components: ['BlogCard'],
    examples: [
      {
        id: 'index',
        title: 'Blog index grid',
        note: "In the Blog index's grid: three columns up to 1312px, two below 1024px, one below 768px. Hover a card with a pointer at 768px or wider.",
        render: () => (
          <ul className={layout.blogIndex}>
            {blogPosts.map((post) => (
              <li key={post.title}>
                <BlogCard
                  title={post.title}
                  href="#post"
                  cover={<img src={post.cover} alt="" />}
                  category={post.category}
                  metadata={post.date}
                  author={people.ada.name}
                />
              </li>
            ))}
          </ul>
        )
      },
      {
        id: 'related',
        title: 'Related posts',
        note: 'variant="related" in an article\'s related grid, up to 1180px.',
        render: () => (
          <ul className={layout.blogRelated}>
            {blogPosts.map((post) => (
              <li key={post.title}>
                <BlogCard
                  variant="related"
                  title={post.title}
                  href="#post"
                  cover={<img src={post.cover} alt="" />}
                  category={post.category}
                  metadata={post.date}
                />
              </li>
            ))}
          </ul>
        )
      },
      {
        id: 'no-cover',
        title: 'Without a cover',
        render: () => (
          <ul className={layout.blogIndex}>
            <li>
              <BlogCard title="Release notes" href="#post" metadata="5 min read" />
            </li>
          </ul>
        )
      },
      {
        id: 'loading',
        title: 'Loading',
        note: 'loading draws a busy skeleton sized for a post with a two-line title and a 24px category badge, as Sites cards carry; the loaded card beside it has that content, so the two match.',
        render: () => (
          <div className={layout.blogGrids}>
            <ul className={layout.blogIndex}>
              <li>
                <BlogCard
                  title={loadedTitle}
                  href="#post"
                  cover={<img src={blogPosts[0]!.cover} alt="" />}
                  category={<span className={layout.blogBadge}>Announcements</span>}
                  metadata={blogPosts[0]!.date}
                  author={people.ada.name}
                />
              </li>
              <li>
                <BlogCard loading loadingLabel="Loading a post" />
              </li>
              <li>
                <BlogCard loading loadingLabel="Loading a post" />
              </li>
            </ul>
            <ul className={layout.blogRelated}>
              <li>
                <BlogCard
                  variant="related"
                  title={loadedTitle}
                  href="#post"
                  cover={<img src={blogPosts[1]!.cover} alt="" />}
                  category={<span className={layout.blogBadge}>Guides</span>}
                  metadata={blogPosts[1]!.date}
                />
              </li>
              <li>
                <BlogCard variant="related" loading loadingLabel="Loading a related post" />
              </li>
              <li>
                <BlogCard variant="related" loading loadingLabel="Loading a related post" />
              </li>
            </ul>
          </div>
        )
      },
      {
        id: 'focus',
        title: 'Hover and keyboard focus',
        note: 'At 768px or wider, hover or keyboard focus raises the card, strengthens its border and underlines the title. Focus the card shows it through keyboard focus, without a pointer.',
        render: () => <FocusedBlogCard />
      }
    ]
  },
  {
    name: 'BlogBanner',
    group: 'Cards',
    summary: 'The featured post banner.',
    components: ['BlogBanner'],
    examples: [
      {
        id: 'banner',
        title: 'Featured post',
        render: () => (
          <BlogBanner
            title="Building the open metaverse"
            href="#post"
            cover={<img src={covers.festival} alt="" />}
            category="Featured"
            metadata="Jan 2, 2026"
            summary="How the community shapes what comes next."
            actionLabel="Read more"
          />
        )
      },
      {
        id: 'minimal',
        title: 'Without cover or summary',
        render: () => <BlogBanner title="Short banner" href="#post" actionLabel="Read" />
      }
    ]
  },
  {
    name: 'CampaignBanner',
    group: 'Cards',
    summary:
      "A Shop campaign's banner: its art, lettering included, with the call to action on one side.",
    components: ['CampaignBanner'],
    examples: [
      {
        id: 'web-right',
        title: 'Web hero, call to action on the right',
        note: 'The Shop overview: 1920 by 300, a square below 768px with the action at the bottom, the art painted eagerly at its final size.',
        render: () => (
          <CampaignBanner
            art={{ desktop: covers.plaza, mobile: covers.place }}
            alt="Genesis Plaza week"
            cta={{ label: 'Explore collection', href: '#event' }}
          />
        )
      },
      {
        id: 'web-left',
        title: 'Web hero, call to action on the left',
        render: () => (
          <CampaignBanner
            art={{ desktop: covers.gallery }}
            alt="Watch party"
            ctaSide="left"
            background="#1a0b2e"
            cta={{ label: 'Explore collection', href: '#event' }}
          />
        )
      },
      {
        id: 'web-none',
        title: 'Web hero without a call to action',
        note: "The campaign's own page, where the action would lead back to itself.",
        render: () => <CampaignBanner art={{ desktop: covers.plaza }} alt="Genesis Plaza week" />
      },
      {
        id: 'in-world-right',
        title: 'In-world banner, call to action on the right',
        note: "The in-world Shop's 1321 by 228 banner, rounded, its HUD button 258 by 48 with the design's chevron, decorative.",
        render: () => (
          <CampaignBanner
            variant="inWorld"
            art={{ desktop: covers.plaza }}
            alt="Genesis Plaza week"
            cta={{ label: 'Explore collection', onPress: () => {} }}
          />
        )
      },
      {
        id: 'in-world-left',
        title: 'In-world banner, call to action on the left',
        render: () => (
          <CampaignBanner
            variant="inWorld"
            art={{ desktop: covers.gallery }}
            alt="Watch party"
            ctaSide="left"
            cta={{ label: 'Explore collection', onPress: () => {} }}
          />
        )
      }
    ]
  }
]
