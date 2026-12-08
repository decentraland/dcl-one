
import {
  bridgeChannelName,
  type ActiveCommunityVoiceChat,
  type AppNotification,
  type Badge,
  type BadgeTier,
  type BindingEntry,
  type Community,
  type CommunityChannel,
  type CommunityMember,
  type CommunityMemberSection,
  type CommunityPost,
  type CommunityRequestMember,
  type DmHistoryEntry,
  type Emote,
  type Envelope,
  type GalleryPhoto,
  type GiftableItem,
  type Outfit,
  type OutfitsMetadata,
  type PageToScene,
  type PhotoModeSnapshot,
  type Profile,
  type SaveProfileRequest,
  type SceneToPage,
  type Setting,
  type TextureOptimizationMessage,
  type VoiceChatActionWire,
  type VoiceChatParticipant,
  type VoiceChatRole,
  type VoiceChatState,
  type Wearable
} from './protocol'
import { applyProfileEdit } from './profileEdit'
import { LOBBY_STAGE_PRESETS } from './lobbyStage'
import { mentionName } from './mention'
import { CHAT_REACTIONS_SETTING } from '../features/chat/reactions'
import { mockEventList, mockEventPlaces, setMockReminder } from './mockEvents'
import type { Color3, PortableInfo, PortableState } from './generated/index'
import { GENESIS_SATELLITE_VIEW } from '../features/map/atlas'
import { fixMapPublicReads } from '../features/map/mapApi'
import { MOCK_MAP_PINS, MOCK_NEARBY_PLAYERS, MOCK_PEERS, MOCK_POIS, mockMapReply } from './mockMap'
import { DEFAULT_REALM } from '@hud-host'

const REFERENCE_EVENTS: [string, string, number][][] = [
  [['Tower Smash Arena', 'Razzor', 17], ['CELERES PROMO DAY', 'Gorillas', 17], ['RED LIGHT GREEN LIGHT', 'oldguy', 17], ['Voxel Art', 'MiguelAmargo', 18], ['TGIF - Social HangOut', 'DiyaoTheGod', 19], ['Cult Horror Club', 'Decentraland Foundation', 20], ['Hang with AudioHotLab', 'RowsliMobile', 21]],
  [['The Meta Beast Roar', 'aKIDcalledMAKE', 2], ["DJ LosCat's Pink Oasis", 'LosCat', 5], ['Poker Night', 'OtoLam', 7], ['Daily Drop Party', 'Streetwear', 11 + 50 / 60], ['VIP Lounge', 'FabioDeGaetano', 12], ['SkeleFrenz Gamenight', 'Luvlee17', 15], ['Live DJ Music and Dance', 'CarlFravel', 16]],
  [['Classic Royal', 'Shungite', 0], ['AFTER-HOURS', 'Crypt0M1notaur', 2], ['ESCORT THE VIP - Team Battle', 'FabioDeGaetano', 11], ['Sunday Rumble @ Knights', 'Villager', 13.5], ['Tournament Party 🏆', 'AdventureLand', 15], ['Skatable — All you can skate', 'HEAVENYEAH', 16 + 20 / 60], ['The First Portal Night', 'pablo', 17]],
  [['Amargo Cosmic Adventure', 'MiguelAmargo', 0], ["Open Haus @ L'Impératrice", 'EmpressTrash', 3], ['Poker Night', 'OtoLam', 4], ['Movie Night With StoneyEye', 'StoneyEye', 6], ['Vinyl Tea Party', 'Billyjuice', 8], ['WEEK BUILDER KICKOFF', 'sebga', 12], ['Career Mondays for Builders', 'Decentraland Foundation', 14]],
  [['Beyond The NFT', 'Mods', 1], ['Poker Night', 'OtoLam', 5], ['Introduction to Yoga Flow', 'ClydeRouge', 9], ['The Absolute Basics of Building', 'Canessa', 17], ['Unity Music Festival afterparty', 'CarlFravel', 17], ['Immersive Arts Community', 'fractilians', 18], ['Pixel Arcade Trivia Night', 'PixelArcade', 19]]
]
function referenceEvents(msg: Parameters<typeof mockEventList>[0]): ReturnType<typeof mockEventList> {
  if (msg.list === 'live' || msg.list === 'highlight') return []
  const midnight = new Date()
  midnight.setHours(0, 0, 0, 0)
  const template = mockEventList({ ...msg, from: undefined, to: undefined }).find((e) => !e.live && !e.highlighted && e.community_id == null)
  if (template == null) return []
  const from = msg.from != null ? Date.parse(msg.from) : -Infinity
  const to = msg.to != null ? Date.parse(msg.to) : Infinity
  return REFERENCE_EVENTS.flatMap((day, d) =>
    day.map(([name, user_name, hour], i) => {
      const start = midnight.getTime() + d * 86_400_000 + hour * 3_600_000
      const at = new Date(start).toISOString()
      const until = new Date(start + 2 * 3_600_000).toISOString()
      const first = d === 0 && i === 0
      const detail = first
        ? { description: 'See if you can get a high score! The scoreboard has fifty slots and is filling up fast, with scores and stars to earn.', duration: 6 * 3_600_000, finish_at: new Date(start + 6 * 3_600_000).toISOString(), next_finish_at: new Date(start + 6 * 3_600_000).toISOString(), recurrent: true, recurrent_dates: [at, new Date(start + 86_400_000).toISOString()], x: -67, y: -116 }
        : {}
      return { ...template, id: `ref-${d}-${i}`, name, user_name, image: `https://picsum.photos/seed/ref${d}${i}/680/368`, start_at: at, next_start_at: at, finish_at: until, next_finish_at: until, recurrent: false, recurrent_dates: [at], attending: false, world: false, server: null, scene_name: name, place_id: 'place-2', ...detail }
    })
  ).filter((e) => Date.parse(e.next_start_at ?? '') >= from && Date.parse(e.next_start_at ?? '') <= to)
}

const badgeImg = (seed: string): string => `https://picsum.photos/seed/${seed}/96/96`
const tier = (badge: string, name: string, steps: string, unlockedAt?: number): BadgeTier => ({
  id: `${badge}-${name.toLowerCase()}`,
  name,
  description: `${steps} Genesis City scenes explored (for at least 1 min)`,
  image: badgeImg(`${badge}-${name}`),
  unlockedAt
})
type MockBadge = Badge & { category: string }
const lockedBadge = (category: string, id: string, name: string, description: string): MockBadge => ({ id, name, description, image: badgeImg(id), locked: true, category })
function mockBadges(): MockBadge[] {
  return [
    { id: 'dclcitizen', name: 'Decentraland Citizen', description: 'Landed in Decentraland', image: badgeImg('citizen'), unlockedAt: Date.UTC(2026, 9, 4, 14, 16), category: 'Explorer' },
    {
      id: 'traveler',
      name: 'Traveler',
      description: 'Genesis City scenes explored',
      image: badgeImg('traveler-Starter'),
      locked: true,
      progress: { done: 0, target: 1 },
      tiers: [tier('traveler', 'Starter', '1'), tier('traveler', 'Bronze', '50'), tier('traveler', 'Silver', '250'), tier('traveler', 'Gold', '1,000'), tier('traveler', 'Platinum', '2,500'), tier('traveler', 'Diamond', '10,000')],
      category: 'Explorer'
    },
    { id: 'moves_master', name: 'Moves Master', description: 'Emotes played', image: badgeImg('moves-Starter'), locked: true, progress: { done: 0, target: 100 }, tiers: [tier('moves', 'Starter', '100'), tier('moves', 'Bronze', '500'), tier('moves', 'Silver', '1,000')], category: 'Explorer' },
    lockedBadge('Explorer', 'vertical_voyager', 'Vertical Voyager', 'Reached 500m above ground'),
    { ...lockedBadge('Explorer', 'walkabout_wanderer', 'Walkabout Wanderer', 'Steps walked in Decentraland'), progress: { done: 0, target: 10000 } },
    lockedBadge('Collector', 'epic_ensemble', 'Epic Ensemble', 'Equipped at least 3 Epic Wearables at the same time'),
    lockedBadge('Collector', 'regally_rare', 'Regally Rare', 'Equipped at least 3 Rare Wearables at the same time'),
    lockedBadge('Collector', 'legendary_look', 'Legendary Look', 'Equipped at least 3 Legendary Wearables at the same time'),
    lockedBadge('Collector', 'mythic_model', 'Mythic Model', 'Equipped at least 3 Mythic Wearables at the same time'),
    lockedBadge('Collector', 'unique_unicorn', 'Unique Unicorn', 'Equipped at least 3 Unique Wearables at the same time'),
    lockedBadge('Collector', 'exotic_elegance', 'Exotic Elegance', 'Equipped at least 3 Exotic Wearables at the same time'),
    lockedBadge('Collector', 'emotionista', 'Emotionista', 'Emotes purchased'),
    lockedBadge('Collector', 'fashionista', 'Fashionista', 'Wearables purchased'),
    lockedBadge('Creator', 'emote_creator', 'Emote Creator', 'Emotes published'),
    lockedBadge('Creator', 'wearable_designer', 'Wearable Designer', 'Wearables published'),
    lockedBadge('Socializer', 'profile_pro', 'Profile Pro', 'Completed your profile'),
    { ...lockedBadge('Socializer', 'social_butterfly', 'Social Butterfly', 'Friends made'), progress: { done: 0, target: 5 } },
    { ...lockedBadge('Builder', 'open_for_business', 'Open for Business', 'Listed 2 items on the Marketplace'), progress: { done: 0, target: 2 } }
  ]
}

function richProfile(address: string, name: string, isGuest: boolean): Profile {
  const bare = mockAccount() === 'empty'
  return {
    address,
    name,
    picture: 'https://profile-images.decentraland.org/entities/bafkreid5btlh76opew65hxu6dtkdo6ybqhymdof6vrrmjy2p5a74oy4huq/face.png',
    bodyImage: `https://picsum.photos/seed/${encodeURIComponent(address)}/360/760`,
    hasClaimedName: !name.includes('#'),
    isGuest,
    description: bare ? 'rig test avatar' : 'Exploring Decentraland one plaza at a time. 🌅 DCL citizen since 2022.',
    links: bare ? [] : [
      { title: 'Twitter', url: 'https://twitter.com' },
      { title: 'Discord', url: 'https://discord.com' }
    ],
    badges: mockBadges(),
    equippedWearables: equippedNow(),
    equippedEmotes: mockEquippedEmotes().filter((e) => e.slot != null),
    info: bare ? {} : {
      gender: 'Male',
      birthdate: '1991-11-26',
      pronouns: 'He / Him',
      relationship: 'Single',
      sexualOrientation: 'Heterosexual',
      language: 'Persian',
      country: 'Argentina',
      profession: 'IT',
      employment: 'Chilling',
      hobby: 'games.movie.party',
      realName: 'mohammad'
    }
  }
}

const MOCK_NEARBY = [
  { address: '0x5854cce95d5e25817b41f4c41f06b695a83bc495', name: 'Mojito', picture: 'https://profile-images.decentraland.org/entities/bafkreid5btlh76opew65hxu6dtkdo6ybqhymdof6vrrmjy2p5a74oy4huq/face.png' },
  { address: '0x6723dcb07f3ca735223cd1c0acfa62dd994a1bb4', name: 'Sharknado', picture: 'https://profile-images.decentraland.org/entities/bafkreie5bpho47gnh3jrfxoezwc4pxffup4cmmhmdxsmpf3oslopxb4enm/face.png' },
  { address: '0x1e105bb213754519903788022b962fe2b9c4b263', name: 'Pravus', picture: 'https://profile-images.decentraland.org/entities/bafkreig4xay5oxgbf75hwkjefx5hgdcdvm6a4tnpiisltslxf4jtajkbyq/face.png' },
  { address: '0x9f8c2a1b4d6e7f0a3b5c8d9e1f2a4b6c8d0e1f23', name: 'Johnny', claimed: false },
  { address: '0x3a1b2c4d5e6f7081920a3b4c5d6e7f8091a2b3c4', name: 'Clara' },
  { address: '0x77a0b1c2d3e4f5061728394a5b6c7d8e9f001122', name: 'SpottyGoat' },
  { address: '0xc0ffee254729296a45a3885639ac7e10f9d54979', name: '' }
]

const MOCK_OWNED_PLACES = [
  { id: 'place-land-1', isWorld: false, label: 'Mock Plaza (12,-34)', ownerName: 'You' },
  { id: 'place-world-1', isWorld: true, label: 'Mock Mansion (mock.dcl.eth)', ownerName: 'You' }
]
const mockLinkedPlaces = new Map<string, string[]>()
const mockRemovedPlaces = new Map<string, Set<string>>()
const MOCK_POSTS_PAGE = 10
const mockPosts = new Map<string, CommunityPost[]>()
const MOCK_POST_TEXTS = [
  'It was TIME for an update. See you all in the new Plaza. Enjoy!',
  'EPIC Launch Party happening now in the theatre!',
  'Hey everyone! Happy Epic and Mobile Launch Day!!! Please help us spread the word and get ready to celebrate together on April 2nd! It will be EPIC.'
]
function postsOf(id: string): CommunityPost[] {
  let posts = mockPosts.get(id)
  if (posts == null) {
    const day = 24 * 60 * 60 * 1000
    posts = Array.from({ length: 13 }, (_, i) => {
      const official = i % 4 === 0
      const author = official ? 'Decentraland' : 'Kimbo'
      return {
        id: `${id}-p${i}`,
        author,
        authorAddress: `0x${(0xd0 + (official ? 0 : 7)).toString(16).padStart(40, '0')}`,
        authorPicture: `https://i.pravatar.cc/80?u=${author}`,
        hasClaimedName: true,
        official,
        text: MOCK_POST_TEXTS[i % MOCK_POST_TEXTS.length],
        timestamp: Date.now() - (i * 3 + 1) * day,
        likes: 13 - i,
        likedByMe: i % 3 === 0
      }
    })
    mockPosts.set(id, posts)
  }
  return posts
}
const mockMemberChanges = new Map<string, Map<string, string | null>>()
const mockPerson = (n: number, name: string): CommunityRequestMember => ({ address: `0x${(0xa0 + n).toString(16).padStart(40, '0')}`, name, role: 'none', requestId: `rq-${n}` })
const mockSections: Record<CommunityMemberSection, Map<string, CommunityRequestMember[]>> = {
  requests: new Map([['c8', [mockPerson(1, 'Fenix#a1b2'), mockPerson(2, 'Moonwalker'), mockPerson(3, 'Gaia#77fe')]]]),
  invites: new Map([['c8', [mockPerson(4, 'Orbit'), mockPerson(5, 'Lumen#0c3d')]]]),
  banned: new Map([['c8', [{ ...mockPerson(6, 'Troll#dead'), requestId: '' }]]])
}
const mockSection = (section: CommunityMemberSection, id: string): CommunityRequestMember[] => mockSections[section].get(id) ?? []

const mockCommunities: Community[] = [
  { id: 'c1', name: 'Decentraland Foundation', description: 'The official Decentraland Foundation community. Stay up to date with events, releases and everything happening across the metaverse.', thumbnail: 'https://picsum.photos/seed/dcl/540/360', membersCount: 1242, role: 'member', ownerName: 'DCLOfficial', privacy: 'public' },
  { id: 'c2', name: 'Chiri Storytelling', description: "This space brings to life Chiri's adventures. Gathering cozy Social Gamers, Creators, Digi Fashion lovers, Virtual Citizens & more!", thumbnail: '', membersCount: 374, role: 'none', ownerName: 'Chiri', privacy: 'private' },
  { id: 'c3', name: 'VTATV', description: 'Virtual television and live shows broadcast from inside Decentraland.', thumbnail: '', membersCount: 186, role: 'none', ownerName: 'VTATV', pendingInviteId: 'inv-c3' },
  { id: 'c4', name: 'ABC Decentraland', description: 'Adventures and education for newcomers to the metaverse.', thumbnail: '', membersCount: 436, role: 'none', ownerName: 'BillyTeacoin' },
  { id: 'c5', name: 'Toxic Events', description: 'The wildest parties and events in DCL.', thumbnail: '', membersCount: 601, role: 'member', ownerName: 'ToxicWaifu' },
  { id: 'c6', name: 'Last Slice Creators', description: 'A community of pizza-loving 3D creators.', thumbnail: '', membersCount: 164, role: 'none', ownerName: 'Lastraum', privacy: 'private', pendingInviteId: 'inv-c6' },
  { id: 'c7', name: 'SheFi', description: 'Empowering women in web3 and DeFi.', thumbnail: '', membersCount: 310, role: 'none', ownerName: 'msjoedor' },
  { id: 'c8', name: 'Community Building DCL', description: 'Helping communities grow in Decentraland.', thumbnail: '', membersCount: 639, role: 'owner', ownerName: 'TheCryptKeeper', privacy: 'private' },
  ...Array.from({ length: 40 }, (_, i): Community => ({
    id: `b${i + 1}`,
    name: `${['Pixel', 'Neon', 'Genesis', 'Lunar', 'Voxel'][i % 5]} ${['Builders', 'Club', 'Guild', 'Collective', 'Lounge', 'Crew', 'Society', 'Hub'][i % 8]} ${i + 1}`,
    description: `Mock community ${i + 1}, here so the browse grid has pages to load.`,
    thumbnail: '',
    membersCount: 20 + ((i * 37) % 400),
    role: 'none',
    ownerName: `owner${i + 1}`,
    privacy: i % 3 === 2 ? 'private' : 'public'
  }))
]
const mockFriend = (n: number): { address: string; name: string; picture: string; hasClaimedName: boolean } => ({
  address: `0x${(n + 100).toString(16).padStart(40, '0')}`,
  name: ['Mojito', 'KazeNoKai', 'laurenmae', 'Kimbo'][n % 4],
  picture: `https://picsum.photos/seed/friend${n}/64/64`,
  hasClaimedName: n % 2 === 0
})
mockCommunities[0].friends = [mockFriend(0), mockFriend(1), mockFriend(2)]
mockCommunities[2].friends = [mockFriend(3)]
mockCommunities[9].friends = [mockFriend(1), mockFriend(2)]
const mockMine = (): Community[] => mockCommunities.filter((c) => c.role === 'owner' || c.role === 'moderator' || c.role === 'member')

mockCommunities[0].voiceChatStatus = { isActive: true, participantCount: 12, moderatorCount: 1 }
const MOCK_ACTIVE_CHATS: ActiveCommunityVoiceChat[] = [
  { communityId: 'c1', communityName: 'Decentraland Foundation', communityImage: 'https://picsum.photos/seed/dcl/540/360', isMember: true, positions: ['0,0', '0,1'], worlds: [], participantCount: 12, moderatorCount: 1 }
]

const MOCK_ME = '0x0000000000000000000000000000000000000001'
function mockParticipant(address: string, name: string, picture: string | undefined, role: VoiceChatRole, isSpeaker: boolean, extra: Partial<VoiceChatParticipant> = {}): VoiceChatParticipant {
  return { address, name, hasClaimedName: !/\d/.test(name), profilePictureUrl: picture ?? '', role, isSpeaker, isRequestingToSpeak: false, isMuted: false, isSpeaking: false, ...extra }
}
const idleVoice: VoiceChatState = { status: 'disconnected', kind: 'none', callId: null, communityId: null, peer: null, connection: 'none', participants: [], micEnabled: false, localSpeaker: false, localRole: 'none', localRequestingToSpeak: false, error: null, errorIsNotice: false, errorSeq: 0 }
let voice: VoiceChatState = { ...idleVoice }
let mockVoiceAction: ((action: VoiceChatActionWire) => void) | null = null
const voiceTimers: ReturnType<typeof setTimeout>[] = []
const clearVoiceTimers = (): void => {
  while (voiceTimers.length > 0) clearTimeout(voiceTimers.pop())
}

const RARITIES = ['base', 'common', 'uncommon', 'rare', 'epic', 'legendary', 'mythic', 'unique', 'exotic']
const thumb = (urn: string): string => `https://peer.decentraland.org/lambdas/collections/contents/${urn}/thumbnail`
const BASE: { name: string; category: string; label: string }[] = [
  { name: 'casual_hair_01', category: 'hair', label: 'Casual Hair' },
  { name: 'cornrows', category: 'hair', label: 'Cornrows' },
  { name: 'hair_anime_01', category: 'hair', label: 'Anime Hair' },
  { name: 'eyebrows_00', category: 'eyebrows', label: 'Eyebrows' },
  { name: 'mouth_00', category: 'mouth', label: 'Mouth' },
  { name: 'beard', category: 'facial_hair', label: 'Beard' },
  { name: 'granpa_beard', category: 'facial_hair', label: "Grandpa Beard" },
  { name: 'f_sweater', category: 'upper_body', label: 'Sweater' },
  { name: 'm_greenhoodie', category: 'upper_body', label: 'Green Hoodie' },
  { name: 'blue_tshirt', category: 'upper_body', label: 'Blue T-Shirt' },
  { name: 'sport_jacket', category: 'upper_body', label: 'Sport Jacket' },
  { name: 'f_jeans', category: 'lower_body', label: 'Jeans' },
  { name: 'f_brown_trousers', category: 'lower_body', label: 'Brown Trousers' },
  { name: 'basketball_shorts', category: 'lower_body', label: 'Basketball Shorts' },
  { name: 'sneakers', category: 'feet', label: 'Sneakers' },
  { name: 'bun_shoes', category: 'feet', label: 'Bun Shoes' },
  { name: 'm_greenflipflops', category: 'feet', label: 'Flip Flops' },
  { name: 'hat', category: 'hat', label: 'Hat' },
  { name: 'bandana', category: 'hat', label: 'Bandana' },
  { name: 'black_sun_glasses', category: 'eyewear', label: 'Sunglasses' },
  { name: 'piratepatch', category: 'eyewear', label: 'Pirate Patch' },
  { name: 'blue_bandana', category: 'mask', label: 'Blue Bandana' },
  { name: 'pink_gem_earring', category: 'earring', label: 'Pink Gem Earring' },
  { name: 'Thunder_earring', category: 'earring', label: 'Thunder Earring' }
]
const mockColors: { skin?: Color3; hair?: Color3; eyes?: Color3 } = {
  skin: { r: 221 / 255, g: 177 / 255, b: 143 / 255 },
  hair: { r: 91 / 255, g: 49 / 255, b: 15 / 255 },
  eyes: { r: 32 / 255, g: 179 / 255, b: 246 / 255 }
}

const mockWearables: Wearable[] = BASE.map((b, i) => {
  const urn = `urn:decentraland:off-chain:base-avatars:${b.name}`
  return {
    urn,
    name: b.label,
    description: i % 2 === 0 ? `A mock ${b.label.toLowerCase()} for trying the backpack without an engine.` : undefined,
    rarity: RARITIES[i % RARITIES.length],
    category: b.category,
    thumbnail: thumb(urn),
    bodyShapes: b.name.startsWith('f_') ? ['urn:decentraland:off-chain:base-avatars:BaseFemale'] : undefined,
    equipped: i % 6 === 0,
    isSmart: b.name === 'sport_jacket' || b.name === 'Thunder_earring' ? true : undefined,
    hides: b.name === 'bandana' ? ['hair'] : undefined
  }
})

const BASE_MALE = 'urn:decentraland:off-chain:base-avatars:BaseMale'
const mockOutfit = (urns: string[]): Outfit => ({
  bodyShape: BASE_MALE,
  eyes: { color: { r: 0.37, g: 0.22, b: 0.19, a: 1 } },
  hair: { color: { r: 0.6, g: 0.36, b: 0.2, a: 1 } },
  skin: { color: { r: 0.8, g: 0.6, b: 0.47, a: 1 } },
  wearables: urns,
  forceRender: []
})

const MOCK_OFF_CATALOG_EQUIPPED: Wearable[] = [
  { urn: 'urn:decentraland:off-chain:base-avatars:thug_life', name: 'Off-catalog Eyewear', rarity: 'epic', category: 'eyewear', thumbnail: thumb('urn:decentraland:off-chain:base-avatars:black_sun_glasses'), equipped: true }
]
const MOCK_COLLECTIBLE_EQUIPPED: Wearable[] = [
  { urn: 'urn:decentraland:matic:collections-v2:0xa42e166edac870aa5351b098ae6458d39ca0fca6:0', name: 'Neon Tiara', rarity: 'legendary', category: 'tiara', thumbnail: thumb('urn:decentraland:off-chain:base-avatars:hat'), equipped: true, shopUrl: 'https://decentraland.org/shop/item/0xa42e166edac870aa5351b098ae6458d39ca0fca6/0' },
  { urn: 'urn:decentraland:ethereum:collections-v1:mf_sammichgamer:mf_animehair', name: 'Anime warrior hair', rarity: 'legendary', category: 'hair', thumbnail: thumb('urn:decentraland:off-chain:base-avatars:hair_anime_01'), equipped: true, shopUrl: 'https://decentraland.org/shop/item/0x30d3387ff3de2a21bef7032f82d00ff7739e403c/3' }
]
let mockForceRender: string[] = []
const REFERENCE_FIRST_PAGE = ['black_sun_glasses', 'sport_jacket', 'beard', 'f_sweater', 'f_brown_trousers', 'basketball_shorts', 'bun_shoes', 'granpa_beard', 'blue_tshirt', 'piratepatch', 'sport_jacket', 'black_sun_glasses', 'f_jeans', 'pink_gem_earring', 'Thunder_earring', 'blue_tshirt']
const REFERENCE_LOOK = new Set(['casual_hair_01', 'eyebrows_00', 'mouth_00', 'blue_tshirt', 'basketball_shorts', 'sneakers'])
const REFERENCE_LOOK_NAMES: Record<string, string> = { casual_hair_01: 'Short Hair', eyebrows_00: 'EyeBrows_00', mouth_00: 'Mouth_00' }
const LOOK_ORDER = ['eyebrows', 'eyes', 'mouth', 'hair', 'upper_body', 'lower_body', 'feet', 'body_shape']
const referenceWardrobe: Wearable[] = [...REFERENCE_FIRST_PAGE, ...Array.from({ length: 56 }, (_, i) => BASE[i % BASE.length].name)].map((name, i) => {
  const base = BASE.find((b) => b.name === name) ?? BASE[0]
  const urn = `urn:decentraland:off-chain:base-avatars:${name}`
  const first = i >= REFERENCE_FIRST_PAGE.length && i < REFERENCE_FIRST_PAGE.length + BASE.length
  const worn = first && REFERENCE_LOOK.has(name)
  return { urn: first ? urn : `${urn}_${i}`, name: worn ? (REFERENCE_LOOK_NAMES[name] ?? base.label) : base.label, rarity: 'base', category: base.category, thumbnail: thumb(urn), equipped: worn }
})
const REFERENCE_BODY: Wearable[] = [
  { urn: 'urn:decentraland:off-chain:base-avatars:BaseMale', name: 'Man', rarity: 'base', category: 'body_shape', thumbnail: thumb('urn:decentraland:off-chain:base-avatars:BaseMale'), equipped: true },
  { urn: 'urn:decentraland:off-chain:base-avatars:eyes_00', name: 'Eyes_00', rarity: 'base', category: 'eyes', thumbnail: thumb('urn:decentraland:off-chain:base-avatars:eyes_00'), equipped: true }
]
const wardrobe = (): Wearable[] => (mockAccount() === 'empty' ? referenceWardrobe : mockWearables)
const equippedNow = (): Wearable[] =>
  mockAccount() === 'empty'
    ? [...REFERENCE_BODY.filter((w) => w.equipped), ...referenceWardrobe.filter((w) => w.equipped)].sort((a, b) => LOOK_ORDER.indexOf(a.category) - LOOK_ORDER.indexOf(b.category))
    : [...mockWearables.filter((w) => w.equipped), ...MOCK_OFF_CATALOG_EQUIPPED, ...MOCK_COLLECTIBLE_EQUIPPED]

const MOCK_EMOTE_NAMES = ['Hands Air', 'Wave', 'Fist Pump', 'Dance', 'Raise Hand', 'Clap', 'Money', 'Kiss', 'Head Explode', 'Shrug']
const REFERENCE_EMOTES: [string, string][] = [['clap', 'Clap'], ['cry', 'Cry'], ['dab', 'Dab'], ['dance', 'Dance'], ['disco', 'Disco'], ['dontsee', "Don't see"], ['fistpump', 'Fist pump'], ['hammer', 'Hammer'], ['handsair', 'Hands air'], ['wave', 'Wave'], ['raiseHand', 'Raise hand'], ['shrug', 'Shrug'], ['headexplode', 'Head explode'], ['kiss', 'Kiss'], ['money', 'Money'], ['robot', 'Robot'], ['tik', 'Tik'], ['tektonik', 'Tektonik'], ['snowfall', 'Snowfall'], ['hohoho', 'Hohoho']]
const mockEquippedEmotes = (): Emote[] =>
  mockAccount() === 'empty'
    ? REFERENCE_EMOTES.map(([id, name], i) => ({ ...(i < 10 ? { slot: i } : {}), urn: `urn:decentraland:off-chain:base-emotes:${id}`, name, rarity: 'base' }))
    :
      MOCK_EMOTE_NAMES.map((name, slot) => ({
        slot,
        urn: `urn:decentraland:off-chain:base-emotes:${name.toLowerCase().replace(/ /g, '')}`,
        name,
        rarity: 'base'
      }))

const v = (name: string): { name: string; description: string } => ({ name, description: '' })

const choice = (name: string, category: string, variants: string[], value: number): Setting => ({ name, category, description: '', minValue: 0, maxValue: variants.length - 1, namedVariants: variants.map(v), value, default: value, stepSize: 1, disabled: false })
const level = (name: string, category: string, value: number, max = 100, min = 0, stepSize = 1): Setting => ({ name, category, description: '', minValue: min, maxValue: max, namedVariants: [], value, default: value, stepSize, disabled: false })
const ON_OFF = ['Off', 'On']
// Stateful so the mock's controls actually move when changed (setSetting → re-emit). The rows, their
// names, order and values are the reference client's settings pages (Graphics, Sounds, Controls,
// Chat); the volumes keep the engine's names (`volume_settings.rs`), which the rail's Audio
// popover and the nearby-voice panel read.
const HEAR_NEARBY_VOICE_SETTING = 'Hear Nearby Voice'
const hearsNearbyVoice = (): boolean => mockSettings.find((s) => s.name === HEAR_NEARBY_VOICE_SETTING)?.value !== 0
const reactionsShown = (): boolean => (mockSettings.find((s) => s.name === CHAT_REACTIONS_SETTING)?.value ?? 0) >= 1
const mockSettings: Setting[] = [
  choice('Experimental Lobby (requires restart)', 'graphics', ON_OFF, 1),
  choice('Graphics Preset', 'graphics', ['Low', 'Medium', 'High', 'Custom'], 3),
  choice('Resolution', 'graphics', ['1280x720', '1440x900', '1920x1080'], 1),
  level('Resolution Scale', 'graphics', 100, 120, 50),
  choice('Fullscreen', 'graphics', ON_OFF, 0),
  choice('FPS Limit', 'graphics', ['30', '60', '120', 'Max'], 3),
  { ...choice('VSync', 'graphics', ON_OFF, 0), description: 'Sync frames to the monitor refresh.' },
  choice('MSAA', 'graphics', ['Off', 'X2', 'X4', 'X8'], 3),
  choice('HDR', 'graphics', ON_OFF, 1),
  choice('Bloom', 'graphics', ON_OFF, 1),
  choice('Avatar Outline', 'graphics', ON_OFF, 1),
  level('Landscape Distance', 'graphics', 7000, 7000, 1000, 0.5),
  choice('Sun Shadows', 'graphics', ON_OFF, 1),
  choice('Sun Lens Flare', 'graphics', ON_OFF, 1),
  choice('Enable Scene Lights', 'graphics', ON_OFF, 1),
  level('Max Lights in a Scene', 'graphics', 10, 10, 1),
  choice('Quality', 'graphics', ['Low', 'Medium', 'High'], 2),
  level('Shadows Distance', 'graphics', 100, 100, 10),
  choice('Play current scene streams only', 'graphics', ON_OFF, 0),
  choice('Jiggle Bones', 'graphics', ON_OFF, 1),
  level('Master Volume', 'audio', 100),
  { ...level('Scene Volume', 'audio', 100), description: 'The volume of music and sound effects played by scenes in the world.' },
  { ...level('System Volume', 'audio', 100), description: 'The volume of interface sounds: menu buttons, chat pings and call alerts.' },
  { ...level('Avatar Volume', 'audio', 100), description: 'The volume of avatar emotes and footsteps.' },
  { ...level('Streaming Volume', 'audio', 100), description: 'The volume of videos, audio streams and livestreams played by scenes in the world.' },
  choice(HEAR_NEARBY_VOICE_SETTING, 'audio', ON_OFF, 1),
  { ...level('Voice Volume', 'audio', 100), description: "The volume of nearby players' voices." },
  choice('Microphone', 'audio', ['System Default', 'Headset Microphone', 'Webcam Microphone'], 0),
  choice('Mute Mic in Background', 'audio', ON_OFF, 1),
  level('Vertical sensitivity', 'controls', 1, 2, 0.1, 0.01),
  level('Horizontal sensitivity', 'controls', 1, 2, 0.1, 0.01),
  choice('Head Sync', 'controls', ON_OFF, 1),
  choice('Marker Visibility', 'controls', ['Everyone', 'Friends Only', 'No One'], 1),
  choice('Exchange DMs & Calls with', 'chat', ['Everyone', 'Only Friends'], 0),
  choice('In-World Chat Bubbles & Reactions', 'chat', ['All Chats', 'Nearby Only', 'None'], 0),
  choice('Language', 'chat', ['English', 'Español', 'Français', 'Deutsch', 'Português', '中文', '日本語', '한국어'], 0),
  choice(CHAT_REACTIONS_SETTING, 'chat', ON_OFF, 0)
]

const ACTIVATION_KEYS = new Set(['Space', 'Enter', 'NumpadEnter'])
const CONTROLS = 'button, a[href], select, summary, [role="button"], input[type="checkbox"], input[type="radio"]'

const defaultBindings = (): BindingEntry[] => [
  [{ Scene: 'IaPointer' }, ['Mouse Left', 'Gamepad LeftTrigger2']],
  [{ Scene: 'IaPrimary' }, ['KeyE', 'Gamepad South']],
  [{ Scene: 'IaSecondary' }, ['KeyF', 'Gamepad East']],
  [{ Scene: 'IaForward' }, ['KeyW', 'GamepadLeft Up']],
  [{ Scene: 'IaBackward' }, ['KeyS', 'GamepadLeft Down']],
  [{ Scene: 'IaRight' }, ['KeyD', 'GamepadLeft Right']],
  [{ Scene: 'IaLeft' }, ['KeyA', 'GamepadLeft Left']],
  [{ Scene: 'IaJump' }, ['Space', 'Gamepad North']],
  [{ Scene: 'IaWalk' }, ['ControlLeft']],
  [{ Scene: 'IaModifier' }, ['ShiftLeft']],
  [{ Scene: 'IaAction3' }, ['Digit1', 'Gamepad DPadUp']],
  [{ Scene: 'IaAction4' }, ['Digit2', 'Gamepad DPadRight']],
  [{ Scene: 'IaAction5' }, ['Digit3', 'Gamepad DPadDown']],
  [{ Scene: 'IaAction6' }, ['Digit4', 'Gamepad DPadLeft']],
  [{ System: 'CameraLock' }, ['Mouse Right', 'Gamepad RightTrigger2']],
  [{ System: 'Emote' }, ['KeyB', 'Gamepad West']],
  [{ System: 'Cancel' }, ['Escape', 'Gamepad Select']],
  [{ System: 'HideUi' }, ['KeyU']],
  [{ System: 'ShowDebugUi' }, ['PageUp']],
  [{ System: 'HideNames' }, ['KeyN']],
  [{ System: 'RollLeft' }, []],
  [{ System: 'RollRight' }, []],
  [{ System: 'PhotoMode' }, ['KeyC']],
  [{ System: 'TakePhoto' }, ['Space', 'Gamepad South']],
  [{ System: 'PhotoCameraUp' }, ['KeyR', 'Gamepad DPadUp']],
  [{ System: 'PhotoCameraDown' }, ['KeyF', 'Gamepad DPadDown']],
  [{ System: 'PhotoTiltLeft' }, ['KeyQ', 'Gamepad DPadLeft']],
  [{ System: 'PhotoTiltRight' }, ['KeyE', 'Gamepad DPadRight']],
  [{ System: 'PointAt' }, ['Mouse Middle', 'KeyQ']],
  [{ System: 'Microphone' }, ['KeyT']],
  [{ System: 'Map' }, ['KeyM', 'Tab']],
  [{ System: 'Chat' }, ['Enter', 'NumpadEnter']],
  [{ System: 'CameraUp' }, ['ArrowUp']],
  [{ System: 'CameraDown' }, ['ArrowDown']],
  [{ System: 'CameraLeft' }, ['ArrowLeft']],
  [{ System: 'CameraRight' }, ['ArrowRight']],
  [{ System: 'CameraZoomIn' }, ['MouseWheel Up', 'Gamepad LeftTrigger']],
  [{ System: 'CameraZoomOut' }, ['MouseWheel Down', 'Gamepad RightTrigger']],
  [{ System: 'CameraSwitchLevel' }, ['KeyV']],
  [{ System: 'CameraSwapShoulder' }, ['Period']],
  [{ System: 'ScrollUp' }, ['MouseWheel Up', 'GamepadLeft Up']],
  [{ System: 'ScrollDown' }, ['MouseWheel Down', 'GamepadLeft Down']],
  [{ System: 'ScrollLeft' }, ['MouseWheel Left', 'GamepadLeft Left']],
  [{ System: 'ScrollRight' }, ['MouseWheel Right', 'GamepadLeft Right']],
  [{ System: 'PointerUp' }, ['GamepadRight Up']],
  [{ System: 'PointerDown' }, ['GamepadRight Down']],
  [{ System: 'PointerLeft' }, ['GamepadRight Left']],
  [{ System: 'PointerRight' }, ['GamepadRight Right']],
  ...Array.from({ length: 10 }, (_, slot): BindingEntry => [{ System: `QuickEmote${slot}` }, [`Numpad${slot}`]]),
  [{ System: 'Places' }, ['KeyZ']],
  [{ System: 'Events' }, ['KeyX']],
  [{ System: 'Communities' }, ['KeyO']],
  [{ System: 'Backpack' }, ['KeyI']],
  [{ System: 'Gallery' }, ['KeyK']],
  [{ System: 'Settings' }, ['KeyP']],
  [{ System: 'Friends' }, ['KeyL']],
  [{ System: 'ChatPanel' }, []]
]

const ownEdits: SaveProfileRequest[] = []
const ownedNamesOf = (o: MockOptions): string[] => (o.hasPreviousLogin ? ['Mojito', 'MojitoDCL'] : [])
const ownProfile = (o: MockOptions): Profile =>
  ownEdits.reduce<Profile>(
    (p, edit) => applyProfileEdit(p, edit, ownedNamesOf(o)),
    richProfile(o.userId, o.hasPreviousLogin ? 'Mojito' : 'Guest#beef', !o.hasPreviousLogin)
  )

interface MockOptions {
  hasPreviousLogin: boolean
  userId: string
  latency: number
  welcome: boolean
}

const DEFAULTS: MockOptions = {
  hasPreviousLogin:
    new URLSearchParams(location.search).get('previousLogin') === '1',
  userId: '0xmock00000000000000000000000000000000beef',
  latency: 600,
  welcome: new URLSearchParams(location.search).get('welcome') === '1'
}

export { MOCK_SWITCHES } from './mockSwitches'

export type MockHold = 'returning' | 'loading' | 'welcome' | 'verifying'
export function mockHold(): MockHold | null {
  const q = new URLSearchParams(location.search)
  const hold = q.get('mockhold')
  return q.get('mock') === '1' && (hold === 'returning' || hold === 'loading' || hold === 'welcome' || hold === 'verifying') ? hold : null
}
export type MockWorld = 'black' | 'white'
export function mockWorld(): MockWorld | null {
  const q = new URLSearchParams(location.search)
  const world = q.get('mockworld')
  return q.get('mock') === '1' && (world === 'black' || world === 'white') ? world : null
}
function paintMockWorld(world: MockWorld): void {
  const id = 'mock-world'
  if (document.getElementById(id) != null) return
  const style = document.createElement('style')
  style.id = id
  style.textContent = `html, body { background: ${world === 'black' ? '#000' : '#fff'} !important; }`
  document.head.append(style)
}
export function mockAccount(): 'empty' | null {
  const q = new URLSearchParams(location.search)
  return q.get('mock') === '1' && q.get('mockaccount') === 'empty' ? 'empty' : null
}
export function mockAlone(): boolean {
  const q = new URLSearchParams(location.search)
  return q.get('mock') === '1' && q.get('mockplayers') === 'none'
}
/** `?mock=1&mockreel=flaky`: the service refuses to delete every fifth photo (`g0`, `g5`, ...), to
 *  see a batch delete that partly fails. */
export function mockReelFlaky(): boolean {
  const q = new URLSearchParams(location.search)
  return q.get('mock') === '1' && q.get('mockreel') === 'flaky'
}
/** `?mock=1&mockphotos=<n>`: how many photos the camera reel holds (230 by default, at most 1000). */
export function mockPhotoCount(): number {
  const q = new URLSearchParams(location.search)
  const n = Math.floor(Number(q.get('mockphotos')))
  return q.get('mock') === '1' && n > 0 ? Math.min(n, 1000) : 230
}
/** The share the held loading screen shows. */
export const MOCK_HOLD_LOADING_PROGRESS = 62

let running: (() => void) | null = null

let mockPublicReels: ((address: string) => GalleryPhoto[]) | null = null

export async function mockPublicReelPage(
  address: string,
  offset: number,
  limit: number
): Promise<{ ok: boolean; photos: GalleryPhoto[]; total: number; max: number }> {
  const all = mockPublicReels?.(address) ?? []
  await new Promise((resolve) => setTimeout(resolve, 150))
  return { ok: true, photos: all.slice(offset, offset + limit), total: all.length, max: 500 }
}

export function startMockBridge(opts: Partial<MockOptions> = {}): () => void {
  if (running) return running
  const o = { ...DEFAULTS, ...opts }
  const world = mockWorld()
  if (world != null) paintMockWorld(world)
  const emptyAccount = mockAccount() === 'empty'
  const alone = mockAlone()
  fixMapPublicReads({ pois: MOCK_POIS, peers: MOCK_PEERS })
  const NO_MOCK_HOME = { realm: DEFAULT_REALM, parcel: { x: 0, y: 0 }, pinned: false, pinnable: true }
  let mockHome = NO_MOCK_HOME
  let mockWearablesFailedOnce = false
  const mockNearbyMuted = new Set<string>([MOCK_NEARBY[1].address.toLowerCase()])
  const mockNow = 1_700_000_000_000
  let mockPolled = false
  const badgeNote = (id: string, badge: string, seed: string): AppNotification => ({ id, type: 'badge_granted', read: true, timestamp: new Date(Date.now() - 40 * 86_400_000).toISOString(), metadata: { title: 'New Badge Unlocked!', description: badge, image: badgeImg(seed) } })
  const mockNotifications: AppNotification[] = emptyAccount ? [badgeNote('nb1', 'Decentraland Citizen', 'citizen'), badgeNote('nb2', 'Profile Pro', 'profile_pro')] : [
    { id: 'n1', type: 'social_service_friendship_accepted', read: false, timestamp: new Date(mockNow).toISOString(), metadata: { sender: { address: '0x5854cce95d5e25817b41f4c41f06b695a83bc495', name: 'Mojito', profileImageUrl: 'https://profile-images.decentraland.org/entities/bafkreid5btlh76opew65hxu6dtkdo6ybqhymdof6vrrmjy2p5a74oy4huq/face.png' } } },
    { id: 'n2', type: 'social_service_friendship_request', read: false, timestamp: new Date(mockNow - 1800_000).toISOString(), metadata: { sender: { address: '0x6723dcb07f3ca735223cd1c0acfa62dd994a1bb4', name: 'Sharknado', profileImageUrl: 'https://profile-images.decentraland.org/entities/bafkreie5bpho47gnh3jrfxoezwc4pxffup4cmmhmdxsmpf3oslopxb4enm/face.png' } } },
    { id: 'n3', type: 'item_sold', read: false, timestamp: new Date(mockNow - 3600_000).toISOString(), metadata: { title: 'Item sold', description: 'Your “Sunset Hoodie” sold for 120 MANA.', image: 'https://profile-images.decentraland.org/entities/bafkreie5bpho47gnh3jrfxoezwc4pxffup4cmmhmdxsmpf3oslopxb4enm/face.png' } },
    { id: 'n4', type: 'event_started', read: true, timestamp: new Date(mockNow - 86_400_000).toISOString(), metadata: { title: 'Event live', description: 'Music Festival is happening now in Genesis Plaza.' } },
    { id: 'n5', type: 'community_post_added', read: false, timestamp: new Date(mockNow - 2400_000).toISOString(), metadata: { communityName: 'Toxic Events', communityId: 'c5', thumbnailUrl: 'https://picsum.photos/seed/dcl/80/80' } },
    { id: 'n10', type: 'community_voice_chat_started', read: false, timestamp: new Date(mockNow - 600_000).toISOString(), metadata: { communityId: 'c1', communityName: 'Decentraland Foundation', thumbnailUrl: 'https://picsum.photos/seed/dcl/80/80' } },
    { id: 'n6', type: 'credits_reminder_claim_credits', read: false, timestamp: new Date(mockNow - 5400_000).toISOString(), metadata: {} }
  ]
  const DAY = 86_400_000
  // The reel's limit the service reports: 500, or 1000 for a reel too big for that.
  const mockReelMax = mockPhotoCount() > 500 ? 1000 : 500
  const mockGallery = Array.from({ length: emptyAccount ? 0 : mockPhotoCount() }, (_, i) => ({
    id: `g${i}`,
    url: `https://picsum.photos/seed/reel${i}/1200/800`,
    thumbnailUrl: `https://picsum.photos/seed/reel${i}/400/300`,
    isPublic: i % 3 !== 0,
    dateTime: String(Math.floor((mockNow - i * DAY) / 1000))
  }))
  mockPublicReels = (address) =>
    address.toLowerCase() === o.userId.toLowerCase()
      ? mockGallery.filter((p) => p.isPublic)
      : Array.from({ length: 40 }, (_, i) => ({
          id: `${address.slice(2, 8)}-${i}`,
          url: `https://picsum.photos/seed/${address}${i}/1200/800`,
          thumbnailUrl: `https://picsum.photos/seed/${address}${i}/400/300`,
          isPublic: true,
          dateTime: String(Math.floor((mockNow - i * 2 * DAY) / 1000))
        }))
  let mockPhotoMode: PhotoModeSnapshot = {
    active: false,
    hudHidden: false,
    cursorLocked: true,
    phase: 'idle',
    storageCurrent: 0,
    storageMax: 500,
    storageLoaded: true,
    event: 'none',
    eventSeq: 0,
    previewJpegBase64: '',
    message: ''
  }
  const mockOutfits: OutfitsMetadata = {
    outfits: emptyAccount ? [] : [
      { slot: 0, outfit: mockOutfit(wardrobe().slice(0, 5).map((w) => w.urn)) },
      { slot: 2, outfit: mockOutfit(wardrobe().slice(5, 10).map((w) => w.urn)) }
    ],
    namesForExtraSlots: []
  }
  const mockUndo: string[][] = []
  const mockRedo: string[][] = []
  const mockLook = (): string[] => wardrobe().filter((w) => w.equipped).map((w) => w.urn)
  const wearMock = (urns: string[]): void => {
    const set = new Set(urns)
    for (const w of wardrobe()) w.equipped = set.has(w.urn)
  }
  let mockClock = 46000
  const messageId = (sender: string): string => `${sender.toLowerCase()}:${(mockClock += 0.001).toFixed(3)}`
  const mojito = '0x5854cce95d5e25817b41f4c41f06b695a83bc495'
  const dmStores = new Map<string, DmHistoryEntry[]>([
    [
      mojito,
      [
        { from: mojito, message: 'you around later?', receivedAt: Date.now() - 86_400_000, messageId: messageId(mojito), reactions: [] },
        {
          from: o.userId,
          message: 'yeah, after 8',
          receivedAt: Date.now() - 86_000_000,
          messageId: messageId(o.userId),
          reactions: [{ emoji: '\u{1f44d}', from: [mojito] }]
        }
      ]
    ],
    [
      'community:c1',
      [
        { from: mojito, message: 'welcome everyone to the Foundation chat', receivedAt: Date.now() - 3_600_000, messageId: messageId(mojito), reactions: [{ emoji: '\u{1f44b}', from: [o.userId] }] },
        { from: o.userId, message: 'hi all!', receivedAt: Date.now() - 3_500_000, messageId: messageId(o.userId), reactions: [] }
      ]
    ]
  ])
  if (emptyAccount) dmStores.clear()
  const memberNames = ['DCLOfficial', 'KazeNoKai', 'METAWOLF', 'laurenmae', 'Eax', 'Thund', 'aixa', 'Kimbo', 'BayBackner', 'Rochyou', 'Soultasium', 'franfranfran', 'olavra', 'Meshroom']
  const memberAddr = (i: number): string => `0x${(i + 1).toString(16).padStart(40, '0')}`
  const communityChannels = (): CommunityChannel[] =>
    emptyAccount ? [] :
    mockCommunities.filter((c) => c.role === 'owner' || c.role === 'moderator' || c.role === 'member').map((c) => ({ id: c.id, name: c.name, thumbnail: c.thumbnail ?? '', role: c.role }))
  const onlineMembers = (): CommunityMember[] => [
    { address: o.userId, name: 'You', role: 'member' },
    { address: mojito, name: 'Mojito', role: 'moderator', picture: 'https://picsum.photos/seed/mojito/64/64' },
    ...memberNames.slice(0, 5).map((name, i) => ({ address: memberAddr(i), name, role: i === 0 ? 'owner' : 'member', picture: `https://picsum.photos/seed/${name}/64/64` }))
  ]
  const dmStore = (address: string): DmHistoryEntry[] => {
    const key = address.toLowerCase()
    let store = dmStores.get(key)
    if (store == null) {
      store = []
      dmStores.set(key, store)
    }
    return store
  }
  const ch = new BroadcastChannel(bridgeChannelName())
  const wait = (ms: number): Promise<void> =>
    new Promise((r) => setTimeout(r, ms))

  const reply = (msg: SceneToPage): void => {
    ch.postMessage({ to: 'page', msg } satisfies Envelope)
  }
  // No feature flags in mock mode: every look is on offer.
  const tellLobbyStagePresets = (): void => reply({ kind: 'lobbyStagePresets', ids: LOBBY_STAGE_PRESETS.map((p) => p.id) })

  let mockBeforePreview: Set<string> | null = null
  const outfitWork = (slot: number, action: 'save' | 'delete' | 'preview' | 'equip', work: () => void): void => {
    reply({ kind: 'outfitBusy', slot, action, busy: true })
    setTimeout(() => {
      work()
      reply({ kind: 'outfitBusy', slot, action, busy: false })
    }, 800)
  }

  const portables: PortableInfo[] = [
    { hash: 'bafkmockjetpack-sw-male', pid: 'urn:decentraland:matic:collections-v2:0xmock:0', name: 'Jetpack', kind: 'smartWearable', state: 'running', reason: null, source: 'equipped' },
    { hash: 'bafkmockpet-sw-male', pid: 'urn:decentraland:matic:collections-v2:0xmock:1', name: 'Pocket Pet', kind: 'smartWearable', state: 'blocked', reason: null, source: 'equipped' },
    { hash: 'bafkmockminigame', pid: 'minigame.dcl.eth', name: 'Minigame', kind: 'scene', state: 'failed', reason: 'scene.json could not be loaded', source: null }
  ]
  const sendPortables = (): void => reply({ kind: 'portables', portables: portables.map((p) => ({ ...p })) })
  const loadedHash = new Map(portables.map((p) => [p.pid, p.hash]))
  const setPortableState = (find: (p: PortableInfo) => boolean, state: PortableState): boolean => {
    const p = portables.find(find)
    if (p == null) return false
    p.state = state
    p.hash = state === 'stopped' ? null : (loadedHash.get(p.pid) ?? null)
    sendPortables()
    return true
  }

  let pendingAuth: { id: string; timer: ReturnType<typeof setTimeout> } | null = null
  let poseTimer: ReturnType<typeof setInterval> | null = null
  let reactionTimer: ReturnType<typeof setInterval> | null = null

  let mockBindings = defaultBindings()
  let captureId: string | null = null
  let textFocus = false
  const systemActionFor = (code: string): string | null => {
    const hit = mockBindings.find(([action, inputs]) => 'System' in action && inputs.includes(code))
    return hit != null && 'System' in hit[0] ? hit[0].System : null
  }
  const pressedControl = new Set<string>()
  const onKeyEdge = (e: KeyboardEvent, pressed: boolean): void => {
    if (e.repeat) return
    if (captureId != null) {
      if (!pressed) return
      reply({ kind: 'inputCaptured', id: captureId, input: e.code })
      captureId = null
      return
    }
    if (!pressed && pressedControl.delete(e.code)) return
    if (textFocus) return
    if (e.code === 'Tab') return
    if (pressed && ACTIVATION_KEYS.has(e.code) && e.target instanceof Element && e.target.closest(CONTROLS) != null) {
      pressedControl.add(e.code)
      return
    }
    const action = systemActionFor(e.code)
    if (action == null) return
    reply({ kind: 'systemAction', action, pressed })
    if (action === 'Chat' && pressed) reply({ kind: 'focusChat' })
  }
  const onKeyDown = (e: KeyboardEvent): void => onKeyEdge(e, true)
  const onKeyUp = (e: KeyboardEvent): void => onKeyEdge(e, false)
  const MOUSE_WIRE = ['Mouse Left', 'Mouse Middle', 'Mouse Right', 'Mouse Back', 'Mouse Forward']
  const onPointerDown = (e: PointerEvent): void => {
    if (captureId == null) return
    reply({ kind: 'inputCaptured', id: captureId, input: MOUSE_WIRE[e.button] ?? 'Mouse Left' })
    captureId = null
  }
  window.addEventListener('keydown', onKeyDown)
  window.addEventListener('keyup', onKeyUp)
  window.addEventListener('pointerdown', onPointerDown, true)

  let playerSpawned = false
  const spawnPlayer = (): void => {
    setTimeout(() => {
      playerSpawned = true
      reply({ kind: 'event', name: 'playerReady' })
      reply({ kind: 'chatVisibility', open: true })
      const steps = [564, 60, 0]
      const tick = (i: number): void => {
        const pending = steps[i]
        reply({
          kind: 'sceneLoading',
          state: {
            visible: pending > 0,
            realmConnected: true,
            title: 'Genesis Plaza',
            pendingAssets: pending > 0 ? pending : null
          }
        })
        if (pending > 0 && mockHold() !== 'loading') setTimeout(() => tick(i + 1), 250)
      }
      tick(0)
    }, 500)

    reply({ kind: 'realmInfo', realm: 'https://realm-provider.decentraland.org/main', satelliteView: GENESIS_SATELLITE_VIEW })
    reply({ kind: 'sceneInfo', title: 'Genesis Plaza', scene: 'bafkreigenesisplazahash', parcel: { x: 0, y: 0 }, realm: 'main' })
    let t = 0
    poseTimer = setInterval(() => {
      t += 0.05
      const a = t * 0.08
      const x = Math.cos(a) * 40
      const z = Math.sin(a) * 40
      const yaw = (Math.atan2(-Math.sin(a), Math.cos(a)) * 180) / Math.PI
      reply({ kind: 'playerPose', x, z, yaw, camYaw: yaw })
    }, 50)

    setTimeout(
      () =>
        reply({
          kind: 'members',
          members: alone ? [] : MOCK_NEARBY
        }),
      1400
    )
    if (!alone) setTimeout(() => reply({ kind: 'voiceActivity', address: MOCK_NEARBY[0].address, active: true }), 1500)
    setTimeout(() => reply({ kind: 'nearbyMutes', addresses: alone ? [] : [...mockNearbyMuted] }), 1500)

    const pushVoice = (next: Partial<VoiceChatState>): void => {
      voice = { ...voice, ...next }
      reply({ kind: 'voiceChatState', state: voice })
    }
    const voiceLater = (ms: number, next: () => void): void => {
      voiceTimers.push(setTimeout(next, ms))
    }
    setTimeout(() => {
      pushVoice({})
      reply({ kind: 'activeCommunityVoiceChats', chats: [...MOCK_ACTIVE_CHATS] })
    }, 1600)
    const setLive = (id: string, live: boolean): void => {
      const c = mockCommunities.find((m) => m.id === id)
      if (c == null) return
      const at = MOCK_ACTIVE_CHATS.findIndex((a) => a.communityId === id)
      if (live && at < 0) MOCK_ACTIVE_CHATS.push({ communityId: id, communityName: c.name, isMember: c.role !== 'none', positions: [], worlds: [], participantCount: 1, moderatorCount: 1 })
      if (!live && at >= 0) MOCK_ACTIVE_CHATS.splice(at, 1)
      reply({ kind: 'activeCommunityVoiceChats', chats: [...MOCK_ACTIVE_CHATS] })
    }
    if (new URLSearchParams(location.search).get('mockstream') === 'start') {
      setTimeout(() => {
        reply({ kind: 'communityVoiceUpdate', communityId: 'c5', status: 'started', createdAt: Date.now(), endedAt: null, positions: [], worlds: [], isMember: true, communityName: 'Toxic Events', communityImage: null })
        setLive('c5', true)
        const started: AppNotification = { id: 'n-stream-c5', type: 'community_voice_chat_started', read: false, timestamp: new Date().toISOString(), metadata: { communityId: 'c5', communityName: 'Toxic Events', thumbnailUrl: 'https://picsum.photos/seed/dcl/80/80' } }
        mockNotifications.unshift(started)
        reply({ kind: 'notificationsNew', notifications: [started] })
      }, 5000)
    }
    const mockCall = new URLSearchParams(location.search).get('mockcall')
    if (mockCall === 'incoming') {
      setTimeout(() => pushVoice({ status: 'receivedCall', kind: 'private', callId: 'mock-call', peer: MOCK_NEARBY[0].address }), 2000)
    }
    mockVoiceAction = (action) => {
      const community = (id: string): VoiceChatParticipant[] => [
        mockParticipant(MOCK_ME, 'You', undefined, id === 'c8' ? 'owner' : 'user', id === 'c8'),
        mockParticipant(MOCK_NEARBY[0].address, MOCK_NEARBY[0].name, MOCK_NEARBY[0].picture, 'moderator', true, { isSpeaking: true }),
        mockParticipant(MOCK_NEARBY[1].address, MOCK_NEARBY[1].name, MOCK_NEARBY[1].picture, 'user', true, { isMuted: true }),
        mockParticipant(MOCK_NEARBY[2].address, MOCK_NEARBY[2].name, MOCK_NEARBY[2].picture, 'user', false, { isRequestingToSpeak: true }),
        mockParticipant(MOCK_NEARBY[3].address, MOCK_NEARBY[3].name, undefined, 'user', false),
        mockParticipant(MOCK_NEARBY[4].address, MOCK_NEARBY[4].name, undefined, 'user', false),
        mockParticipant(MOCK_NEARBY[5].address, MOCK_NEARBY[5].name, undefined, 'user', false)
      ]
      const peerOf = (address: string): VoiceChatParticipant => {
        const known = MOCK_NEARBY.find((p) => p.address.toLowerCase() === address.toLowerCase())
        return mockParticipant(address, known?.name ?? 'Caller', known?.picture, 'none', true)
      }
      switch (action.op) {
        case 'startPrivateCall': {
          clearVoiceTimers()
          const busy = MOCK_NEARBY[2].address.toLowerCase() === action.address.toLowerCase()
          pushVoice({ ...idleVoice, status: 'startingCall', kind: 'private', peer: action.address })
          voiceLater(600, () => {
            if (busy) pushVoice({ ...idleVoice, status: 'busy', error: 'One of the users is busy calling someone else', errorSeq: voice.errorSeq + 1 })
            else pushVoice({ status: 'startedCall', callId: 'mock-call' })
          })
          if (!busy) {
            voiceLater(4000, () => pushVoice({ status: 'inCall', connection: 'connecting' }))
            voiceLater(5000, () => pushVoice({ connection: 'connected', micEnabled: true, localSpeaker: true, participants: [peerOf(action.address)] }))
          }
          break
        }
        case 'acceptCall':
          clearVoiceTimers()
          pushVoice({ status: 'startingCall' })
          voiceLater(500, () => pushVoice({ status: 'inCall', connection: 'connecting' }))
          voiceLater(1200, () => pushVoice({ connection: 'connected', micEnabled: true, localSpeaker: true, participants: [peerOf(voice.peer ?? MOCK_NEARBY[0].address)] }))
          break
        case 'rejectCall':
          clearVoiceTimers()
          pushVoice({ status: 'rejectingCall' })
          voiceLater(300, () => pushVoice({ ...idleVoice }))
          break
        case 'endCall':
        case 'leaveCall':
          clearVoiceTimers()
          pushVoice({ ...idleVoice, status: voice.kind === 'private' ? 'endingCall' : 'disconnected' })
          voiceLater(300, () => pushVoice({ ...idleVoice }))
          break
        case 'startCommunityCall':
        case 'joinCommunityCall': {
          clearVoiceTimers()
          const id = action.communityId
          const owner = id === 'c8'
          pushVoice({ ...idleVoice, status: 'startingCall', kind: 'community', communityId: id })
          voiceLater(600, () => {
            pushVoice({ status: 'inCall', connection: 'connecting', localSpeaker: owner, localRole: owner ? 'owner' : 'user' })
            if (action.op === 'startCommunityCall') setLive(id, true)
          })
          voiceLater(1400, () => pushVoice({ connection: 'connected', micEnabled: owner, participants: community(id) }))
          break
        }
        case 'endCommunityCall': {
          clearVoiceTimers()
          const id = voice.communityId
          pushVoice({ ...idleVoice })
          if (id != null) setLive(id, false)
          break
        }
        case 'requestToSpeak':
          pushVoice({ localRequestingToSpeak: action.raise })
          break
        case 'promoteSpeaker':
          pushVoice({ participants: voice.participants.map((p) => (p.address === action.address ? { ...p, isSpeaker: true, isRequestingToSpeak: false } : p)) })
          break
        case 'demoteSpeaker':
          if (action.address.toLowerCase() === MOCK_ME) pushVoice({ localSpeaker: false, micEnabled: false })
          pushVoice({ participants: voice.participants.map((p) => (p.address === action.address ? { ...p, isSpeaker: false } : p)) })
          break
        case 'rejectSpeakRequest':
          pushVoice({ participants: voice.participants.map((p) => (p.address === action.address ? { ...p, isRequestingToSpeak: false } : p)) })
          break
        case 'kickPlayer':
          pushVoice({ participants: voice.participants.filter((p) => p.address !== action.address) })
          break
        case 'muteSpeaker':
          pushVoice({ participants: voice.participants.map((p) => (p.address === action.address ? { ...p, isMuted: action.muted } : p)) })
          break
        case 'setMic':
          pushVoice({ micEnabled: action.enabled && voice.localSpeaker })
          break
        case 'dismissError':
          pushVoice({ ...idleVoice })
          break
      }
    }

    const simHover = Number(new URLSearchParams(location.search).get('simhover') ?? 0)
    if (simHover > 0) {
      const sample = [
        { button: 0, text: 'Show Profile', enabled: true },
        { button: 1, text: 'Open', enabled: true },
        { button: 2, text: 'Inspect', enabled: true },
        { button: 8, text: 'Jump', enabled: true },
        { button: 4, text: 'Grab', enabled: false, tooFarReason: 'camera' as const },
        { button: 10, text: 'Use', enabled: true },
        { button: 11, text: 'Activate', enabled: true }
      ].slice(0, Math.min(simHover, 7))
      setTimeout(() => reply({ kind: 'hover', actions: sample }), 1500)
    }

    setTimeout(
      () =>
        reply({
          kind: 'friends',
          available: true,
          friends: emptyAccount ? [] : [
            { address: '0x5854cce95d5e25817b41f4c41f06b695a83bc495', name: 'Mojito', status: 'online', picture: 'https://profile-images.decentraland.org/entities/bafkreid5btlh76opew65hxu6dtkdo6ybqhymdof6vrrmjy2p5a74oy4huq/face.png' },
            { address: '0x6723dcb07f3ca735223cd1c0acfa62dd994a1bb4', name: 'Sharknado', status: 'online' },
            { address: '0x1e105bb213754519903788022b962fe2b9c4b263', name: 'Pravus', status: 'away' },
            { address: '0x3a1b2c4d5e6f7081920a3b4c5d6e7f8091a2b3c4', name: 'Clara#1l0u', status: 'offline' }
          ],
          received: emptyAccount ? [] : [
            { id: 'r1', address: '0x77a0b1c2d3e4f5061728394a5b6c7d8e9f001122', name: 'SpottyGoat', message: 'Met you at the plaza!' }
          ],
          sent: emptyAccount ? [] : [{ id: 's1', address: '0x9f8c2a1b4d6e7f0a3b5c8d9e1f2a4b6c8d0e1f23', name: 'Johnny' }],
          blocked: [],
          blockedBy: ['0xc0ffee254729296a45a3885639ac7e10f9d54979']
        }),
      1600
    )

    setTimeout(() => reply({ kind: 'settings', settings: mockSettings }), 1700)

    const samples = [
      ['0x5854cce95d5e25817b41f4c41f06b695a83bc495', 'gm everyone 👋'],
      ['0x6723dcb07f3ca735223cd1c0acfa62dd994a1bb4', 'anyone going to the event?'],
      ['0x1e105bb213754519903788022b962fe2b9c4b263', 'this plaza looks great'],
      ['0x6723dcb07f3ca735223cd1c0acfa62dd994a1bb4', '@Mojito meet me at 10,10']
    ]
    if (!alone) samples.forEach(([sender, message], i) => {
      const id = messageId(sender)
      setTimeout(() => reply({ kind: 'chat', chat: { sender, message, channel: 'Nearby', messageId: id } }), 2500 + i * 2200)
      if (i === 0) {
        const reaction = { channel: 'Nearby', messageId: id, emoji: '\u{1f44b}', from: samples[1][0], remove: false }
        setTimeout(() => reply({ kind: 'chatReaction', reaction }), 3500)
      }
    })

    if (new URLSearchParams(location.search).get('mockreactions') === '1') {
      const setting = mockSettings.find((s) => s.name === CHAT_REACTIONS_SETTING)
      if (setting != null) setting.value = 1
      const emoji = ['\u{2665}\u{fe0f}', '\u{1f44f}', '\u{1f525}', '\u{1f923}']
      let played = 0
      if (reactionTimer != null) clearInterval(reactionTimer)
      reactionTimer = alone ? null : setInterval(() => {
        if (!reactionsShown()) return
        reply({ kind: 'reaction', reaction: { from: samples[played % samples.length][0], emoji: emoji[played % emoji.length] } })
        played++
      }, 700)
    }

    if (new URLSearchParams(location.search).get('worldpw') === '1') {
      setTimeout(() => reply({ kind: 'worldPasswordRequest', world: 'secret-garden.dcl.eth' }), 3000)
    }
    const shopAsk = new URLSearchParams(location.search).get('mockshop')
    if (shopAsk === 'names' || shopAsk === 'overview') {
      setTimeout(() => reply({ kind: 'shopRequest', id: 1, section: shopAsk }), 3000)
    }
    if (new URLSearchParams(location.search).get('textures') === '1') {
      const total = 6
      const at = (done: number, state: 'running' | 'ready'): TextureOptimizationMessage => ({
        kind: 'textureOptimization',
        sceneId: 'bafkreigenesisplazahash',
        state,
        done,
        total,
        failed: 0,
        bytesBefore: 9_437_184,
        bytesAfter: 2_202_009,
        enabled: true,
        replay: false
      })
      for (let done = 0; done <= total; done++) setTimeout(() => reply(at(done, 'running')), 3000 + done * 500)
      setTimeout(() => reply(at(total, 'ready')), 3000 + (total + 1) * 500)
    }
    if (new URLSearchParams(location.search).get('mockpins') === '1') reply({ kind: 'mapPins', pins: MOCK_MAP_PINS })
    if (new URLSearchParams(location.search).get('mockportables') === '1') sendPortables()
    if (new URLSearchParams(location.search).get('perm') === '1') {
      const scene = 'bafkreigenesisplazahash'
      const realm = 'https://realm-provider.decentraland.org/main'
      for (const [ty, allowed] of [['Fetch', true], ['OpenUrl', false], ['MovePlayer', true]] as const) {
        reply({ kind: 'permissionUsed', ty, sceneName: 'Genesis Plaza', scene, realm, allowed })
      }
      reply({ kind: 'permissionUsed', ty: 'ForceCamera', sceneName: 'Genesis Plaza', scene, realm, allowed: true, inForce: true })
      setTimeout(
        () =>
          reply({
            kind: 'permissionRequest',
            id: 1,
            ty: 'ChangeRealm',
            sceneName: 'Genesis Plaza',
            scene: 'bafkreigenesisplazahash',
            realm: 'https://realm-provider.decentraland.org/main',
            additional: 'Jump to DCL Kickoff Challenge?'
          }),
        3000
      )
    }
  }

  ch.onmessage = async (e: MessageEvent<Envelope>) => {
    const env = e.data
    if (env?.to !== 'scene') return
    const msg: PageToScene = env.msg

    if (msg.kind === 'hello') {
      reply({ kind: 'bridgeReady' })
      if (playerSpawned) reply({ kind: 'event', name: 'playerReady' })
      // here too: a session that opens on a destination never reports the lobby's region
      tellLobbyStagePresets()
      return
    }

    await wait(o.latency)

    if (msg.kind === 'getConnectivity' || msg.kind === 'retryConnectivity') {
      const mock = new URLSearchParams(location.search).get('mockconnectivity')
      reply({ kind: 'connectivity', state: {
        connectionLost: false, probing: false, everConnected: playerSpawned, suppressed: !playerSpawned,
        sessionEnded: mock === 'session-ended',
        rooms: mock === 'not-connected'
          ? [{ scope: 'pulse', state: 'not_connected', retryAt: null }, { scope: 'realm', state: 'not_connected', retryAt: null }]
          : []
      } })
      if (msg.kind === 'retryConnectivity') reply({ kind: 'connectivityRetry', requestId: msg.requestId })
      return
    }

    if (msg.kind === 'getHomeScene') {
      reply({ kind: 'homeScene', ...mockHome })
      return
    }
    if (msg.kind === 'setHomeScene') {
      mockHome = { realm: msg.realm, parcel: msg.parcel, pinned: true, pinnable: true }
      reply({ kind: 'homeScene', ...mockHome })
      return
    }
    if (msg.kind === 'clearHomeScene') {
      mockHome = NO_MOCK_HOME
      reply({ kind: 'homeScene', ...mockHome })
      return
    }

    if (msg.kind === 'watchSkyTime') {
      // ?mocksky=1 → a scene holds the time of day at 22:00, so the Night/Day controls show locked.
      const held = new URLSearchParams(location.search).get('mocksky') === '1'
      if (msg.on) reply({ kind: 'skyTime', state: held ? { hours: 22, locked: true, speed: 12, followsClock: false } : { hours: 10, locked: false, speed: 12, followsClock: true } })
      return
    }
    if (msg.kind === 'watchMapPlayers') {
      if (msg.on) reply({ kind: 'mapPlayers', players: MOCK_NEARBY_PLAYERS })
      return
    }
    const mapReply = mockMapReply(msg)
    if (mapReply != null) {
      reply(mapReply)
      return
    }

    if (msg.kind === 'getWelcome') {
      reply({ kind: 'welcome', terms: o.welcome, newProfile: o.welcome, ask: msg.ask })
      return
    }
    if (msg.kind === 'acceptWelcome') {
      reply({ kind: 'welcomeAccepted', ok: true })
      return
    }
    if (msg.kind === 'showLook' || msg.kind === 'openLegal') return
    if (msg.kind === 'getSatelliteTile') {
      reply({ kind: 'satelliteTile', requestId: msg.requestId, ok: false, error: 'unsupported' })
      return
    }
    if (msg.kind === 'openExternalUrl') {
      reply({ kind: 'externalUrlOpened', requestId: msg.requestId, ok: true })
      return
    }
    if (msg.kind === 'checkPlatformBan') {
      reply({ kind: 'platformBanChecked', requestId: msg.requestId, ban: { banned: false, reason: '', customMessage: null, expiresAt: null } })
      return
    }

    if (msg.kind === 'sendChat') {
      const id = messageId(o.userId)
      if (msg.channel !== 'Nearby') dmStore(msg.channel).push({ from: o.userId, message: msg.message, receivedAt: Date.now(), messageId: id, reactions: [] })
      reply({ kind: 'chat', chat: { sender: o.userId, message: msg.message, channel: msg.channel, messageId: id } })
      return
    }

    if (msg.kind === 'sendChatReaction') {
      const from = o.userId.toLowerCase()
      const dm = msg.channel !== 'Nearby' ? dmStore(msg.channel).find((e) => e.messageId === msg.messageId) : undefined
      if (dm != null) {
        const group = dm.reactions.find((r) => r.emoji === msg.emoji)
        if (msg.remove) {
          if (group != null) group.from = group.from.filter((f) => f !== from)
          dm.reactions = dm.reactions.filter((r) => r.from.length > 0)
        } else if (group == null) dm.reactions.push({ emoji: msg.emoji, from: [from] })
        else if (!group.from.includes(from)) group.from.push(from)
      }
      reply({ kind: 'chatReaction', reaction: { channel: msg.channel, messageId: msg.messageId, emoji: msg.emoji, from, remove: msg.remove } })
      return
    }

    if (msg.kind === 'chatBubbleText') return
    if (msg.kind === 'navAction') return
    if (msg.kind === 'voiceChatAction') {
      mockVoiceAction?.(msg.action)
      return
    }
    if (msg.kind === 'friendAction') {
      reply({ kind: 'friendActionDone', op: msg.op, address: msg.address })
      return
    }
    if (msg.kind === 'dmWatch') {
      if (msg.on) reply({ kind: 'dmUserState', address: msg.address, state: 'connected', online: true })
      return
    }
    if (msg.kind === 'dmHistory') {
      reply({ kind: 'dmHistory', address: msg.address, entries: dmStore(msg.address).map((e) => ({ ...e, reactions: e.reactions.map((r) => ({ ...r, from: [...r.from] })) })) })
      return
    }
    if (msg.kind === 'dmDelete') {
      dmStore(msg.address).length = 0
      return
    }
    if (msg.kind === 'getMutualFriends') {
      reply({
        kind: 'mutualFriends',
        address: msg.address,
        friends: [
          { address: '0x5854cce95d5e25817b41f4c41f06b695a83bc495', name: 'Mojito' },
          { address: '0x6723dcb07f3ca735223cd1c0acfa62dd994a1bb4', name: 'Sharknado' }
        ]
      })
      return
    }
    if (msg.kind === 'sendReaction') {
      if (reactionsShown()) reply({ kind: 'reaction', reaction: { from: o.userId.toLowerCase(), emoji: msg.emoji } })
      return
    }
    if (msg.kind === 'getSettings') {
      reply({ kind: 'settings', settings: mockSettings })
      return
    }
    if (msg.kind === 'setSetting') {
      const s = mockSettings.find((x) => x.name === msg.name)
      if (s) s.value = msg.value
      reply({ kind: 'settings', settings: mockSettings })
      if (!hearsNearbyVoice()) reply({ kind: 'mic', enabled: false, available: true })
      return
    }
    if (msg.kind === 'getBindings') {
      reply({ kind: 'bindings', bindings: mockBindings })
      return
    }
    if (msg.kind === 'setBindings') {
      mockBindings = msg.bindings
      reply({ kind: 'bindings', bindings: mockBindings })
      return
    }
    if (msg.kind === 'resetBindings') {
      mockBindings = defaultBindings()
      reply({ kind: 'bindings', bindings: mockBindings })
      return
    }
    if (msg.kind === 'captureInput') {
      captureId = msg.id
      return
    }
    if (msg.kind === 'uiFocus') {
      textFocus = msg.text
      return
    }
    if (msg.kind === 'getEmotes') {
      reply({ kind: 'emotes', emotes: mockEquippedEmotes() })
      return
    }
    if (msg.kind === 'triggerEmote') return
    if (msg.kind === 'equipEmote') return
    if (msg.kind === 'commitAvatar' || msg.kind === 'revertAvatar') return
    if (msg.kind === 'getWearables') {
      reply({ kind: 'wearables', equipped: equippedNow(), bodyShape: BASE_MALE, colors: mockColors, forceRender: mockForceRender })
      return
    }
    if (msg.kind === 'setForceRender') {
      mockForceRender = msg.categories
      reply({ kind: 'wearables', equipped: equippedNow(), bodyShape: BASE_MALE, colors: mockColors, forceRender: mockForceRender })
      return
    }
    if (msg.kind === 'catalogQuery') {
      if (msg.catalog !== 'wearables') {
        reply({ kind: 'catalogPage', catalog: msg.catalog, items: [], total: 0, failed: false, requestId: msg.requestId })
        return
      }
      const failMode = new URLSearchParams(location.search).get('mockWearables')
      if (failMode === 'error' || (failMode === 'once' && !mockWearablesFailedOnce)) {
        mockWearablesFailedOnce = true
        setTimeout(() => reply({ kind: 'catalogPage', catalog: 'wearables', items: [], total: 0, failed: true, requestId: msg.requestId }), 600)
        return
      }
      let items = wardrobe().slice()
      if (msg.category != null && msg.category !== 'all') items = items.filter((w) => w.category === msg.category)
      if (msg.search != null && msg.search !== '') items = items.filter((w) => (w.name ?? '').toLowerCase().includes(msg.search!.toLowerCase()))
      if (msg.collectiblesOnly === true) items = items.filter((w) => (w.rarity ?? 'base') !== 'base')
      if (msg.smartOnly === true) items = items.filter((w) => w.isSmart === true)
      const dir = msg.direction === 'asc' ? 1 : -1
      if (msg.orderBy === 'name') items.sort((a, b) => dir * (a.name ?? '').localeCompare(b.name ?? ''))
      else if (msg.orderBy === 'rarity') items.sort((a, b) => dir * (RARITIES.indexOf(a.rarity) - RARITIES.indexOf(b.rarity)))
      else if (msg.orderBy === 'date' && dir > 0) items.reverse()
      const total = items.length
      const start = msg.page * msg.pageSize
      reply({ kind: 'catalogPage', catalog: 'wearables', items: items.slice(start, start + msg.pageSize), total, failed: false, requestId: msg.requestId })
      return
    }
    if (msg.kind === 'giftingQuery') {
      const collectibles = mockWearables.filter((w) => (w.rarity ?? 'base') !== 'base')
      const owned: GiftableItem[] = (msg.catalog === 'wearables' ? collectibles : collectibles.slice(0, 5)).map((w, i) => {
        const item = `urn:decentraland:matic:collections-v2:0x${(i + 1).toString(16).padStart(40, '0')}:0`
        const amount = i % 3 === 0 ? 3 : 1
        return {
          urn: item,
          name: msg.catalog === 'wearables' ? w.name : `Mock Emote ${i + 1}`,
          rarity: w.rarity,
          category: msg.catalog === 'wearables' ? w.category : 'dance',
          thumbnail: w.thumbnail,
          amount,
          tokens: Array.from({ length: amount }, (_, t) => ({ urn: `${item}:${100 + t}`, tokenId: String(100 + t), transferredAt: 1_700_000_000 + t }))
        }
      })
      const items = msg.search ? owned.filter((o) => o.name.toLowerCase().includes(msg.search!.toLowerCase())) : owned
      const start = msg.page * msg.pageSize
      const equipped = owned[1] != null ? [owned[1].tokens[0]!.urn] : []
      reply({ kind: 'giftingPage', catalog: msg.catalog, items: items.slice(start, start + msg.pageSize), total: items.length, equipped, failed: false, requestId: msg.requestId })
      return
    }
    if (msg.kind === 'setAvatarColor') {
      mockColors[msg.target] = msg.color
      reply({ kind: 'wearables', equipped: equippedNow(), colors: mockColors })
      return
    }
    if (msg.kind === 'equip') {
      const set = new Set(msg.urns)
      for (const w of wardrobe()) w.equipped = set.has(w.urn)
      reply({ kind: 'wearables', equipped: equippedNow(), bodyShape: BASE_MALE, colors: mockColors })
      return
    }
    if (msg.kind === 'getOutfits') {
      reply({ kind: 'outfits', metadata: mockOutfits })
      return
    }
    if (msg.kind === 'randomizeOutfit' || msg.kind === 'undoOutfit' || msg.kind === 'redoOutfit') {
      const [from, to] = msg.kind === 'redoOutfit' ? [mockRedo, mockUndo] : [mockUndo, mockRedo]
      if (msg.kind === 'randomizeOutfit') {
        const byCategory = new Map<string, Wearable[]>()
        for (const w of wardrobe()) byCategory.set(w.category, [...(byCategory.get(w.category) ?? []), w])
        mockUndo.push(mockLook())
        mockRedo.length = 0
        wearMock([...byCategory.values()].map((ws) => ws[Math.floor(Math.random() * ws.length)].urn))
      } else {
        const target = from.pop()
        if (target == null) return
        to.push(mockLook())
        wearMock(target)
      }
      reply({ kind: 'wearables', equipped: equippedNow(), bodyShape: BASE_MALE, colors: mockColors })
      reply({ kind: 'outfitHistory', canUndo: mockUndo.length > 0, canRedo: mockRedo.length > 0, rolling: false })
      return
    }
    if (msg.kind === 'resetOutfitHistory') {
      mockUndo.length = 0
      mockRedo.length = 0
      reply({ kind: 'outfitHistory', canUndo: false, canRedo: false, rolling: false })
      return
    }
    if (msg.kind === 'saveOutfit') {
      outfitWork(msg.slot, 'save', () => {
        mockOutfits.outfits = mockOutfits.outfits.filter((o) => o.slot !== msg.slot)
        mockOutfits.outfits.push({ slot: msg.slot, outfit: mockOutfit(equippedNow().map((w) => w.urn)) })
        mockOutfits.outfits.sort((a, b) => a.slot - b.slot)
        reply({ kind: 'outfits', metadata: mockOutfits })
      })
      return
    }
    if (msg.kind === 'deleteOutfit') {
      outfitWork(msg.slot, 'delete', () => {
        mockOutfits.outfits = mockOutfits.outfits.filter((o) => o.slot !== msg.slot)
        reply({ kind: 'outfits', metadata: mockOutfits })
      })
      return
    }
    if (msg.kind === 'restoreOutfitPreview') {
      if (mockBeforePreview != null) {
        const set = mockBeforePreview
        mockBeforePreview = null
        for (const w of wardrobe()) w.equipped = set.has(w.urn)
        reply({ kind: 'wearables', equipped: equippedNow(), bodyShape: BASE_MALE, colors: mockColors })
      }
      return
    }
    if (msg.kind === 'equipOutfit' || msg.kind === 'previewOutfit') {
      if (msg.kind === 'equipOutfit') mockBeforePreview = null
      else mockBeforePreview ??= new Set(equippedNow().map((w) => w.urn))
      outfitWork(msg.slot, msg.kind === 'equipOutfit' ? 'equip' : 'preview', () => {
        const found = mockOutfits.outfits.find((o) => o.slot === msg.slot)
        if (found) {
          const set = new Set(found.outfit.wearables)
          for (const w of wardrobe()) w.equipped = set.has(w.urn)
          reply({ kind: 'wearables', equipped: equippedNow(), bodyShape: BASE_MALE, colors: mockColors })
        }
      })
      return
    }
    if (msg.kind === 'setNearbyMute') {
      if (msg.muted) mockNearbyMuted.add(msg.address)
      else mockNearbyMuted.delete(msg.address)
      reply({ kind: 'nearbyMutes', addresses: [...mockNearbyMuted] })
      return
    }
    if (msg.kind === 'setMic') {
      reply({ kind: 'mic', enabled: msg.enabled && hearsNearbyVoice(), available: true })
      return
    }
    if (msg.kind === 'getMap') {
      reply({ kind: 'mapState', x: 0, y: 0 })
      return
    }
    if (msg.kind === 'engineViewport') {
      if (msg.region === 'avatarPreview' && msg.rect != null) reply({ kind: 'avatarPreviewReady' })
      if (msg.region === 'lobby' && msg.rect != null) tellLobbyStagePresets()
      return
    }
    if (msg.kind === 'passportPreview') {
      if (msg.open != null) reply({ kind: 'passportPreviewState', id: msg.open.id, state: 'failed' })
      return
    }
    if (msg.kind === 'passportPreviewDrag' || msg.kind === 'passportPreviewEmote') return
    if (msg.kind === 'interactableArea') return
    if (msg.kind === 'minimapConfig') {
      if (msg.style === 'imposters') reply({ kind: 'minimapReady' })
      return
    }
    if (msg.kind === 'previewFocus') return
    if (msg.kind === 'previewStage' || msg.kind === 'previewEmote' || msg.kind === 'previewRotate' || msg.kind === 'previewZoom' || msg.kind === 'previewScroll' || msg.kind === 'previewPan') return
    if (msg.kind === 'previewAvatar') {
      return
    }
    const travelResult = (realm: string, travelId: number | undefined): void => {
      if (travelId == null) return
      if (realm.startsWith('noexiste')) reply({ kind: 'travelResult', travelId, realm, ok: false, message: 'status: 404 Not Found' })
      else reply({ kind: 'travelResult', travelId, realm, ok: true })
    }
    if (msg.kind === 'teleport') {
      reply({ kind: 'mapState', x: msg.x, y: msg.y })
      travelResult(msg.realm ?? '', msg.travelId)
      return
    }
    if (msg.kind === 'changeRealm') {
      travelResult(msg.realm, msg.travelId)
      return
    }
    if (msg.kind === 'worldPasswordResolve') {
      if (msg.password != null && msg.password !== 'open-sesame') {
        reply({ kind: 'worldPasswordRequest', world: 'secret-garden.dcl.eth', error: 'Incorrect password' })
      }
      return
    }
    if (msg.kind === 'itemPurchaseState' || msg.kind === 'shopRequestRefused' || msg.kind === 'permissionResolve' || msg.kind === 'permissionRule' || msg.kind === 'resetPermissions' || msg.kind === 'editorScene') return
    if (msg.kind === 'getPermissionRules') {
      reply({
        kind: 'permissionRules',
        scene: msg.scene,
        realm: 'https://realm-provider.decentraland.org/main',
        rules: { scene: [{ ty: 'MovePlayer', allow: 'Allow' }], realm: [], global: [{ ty: 'OpenUrl', allow: 'Deny' }] }
      })
      return
    }
    if (msg.kind === 'getEvents') {
      const failed = new URLSearchParams(location.search).get('mockEvents') === 'error'
      setTimeout(() => {
        if (failed) reply({ kind: 'events', request: msg.request, events: [], failed: true })
        else reply({ kind: 'events', request: msg.request, events: emptyAccount ? referenceEvents(msg) : mockEventList(msg) })
      }, 600)
      return
    }
    if (msg.kind === 'setEventAttending') {
      setMockReminder(msg.eventId, msg.attending)
      setTimeout(() => reply({ kind: 'eventAttending', eventId: msg.eventId, attending: msg.attending }), 300)
      return
    }
    if (msg.kind === 'getPlace') {
      setTimeout(() => reply({ kind: 'place', requestId: msg.requestId, place: { id: msg.id, user_like: false, user_dislike: false, user_favorite: false, user_visits: 1234, updated_at: new Date().toISOString() } }), 300)
      return
    }
    if (msg.kind === 'getFeatureFlags') {
      const flags = msg.names.map((name) => ({ name, on: false, variant: null }))
      setTimeout(() => reply({ kind: 'featureFlags', requestId: msg.requestId, flags }), 300)
      return
    }
    if (msg.kind === 'getWorldAccess') {
      setTimeout(() => reply({ kind: 'worldAccess', requestId: msg.requestId, access: 'allowed' }), 300)
      return
    }
    if (msg.kind === 'getEventPlaces') {
      reply({ kind: 'eventPlaces', request: msg.request, places: mockEventPlaces(msg.placeIds) })
      return
    }
    if (msg.kind === 'getCommunities') {
      reply({ kind: 'communities', communities: mockMine() })
      return
    }
    if (msg.kind === 'browseCommunities') {
      const term = msg.search.trim().toLowerCase()
      const found = mockCommunities.filter((c) => c.visibility !== 'unlisted' && c.name.toLowerCase().includes(term))
      const from = (msg.page - 1) * 20
      setTimeout(() => {
        if (term === 'error') reply({ kind: 'communityBrowse', search: msg.search, page: msg.page, communities: [], total: 0, failed: true })
        else reply({ kind: 'communityBrowse', search: msg.search, page: msg.page, communities: found.slice(from, from + 20).map((c) => ({ ...c })), total: found.length })
      }, 500)
      return
    }
    if (msg.kind === 'getCommunity') {
      const c = mockCommunities.find((x) => x.id === msg.id)
      if (c) reply({ kind: 'community', community: c })
      return
    }
    if (msg.kind === 'getCommunityChannels') {
      reply({ kind: 'communityChannels', communities: communityChannels() })
      setTimeout(() => {
        const line = { sender: mojito, message: `@${mentionName(o.hasPreviousLogin ? 'Mojito' : 'Guest', o.userId, o.hasPreviousLogin)} the Foundation town hall starts in 10 minutes`, channel: 'community:c1', messageId: messageId(mojito) }
        dmStore('community:c1').push({ from: line.sender, message: line.message, receivedAt: Date.now(), messageId: line.messageId, reactions: [] })
        reply({ kind: 'chat', chat: line })
      }, 6000)
      setTimeout(() => reply({ kind: 'communityPresence', communityId: 'c1', member: { address: memberAddr(7), name: memberNames[7], role: 'member' }, online: true }), 9000)
      return
    }
    if (msg.kind === 'setCommunityChannels' || msg.kind === 'playUiSound') return
    if (msg.kind === 'getCommunityOnlineMembers') {
      reply({ kind: 'communityOnlineMembers', id: msg.id, members: msg.id === 'c1' ? onlineMembers() : onlineMembers().slice(0, 3) })
      return
    }
    if (msg.kind === 'removeCommunityPlace') {
      const removed = mockRemovedPlaces.get(msg.id) ?? new Set<string>()
      removed.add(msg.placeId)
      mockRemovedPlaces.set(msg.id, removed)
      const reread: Envelope = { to: 'scene', msg: { kind: 'getCommunityDetail', id: msg.id } }
      setTimeout(() => void ch.onmessage?.(new MessageEvent('message', { data: reread })), 300)
      return
    }
    if (msg.kind === 'communityMemberAction') {
      const changes = mockMemberChanges.get(msg.id) ?? new Map<string, string | null>()
      const role = { promote: 'moderator', demote: 'member', transfer: 'owner', kick: null, ban: null }[msg.action]
      changes.set(msg.address, role)
      if (msg.action === 'ban') {
        mockSections.banned.set(msg.id, [...mockSection('banned', msg.id), { address: msg.address, name: msg.address.slice(0, 10), role: 'none', requestId: '' }])
        reply({ kind: 'communityMemberSection', id: msg.id, section: 'banned', members: mockSection('banned', msg.id), total: mockSection('banned', msg.id).length })
      }
      mockMemberChanges.set(msg.id, changes)
      const c = mockCommunities.find((x) => x.id === msg.id)
      if (msg.action === 'transfer' && c != null) {
        c.role = 'moderator'
        reply({ kind: 'community', community: { ...c } })
        reply({ kind: 'communities', communities: mockMine() })
      }
      const reread: Envelope = { to: 'scene', msg: { kind: 'getCommunityDetail', id: msg.id } }
      setTimeout(() => void ch.onmessage?.(new MessageEvent('message', { data: reread })), 300)
      return
    }
    const sendInvites = (): void => {
      const managed = mockCommunities.filter((c) => (c.role === 'owner' || c.role === 'moderator') && c.privacy === 'private' && mockSection('requests', c.id).length > 0)
      reply({
        kind: 'communityInvites',
        invites: mockCommunities.filter((c) => c.pendingInviteId != null).map((c) => ({ ...c })),
        requestsReceived: managed.map((c) => ({ community: { ...c }, requests: mockSection('requests', c.id), total: mockSection('requests', c.id).length })),
        requestsSent: mockCommunities.filter((c) => c.pendingRequestId != null).map((c) => ({ ...c })),
        failed: []
      })
    }
    if (msg.kind === 'unbanCommunityMember') {
      mockSections.banned.set(msg.id, mockSection('banned', msg.id).filter((m) => m.address !== msg.address))
      reply({ kind: 'communityMemberSection', id: msg.id, section: 'banned', members: mockSection('banned', msg.id), total: mockSection('banned', msg.id).length })
      return
    }
    if (msg.kind === 'getCommunityInvitesCount') {
      const invites = mockCommunities.filter((c) => c.pendingInviteId != null).length
      const received = mockCommunities.filter((c) => (c.role === 'owner' || c.role === 'moderator') && c.privacy === 'private').reduce((n, c) => n + mockSection('requests', c.id).length, 0)
      setTimeout(() => reply({ kind: 'communityInvitesCount', count: invites + received }), 300)
      return
    }
    if (msg.kind === 'getCommunityInvites') {
      setTimeout(sendInvites, 400)
      return
    }
    if (msg.kind === 'getCommunityMemberSection') {
      const members = mockSection(msg.section, msg.id)
      setTimeout(() => reply({ kind: 'communityMemberSection', id: msg.id, section: msg.section, members, total: members.length }), 300)
      return
    }
    if (msg.kind === 'manageCommunityRequest') {
      const c = mockCommunities.find((x) => x.id === msg.id)
      if (msg.address == null) {
        if (c != null) {
          delete c.pendingInviteId
          if (msg.intention === 'accepted') {
            c.role = 'member'
            c.membersCount += 1
            reply({ kind: 'communityChannelAdded', community: { id: c.id, name: c.name, thumbnail: c.thumbnail ?? '', role: c.role } })
          }
          reply({ kind: 'community', community: { ...c } })
          reply({ kind: 'communities', communities: mockMine() })
        }
      } else {
        for (const section of ['requests', 'invites'] as const) {
          mockSections[section].set(msg.id, mockSection(section, msg.id).filter((m) => m.requestId !== msg.requestId))
          reply({ kind: 'communityMemberSection', id: msg.id, section, members: mockSection(section, msg.id), total: mockSection(section, msg.id).length })
        }
        if (msg.intention === 'accepted' && c != null) {
          c.membersCount += 1
          reply({ kind: 'community', community: { ...c } })
          const reread: Envelope = { to: 'scene', msg: { kind: 'getCommunityDetail', id: msg.id } }
          setTimeout(() => void ch.onmessage?.(new MessageEvent('message', { data: reread })), 300)
        }
      }
      sendInvites()
      reply({ kind: 'communityRequestSettled', id: msg.id, requestId: msg.requestId })
      return
    }
    if (msg.kind === 'getInvitableCommunities') {
      const communities = mockCommunities.filter((c) => c.role === 'owner' || c.role === 'moderator').map((c) => ({ id: c.id, name: c.name }))
      setTimeout(() => reply({ kind: 'invitableCommunities', address: msg.address, communities }), 300)
      return
    }
    if (msg.kind === 'inviteToCommunity') {
      mockSections.invites.set(msg.id, [...mockSection('invites', msg.id), { address: msg.address, name: msg.address.slice(0, 8), role: 'none', requestId: `rq-${Date.now()}` }])
      setTimeout(() => reply({ kind: 'communityInviteSent', id: msg.id, address: msg.address, ok: true }), 300)
      return
    }
    if (msg.kind === 'getCommunityPlaceOptions') {
      const linked = msg.communityId != null ? (mockLinkedPlaces.get(msg.communityId) ?? []) : []
      const options = { kind: 'communityPlaceOptions' as const, communityId: msg.communityId, owned: MOCK_OWNED_PLACES, linked: MOCK_OWNED_PLACES.filter((p) => linked.includes(p.id)), hiddenLinkedIds: [], linkedFailed: false, errors: [] }
      setTimeout(() => reply(options), 300)
      return
    }
    if (msg.kind === 'createCommunity') {
      const lower = msg.name.toLowerCase()
      if (lower.includes('flagged') || lower.includes('unavailable')) {
        const unavailable = lower.includes('unavailable')
        const issues = { name: unavailable ? [] : ['Offensive language'], description: [], image: [] }
        setTimeout(() => reply({ kind: 'communitySaveResult', mode: 'create', moderation: { issues, unavailable } }), 600)
        return
      }
      const id = `new-${mockCommunities.length}`
      mockLinkedPlaces.set(id, msg.placeIds)
      mockCommunities.unshift({
        id,
        name: msg.name,
        description: msg.description,
        thumbnail: msg.thumbnail ?? '',
        membersCount: 1,
        role: 'owner',
        ownerName: 'You',
        privacy: msg.privacy
      })
      setTimeout(() => {
        reply({ kind: 'communitySaveResult', mode: 'create', id })
        reply({ kind: 'communities', communities: mockMine() })
      }, 600)
      return
    }
    if (msg.kind === 'deleteCommunity') {
      const at = mockCommunities.findIndex((m) => m.id === msg.id)
      if (at >= 0) mockCommunities.splice(at, 1)
      setTimeout(() => {
        reply({ kind: 'communityDeleted', id: msg.id })
        reply({ kind: 'communities', communities: mockMine() })
      }, 300)
      return
    }
    if (msg.kind === 'updateCommunity') {
      const lower = (msg.name ?? '').toLowerCase()
      if (lower.includes('flagged') || lower.includes('unavailable')) {
        const unavailable = lower.includes('unavailable')
        const issues = { name: unavailable ? [] : ['Offensive language'], description: [], image: [] }
        setTimeout(() => reply({ kind: 'communitySaveResult', mode: 'update', moderation: { issues, unavailable } }), 600)
        return
      }
      const c = mockCommunities.find((m) => m.id === msg.id)
      if (c != null) {
        if (msg.name != null) c.name = msg.name
        if (msg.description != null) c.description = msg.description
        if (msg.privacy != null) c.privacy = msg.privacy
        if (msg.discoverable != null) c.visibility = msg.discoverable ? 'all' : 'unlisted'
        if (msg.thumbnail != null) c.thumbnail = msg.thumbnail
        if (msg.placeIds != null) mockLinkedPlaces.set(c.id, msg.placeIds)
      }
      setTimeout(() => {
        reply({ kind: 'communitySaveResult', mode: 'update', id: msg.id })
        if (c != null) reply({ kind: 'community', community: { ...c } })
        reply({ kind: 'communities', communities: mockMine() })
      }, 600)
      return
    }
    if (msg.kind === 'joinCommunity') {
      const c = mockCommunities.find((x) => x.id === msg.id)
      if (c) {
        c.role = 'member'
        c.membersCount += 1
        reply({ kind: 'communityChannelAdded', community: { id: c.id, name: c.name, thumbnail: c.thumbnail ?? '', role: c.role } })
        reply({ kind: 'community', community: { ...c } })
      }
      reply({ kind: 'communities', communities: mockMine() })
      return
    }
    if (msg.kind === 'requestToJoinCommunity') {
      const c = mockCommunities.find((x) => x.id === msg.id)
      if (c) c.pendingRequestId = `req-${c.id}`
      reply({ kind: 'communityJoinRequest', id: msg.id, requestId: `req-${msg.id}` })
      if (c) reply({ kind: 'community', community: { ...c } })
      reply({ kind: 'communities', communities: mockMine() })
      return
    }
    if (msg.kind === 'cancelJoinRequest') {
      const c = mockCommunities.find((x) => x.id === msg.id)
      if (c) delete c.pendingRequestId
      reply({ kind: 'communityJoinRequest', id: msg.id })
      if (c) reply({ kind: 'community', community: { ...c } })
      reply({ kind: 'communities', communities: mockMine() })
      sendInvites()
      return
    }
    if (msg.kind === 'leaveCommunity') {
      const c = mockCommunities.find((x) => x.id === msg.id)
      if (c) {
        c.role = 'none'
        c.membersCount = Math.max(0, c.membersCount - 1)
        reply({ kind: 'communityChannelRemoved', id: c.id })
        reply({ kind: 'community', community: { ...c } })
      }
      reply({ kind: 'communities', communities: mockMine() })
      return
    }
    if (msg.kind === 'getCommunityPosts') {
      const all = postsOf(msg.id)
      const from = (msg.page - 1) * MOCK_POSTS_PAGE
      reply({ kind: 'communityPosts', id: msg.id, page: msg.page, posts: all.slice(from, from + MOCK_POSTS_PAGE), total: all.length })
      return
    }
    if (msg.kind === 'createCommunityPost') {
      const all = postsOf(msg.id)
      all.unshift({ id: `${msg.id}-new${all.length}`, author: 'Mojito', authorAddress: o.userId, hasClaimedName: true, official: false, text: msg.content, timestamp: Date.now(), likes: 0, likedByMe: false })
      setTimeout(() => {
        reply({ kind: 'communityPostCreated', id: msg.id, ok: true })
        reply({ kind: 'communityPosts', id: msg.id, page: 1, posts: all.slice(0, MOCK_POSTS_PAGE), total: all.length })
      }, 400)
      return
    }
    if (msg.kind === 'deleteCommunityPost') {
      const all = postsOf(msg.id).filter((p) => p.id !== msg.postId)
      mockPosts.set(msg.id, all)
      reply({ kind: 'communityPosts', id: msg.id, page: 1, posts: all.slice(0, MOCK_POSTS_PAGE), total: all.length })
      return
    }
    if (msg.kind === 'likeCommunityPost') {
      const post = postsOf(msg.id).find((p) => p.id === msg.postId)
      if (post != null) {
        post.likedByMe = msg.like
        post.likes = Math.max(0, post.likes + (msg.like ? 1 : -1))
      }
      setTimeout(() => reply({ kind: 'communityPostLiked', id: msg.id, postId: msg.postId, liked: msg.like, ok: post != null }), 200)
      return
    }
    if (msg.kind === 'getCommunityDetail') {
      const addr = memberAddr
      const day = 24 * 60 * 60 * 1000
      reply({
        kind: 'communityDetail',
        id: msg.id,
        members: memberNames
          .map((name, i) => {
            const changed = mockMemberChanges.get(msg.id)
            const base = i === 0 ? 'owner' : i < 3 ? 'moderator' : 'member'
            const handedOver = i === 0 && [...(changed?.values() ?? [])].includes('owner')
            const role = changed?.has(addr(i)) === true ? changed.get(addr(i)) : handedOver ? 'moderator' : base
            return role == null ? null : { address: addr(i), name, role, picture: `https://i.pravatar.cc/80?u=${name}`, hasClaimedName: i % 3 !== 2 }
          })
          .filter((m) => m != null),
        places: [
          {
            id: 'pl1',
            title: 'Music Festival Main Stage',
            thumbnail: 'https://picsum.photos/seed/mfest/420/260',
            positions: '-66,56',
            likeRate: 1,
            isMine: true,
            detail: { id: 'pl1', title: 'Music Festival Main Stage', description: '', image: 'https://picsum.photos/seed/mfest/420/260', positions: ['-66,56'], base_position: '-66,56', owner: null, like_rate: 1, user_like: true }
          },
          {
            id: 'pl2',
            title: 'Art Week World',
            thumbnail: 'https://picsum.photos/seed/artweek/420/260',
            positions: 'artweek.dcl.eth',
            likeRate: 0.5,
            detail: { id: 'pl2', title: 'Art Week World', description: '', image: 'https://picsum.photos/seed/artweek/420/260', positions: ['0,0'], owner: null, world: true, world_name: 'artweek.dcl.eth', like_rate: 0.5 }
          }
        ].filter((pl) => !(mockRemovedPlaces.get(msg.id)?.has(pl.id) ?? false)),
        photos: Array.from({ length: 9 }, (_, i) => ({
          id: `ph${i}`,
          url: `https://picsum.photos/seed/dclph${i}/600/600`,
          thumbnail: `https://picsum.photos/seed/dclph${i}/300/300`
        })),
        events: [
          { id: 'e1', name: 'Watch scary movies with Cult Horror Club', thumbnail: 'https://picsum.photos/seed/horror1/200/120', startsAt: Date.now() + 1 * day },
          { id: 'e2', name: 'Pride Sound Set with Artist X', thumbnail: 'https://picsum.photos/seed/pride/200/120', startsAt: Date.now() + 1 * day + 6 * 60 * 60 * 1000 },
          { id: 'e3', name: 'Join DEEJAY FAMILY at Takeover Tuesdays', thumbnail: 'https://picsum.photos/seed/takeover/200/120', startsAt: Date.now() + 4 * day },
          { id: 'e4', name: 'PRIDE: Join Watch Party Wednesdays', thumbnail: 'https://picsum.photos/seed/watch/200/120', startsAt: Date.now() + 5 * day }
        ]
      })
      return
    }
    if (msg.kind === 'getNotifications') {
      reply({ kind: 'notifications', notifications: mockNotifications })
      if (!mockPolled && !emptyAccount) {
        mockPolled = true
        setTimeout(() => {
          const fresh: AppNotification[] = [
            { id: 'n7', type: 'community_invite_received', read: false, timestamp: new Date().toISOString(), metadata: { communityName: 'Toxic Events', communityId: 'c5', thumbnailUrl: 'https://picsum.photos/seed/dcl/80/80' } },
            { id: 'n8', type: 'social_service_friendship_request', read: false, timestamp: new Date(Date.now() - 1000).toISOString(), metadata: { sender: { address: '0x6723dcb07f3ca735223cd1c0acfa62dd994a1bb4', name: 'Sharknado' } } },
            { id: 'n9', type: 'reward_in_progress', read: false, timestamp: new Date(Date.now() - 2000).toISOString(), metadata: { title: 'New item unlocked', description: 'Your reward is being processed', tokenName: 'Mock Reward Hat', tokenImage: 'https://picsum.photos/seed/reward/256/256', tokenRarity: 'epic', tokenCategory: 'hat' } },
            { id: 'n11', type: 'transfer_received', read: false, timestamp: new Date(Date.now() - 2500).toISOString(), metadata: { senderAddress: '0x6723dcb07f3ca735223cd1c0acfa62dd994a1bb4' } },
            { id: 'n10', type: 'reward_assignment', read: false, timestamp: new Date(Date.now() - 3000).toISOString(), metadata: { title: 'New item received', description: 'Mock Reward Hat is in your Backpack', tokenName: 'Mock Reward Hat', tokenImage: 'https://picsum.photos/seed/reward/256/256', tokenRarity: 'epic' } }
          ]
          mockNotifications.unshift(...fresh)
          reply({ kind: 'notificationsNew', notifications: fresh })
        }, 4000)
      }
      return
    }
    if (msg.kind === 'markNotificationsRead') {
      for (const n of mockNotifications) if (msg.ids.includes(n.id)) n.read = true
      return
    }
    if (msg.kind === 'setPhotoMode') {
      mockPhotoMode = { ...mockPhotoMode, active: msg.enable, event: 'none', previewJpegBase64: '', message: '' }
      reply({ kind: 'photoMode', state: mockPhotoMode })
      return
    }
    if (msg.kind === 'takePhoto') {
      if (!mockPhotoMode.active) return
      mockPhotoMode = { ...mockPhotoMode, event: 'captured', eventSeq: mockPhotoMode.eventSeq + 1, previewJpegBase64: '', message: '' }
      reply({ kind: 'photoMode', state: mockPhotoMode })
      setTimeout(() => {
        const id = `mock-photo-${mockPhotoMode.eventSeq}`
        mockGallery.unshift({ id, url: mockGallery[0]?.url ?? '', thumbnailUrl: mockGallery[0]?.thumbnailUrl, dateTime: String(Math.floor(Date.now() / 1000)), isPublic: false })
        mockPhotoMode = {
          ...mockPhotoMode,
          event: 'uploaded',
          eventSeq: mockPhotoMode.eventSeq + 1,
          storageCurrent: mockGallery.length,
          message: id
        }
        reply({ kind: 'photoMode', state: mockPhotoMode })
      }, 800)
      return
    }
    if (msg.kind === 'getGallery') {
      const page = mockGallery.slice(msg.offset, msg.offset + msg.limit)
      setTimeout(() => reply({ kind: 'gallery', requestId: msg.requestId, ok: true, photos: page, received: page.length, current: mockGallery.length, max: mockReelMax }), o.latency)
      return
    }
    if (msg.kind === 'getGalleryPhoto') {
      const photo = mockGallery.find((p) => p.id === msg.id)
      const wearablesOf = [MOCK_COLLECTIBLE_EQUIPPED.map((w) => w.urn), [], MOCK_OFF_CATALOG_EQUIPPED.map((w) => w.urn)]
      setTimeout(
        () =>
          reply({
            kind: 'galleryPhoto',
            id: msg.id,
            meta: {
              dateTime: photo?.dateTime,
              userName: o.hasPreviousLogin ? 'Mojito' : 'Guest',
              userAddress: o.userId,
              sceneName: 'Genesis Plaza',
              x: -9,
              y: 14,
              realm: 'main',
              people: MOCK_NEARBY.slice(0, 3).map((m, i) => ({
                address: m.address,
                name: m.name || 'Guest',
                isGuest: false,
                wearables: wearablesOf[i],
                official: i === 2
              }))
            }
          }),
        o.latency
      )
      return
    }
    if (msg.kind === 'getGalleryWearables') {
      const known = [...MOCK_COLLECTIBLE_EQUIPPED, ...MOCK_OFF_CATALOG_EQUIPPED]
      const wearables = msg.urns.map((urn) => known.find((w) => w.urn === urn)).filter((w): w is Wearable => w != null)
      setTimeout(() => reply({ kind: 'galleryWearables', requestId: msg.requestId, ok: true, wearables }), o.latency)
      return
    }
    if (msg.kind === 'quit') return
    if (msg.kind === 'deleteGalleryPhoto') {
      const i = mockGallery.findIndex((p) => p.id === msg.id)
      const refused = mockReelFlaky() && Number(/^g(\d+)$/.exec(msg.id)?.[1]) % 5 === 0
      if (i >= 0 && !refused) mockGallery.splice(i, 1)
      reply({ kind: 'galleryWrite', requestId: msg.requestId, ok: i >= 0 && !refused, current: mockGallery.length, max: mockReelMax })
      return
    }
    if (msg.kind === 'setGalleryPhotoPublic') {
      const photo = mockGallery.find((p) => p.id === msg.id)
      if (photo != null) photo.isPublic = msg.isPublic
      reply({ kind: 'galleryWrite', requestId: msg.requestId, ok: photo != null })
      return
    }
    if (msg.kind === 'getProfile') {
      reply({ kind: 'profile', profile: ownProfile(o) })
      return
    }
    if (msg.kind === 'getOwnedNames') {
      reply({ kind: 'ownedNames', names: ownedNamesOf(o) })
      return
    }
    if (msg.kind === 'saveProfile') {
      const { requestId, address } = msg
      if (address !== undefined && address.toLowerCase() !== o.userId.toLowerCase()) {
        reply({ kind: 'profileSaved', requestId, ok: false, accountChanged: true, error: 'The active account changed.' })
        return
      }
      if (msg.name === 'robtfmfail') {
        reply({ kind: 'profileSaved', requestId, ok: false, error: 'failed to deploy to server.', profile: ownProfile(o) })
        return
      }
      ownEdits.push(msg)
      reply({ kind: 'profileSaved', requestId, ok: true, profile: ownProfile(o) })
      return
    }
    if (msg.kind === 'getUserProfile') {
      if (msg.address.toLowerCase() === o.userId.toLowerCase()) {
        reply({ kind: 'userProfile', address: msg.address, requestId: msg.requestId, profile: ownProfile(o) })
        return
      }
      const member = MOCK_NEARBY.find((m) => m.address.toLowerCase() === msg.address.toLowerCase())
      const name = member?.name || `${msg.address.slice(0, 6)}…${msg.address.slice(-4)}`
      if (msg.extras !== true) {
        const profile = member == null ? null : { address: msg.address, name, picture: member.picture, hasClaimedName: !name.includes('#'), isGuest: false }
        reply({ kind: 'userProfile', address: msg.address, requestId: msg.requestId, profile })
        return
      }
      reply({ kind: 'userProfile', address: msg.address, requestId: msg.requestId, profile: richProfile(msg.address, name, false) })
      return
    }
    if (msg.kind === 'reloadScene') {
      reply({ kind: 'chat', chat: { sender: '', message: 'Reloading the current scene…', channel: 'Nearby', messageId: '' } })
      return
    }
    if (msg.kind === 'consoleCommand') {
      const args = msg.args ?? []
      if (msg.command === 'stop_portable' && args[0] != null) {
        const hash = args[0]
        const p = portables.find((e) => e.hash === hash)
        if (p == null) {
          reply({ kind: 'consoleReply', command: msg.command, args, ok: false, output: `not a listed portable: ${hash}` })
          return
        }
        if (p.kind === 'smartWearable') setPortableState((e) => e === p, 'stopped')
        else {
          portables.splice(portables.indexOf(p), 1)
          sendPortables()
        }
        reply({ kind: 'consoleReply', command: msg.command, args, ok: true, output: `stopped ${hash}` })
        return
      }
      if (msg.command === 'smart_wearable' && args[0] === 'restart' && args[1] != null) {
        const urn = args[1]
        const ok = setPortableState((e) => e.kind === 'smartWearable' && e.pid === urn && e.state === 'stopped', 'running')
        reply({ kind: 'consoleReply', command: msg.command, args, ok, output: ok ? `restarted ${urn}` : `unknown smart wearable: ${urn}` })
        return
      }
      const output =
        msg.command === 'help' && args.length === 0
          ? 'Available commands:\n  /help     - List available commands\n  /teleport - set location\n  /crdt_snapshot - (hidden by the HUD)'
          : `(mock) ran /${msg.command} ${args.join(' ')}`.trim()
      reply({ kind: 'consoleReply', command: msg.command, args, ok: true, output })
      return
    }

    if (msg.kind !== 'rpc:req') return
    switch (msg.method) {
      case 'getPreviousLogin':
        reply({
          kind: 'rpc:res',
          id: msg.id,
          ok: true,
          value: { userId: o.hasPreviousLogin ? o.userId : null }
        })
        return
      case 'loginPrevious':
        reply({
          kind: 'rpc:res',
          id: msg.id,
          ok: true,
          value: { success: true, error: '' }
        })
        spawnPlayer()
        return
      case 'loginGuest':
        reply({ kind: 'rpc:res', id: msg.id, ok: true })
        spawnPlayer()
        return
      case 'emailStart':
        setTimeout(() => reply({ kind: 'rpc:res', id: msg.id, ok: true }), 600)
        return
      case 'emailComplete': {
        const wrong = msg.params?.code === '000000'
        setTimeout(
          () =>
            reply(
              wrong
                ? { kind: 'rpc:res', id: msg.id, ok: false, error: 'EmailLoginError: [incorrect-code] mock' }
                : { kind: 'rpc:res', id: msg.id, ok: true, value: { token: 'mock', walletAddress: '0x00000000000000000000000000000000000e4a11' } }
            ),
          600
        )
        return
      }
      case 'guestSign':
        reply({ kind: 'rpc:res', id: msg.id, ok: true, value: `0x${'00'.repeat(65)}` })
        return
      case 'loginIdentity':
        reply({ kind: 'rpc:res', id: msg.id, ok: true })
        spawnPlayer()
        return
      case 'loginNew':
        reply({ kind: 'loginCode', code: '42' })
        pendingAuth = {
          id: msg.id,
          timer: setTimeout(() => {
            pendingAuth = null
            reply({ kind: 'rpc:res', id: msg.id, ok: true, value: { success: true, error: '' } })
            spawnPlayer()
          }, 2500)
        }
        return
      case 'loginCancel':
      case 'logout':
        if (pendingAuth != null) {
          clearTimeout(pendingAuth.timer)
          reply({
            kind: 'rpc:res',
            id: pendingAuth.id,
            ok: true,
            value: { success: false, error: 'cancelled' }
          })
          pendingAuth = null
        }
        reply({ kind: 'rpc:res', id: msg.id, ok: true })
        return
    }
  }

  running = () => {
    running = null
    window.removeEventListener('keydown', onKeyDown)
    window.removeEventListener('keyup', onKeyUp)
    window.removeEventListener('pointerdown', onPointerDown, true)
    if (poseTimer != null) clearInterval(poseTimer)
    if (reactionTimer != null) clearInterval(reactionTimer)
    ch.close()
  }
  return running
}
