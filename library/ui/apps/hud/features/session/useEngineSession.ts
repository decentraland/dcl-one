
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { clearLogins, getLogin, redirectToAuth, returnedFromAuth, rootAddress, type AuthIdentity, type LoginMethod, type StoredLogin } from '@explorer-core/features/auth/sso'
import { hoverKey, proximityKey } from '@explorer-core/engine/pointerKeys'
import type { LoginDriver, NewAccountPick } from '@explorer-core/engine/driver'
import type { LaunchHostOptions } from '@explorer-core/engine/engineRpc'
import { fetchCrowd, recordVisit } from '@explorer-core/features/lobby/lobbyApi'
import { type GotoTarget, randomParcel, worldOfRealm } from '@explorer-core/features/lobby/goto'
import { answerItemPurchase, type PurchaseSceneItem } from '../itemPurchase/answer'
import type { PlatformBanNotice, PortableInfo, PortableState, SatelliteView, SceneBanScope, ShopRefusal, WorldAccessVerdict } from '@explorer-core/engine/generated'
import type { AvatarLook } from '@explorer-core/engine/avatarEquip'
import { PLATFORM_BANNED_REFUSAL, type UiSound, type EngineViewportRegion, type GiftingPageMessage, type GiftingQueryRequest, type PassportPreviewMessage, type PhotoModeSnapshot, type PhotoModeSource, type PreviewFocus, type PreviewNametag, type PreviewStageFraming, type SituationalReaction } from '@explorer-core/engine/protocol'
import { clickButton, screenViewed, sessionId, track, trackPreAuth } from '@explorer-core/lib/analytics'
import { listenForShellCommerce, trackShop } from '@explorer-core/features/shop/commerceAnalytics'
import { useStoredProfile } from '../login/useStoredProfile'
import { walletLoginFailure } from './walletLoginError'
import { inShell, onShellMessage, postToShell } from '@explorer-core/lib/shell'
import { storedLoginType, type LoginType } from '@explorer-core/features/session/sessionAnalytics'
import type { InteractableArea } from '../../lib/hudInset'
import type { FatalError } from '@explorer-core/features/error/fatalError'
import { createLoadingProgress } from '@explorer-core/features/session/loadingProgress'
import { MOCK_HOLD_LOADING_PROGRESS, mockHold } from '@explorer-core/engine/mockBridge'
import { useConnectivity } from './useConnectivity'
import { LOADING_TIPS_FLAG, flaggedTips, type LoadingTipAudiences } from './loadingTips'
import { DEFAULT_REALM, serviceUrl } from '@hud-host'
import { provideHudLogin, provideHudLogout, type HudLoginReply, type HudLoginRequest } from '@explorer-core/lib/hudAutomation'
import { checkRealm, realmCheckMessage } from '@explorer-core/lib/realmCheck'
import { entryRealm } from '@hud-host'
import { color3ToHex, hexToColor3 } from '@explorer-core/lib/color'
import { closeTopPopup, dismissToast, hasOpenPopup, showToast, subscribePopups, topPopupOrder } from '../../design'
import { SCENE_BAN_NOTICE, SCENE_BAN_NOTICE_MS, SCENE_BAN_TOAST } from '../minimap/sceneBan'
import { closeDebugPanel, isDebugPanelOpen, requestDebugPanel } from '../debug/useDebugPanel'
import { emitFriendEvent } from '@explorer-core/features/friends/friendEvents'
import { toastFriendOnline, toastFriendResult } from '../friends/friendToasts'
import { clearNotificationToasts, queueNotificationToasts } from '../notifications/NotificationToast'
import { clearRewardPopups, queueRewardPopups } from '../rewards/RewardPopup'
import { clearGiftPopups } from '../gifting/GiftReceivedPopup'
import { portableKey, toastPortableChanges } from '../portables/portableToasts'
import { showTextureOptimization } from '../preview/textureOptimizationToast'
import { bootMode, IN_WORLD_SHOP, unattendedRun } from '@hud-host'
import { notificationTimeMs } from '@explorer-core/lib/notificationTime'
import { showHideUiToast, type UiHidden } from '../hideUi/hideUiToast'
import { getBindingsSnapshot, isCancelKey, isEditableTarget, isSliderTarget, keyHintFor, setBindingsSnapshot, useBindingsSnapshot } from '../../lib/bindingLabels'
import { dispatchCancelLayer } from '@explorer-core/lib/cancelLayers'
import { isInputLocked, subscribeInputLock } from '@explorer-core/lib/inputLock'
import { applyProfileEdit } from '@explorer-core/engine/profileEdit'
import { COMMUNITY_REQUEST_NOTIFICATIONS } from '@explorer-core/features/communities/notifications'
import { nextRequestId } from '@explorer-core/engine/requestIds'
import { beginProfileSave, finishProfileSave, profileChanged, profileReadFailed, receiveOwnProfile, receiveProfile, seedProfiles, setOwnProfile, setProfileRequester } from './profileStore'
import { useWindowKeyDown } from '../../lib/useWindowKeyDown'
import { getCursor } from '@explorer-core/features/pointer/cursorStore'
import { openProfileCard } from '../profileCard/ProfileCard'
import { formatConsoleReply, parseChatCommand, resolveGoto, type GotoHere } from '@explorer-core/features/chat/chatCommands'
import { applyLanguageSetting, clearAutoTranslate } from '@explorer-core/features/chat/translation'
import { clearPingMode, sendSoundEnabled, shouldPing } from '../chat/ping'
import { useAskBeforeLeaving } from '../settings/askBeforeLeaving'
import { risingIds, rowKeys } from '@explorer-core/features/chat/lineIds'
import { communityChannel, communityIdOf } from '@explorer-core/engine/communityChannel'
import { mentionName, mentionsName } from '@explorer-core/engine/mention'
import { PREF, getPref, setPref } from '@explorer-core/lib/prefs'
import { chosenStagePreset, knownStagePresets } from '@explorer-core/engine/lobbyStage'
import { PARCEL_METERS, isGenesisSatelliteView } from '@explorer-core/features/map/atlas'
import { EDITOR_BUILD } from '@explorer-core/features/editorHost/config'
import { editorEntry } from '@explorer-core/features/editorHost/source'
import { hudActsOn, type EditorHudMode } from '@explorer-core/features/editorHost/hudMode'
import { streamHere } from '../voiceChat/streamHere'
import { receiveMapReply, setMapTransport } from '@explorer-core/features/map/mapApi'
import { setNativeQuit } from '../gate/exitApplication'
import { nearbyPlayers, travelCount } from '@explorer-core/features/map/mapPeople'
import { mapPins } from '@explorer-core/features/map/mapPins'
import { eventAnalytics } from '../events/eventFormat'
import { useEventsData, type EventsData } from '../events/useEventsData'
import { donatePlaceOf, donateSceneKey } from '@explorer-core/features/donate/place'
import type { DonatePlace } from '@explorer-core/hostContract'
import type {
  AvatarColorTarget,
  AppNotification,
  BackpackSource,
  BindingEntry,
  ChangeRealmRequest,
  ChatMessage,
  ChatReaction,
  MessageReaction,
  Community,
  DmUserState,
  ActiveCommunityVoiceChat,
  CommunityVoiceUpdateMessage,
  VoiceChatActionWire,
  VoiceChatState,
  CommunityAction,
  CommunityMemberAction,
  CommunityDetailMessage,
  CommunityInvitesMessage,
  CommunityMemberSection,
  CommunityMemberSectionMessage,
  CommunityPost,
  InvitableCommunitiesMessage,
  CommunityChannel,
  CommunityMember,
  Emote,
  BlockedUser,
  Friend,
  FriendAction,
  FriendRequest,
  GalleryMessage,
  GalleryPhoto,
  GalleryPhotoMeta,
  GalleryWriteMessage,
  GalleryWearablesMessage,
  ExternalUrlOpenedMessage,
  PlatformBanCheckedMessage,
  SatelliteTileMessage,
  PlaceMessage,
  WorldAccessMessage,
  FeatureFlagsMessage,
  SignedPlace,
  HoverAction,
  MinimapRotation,
  MinimapStyle,
  NavAction,
  NearbyMember,
  OutfitSlot,
  OutfitsMetadata,
  PageToScene,
  PermissionLevelChoice,
  PermissionRequestMessage,
  PermissionRuleLevel,
  PermissionRulesMessage,
  PermissionRuleValue,
  PermissionUsedMessage,
  WorldPasswordRequestMessage,
  ShopRequestMessage,
  ProximityTip,
  Profile,
  ProfileEdit,
  ProfileSavedMessage,
  CommunitySaveResultMessage,
  CommunityPlaceOptionsMessage,
  UpdateCommunityRequest,
  SceneLoadingState,
  Setting,
  TeleportRequest,
  Wearable
} from '@explorer-core/engine/protocol'

// Set by the wasm via boot.js __setEngineTextFocus (web) / the CEF relay (native): true while
// anything claims the keyboard: an engine-rendered text field (e.g. a scene textinput),
// press-a-key capture, or the HUD's own declared `text` focus. Engine fields live on the
// canvas, so document.activeElement can't see them.
type EngineFocusWindow = Window & { __engineTextFocus?: boolean }

const MOCK_HOLD = mockHold()

const COMMUNITY_ERROR: Record<CommunityAction, string> = {
  join: 'There was an error joining the community. Please try again.',
  requestToJoin: 'There was an error requesting to join community. Please try again.',
  cancelJoinRequest: 'There was an error cancelling join request. Please try again.',
  leave: 'There was an error leaving the community. Please try again.',
  delete: 'There was an error deleting the community. Please try again.',
  removePlace: 'There was an error deleting the community place. Please try again.',
  promote: 'There was an error adding moderator to user. Please try again.',
  demote: 'There was an error removing moderator from user. Please try again.',
  transfer: 'There was an error transfering ownership. Please try again.',
  kick: 'There was an error kicking the user. Please try again.',
  ban: 'There was an error banning the user. Please try again.',
  unban: 'There was an error unbanning the user. Please try again.',
  fetch: 'There was an error loading the community. Please try again.',
  acceptInvite: 'There was an error accepting community invitation. Please try again.',
  rejectInvite: 'There was an error rejecting community invitation. Please try again.',
  manageRequest: 'There was an error managing the user request. Please try again.',
  fetchPosts: 'There was an error fetching the community announcements. Please try again.',
  createPost: 'There was an error creating the community announcement. Please try again.',
  deletePost: 'There was an error deleting the community announcement. Please try again.',
  likePost: 'There was an error sending the like status to the community announcement. Please try again.'
}

const TOASTED_COMMUNITY_ACTIONS: ReadonlySet<CommunityAction> = new Set(['acceptInvite', 'rejectInvite', 'manageRequest', 'unban', 'fetchPosts', 'createPost', 'deletePost', 'likePost'])

export const INVITES_LOAD_ERROR: Record<CommunityInvitesMessage['failed'][number], string> = {
  invites: 'There was an error loading invites. Please try again.',
  requestsReceived: 'There was an error loading requests received. Please try again.',
  requestsSent: 'There was an error loading requests. Please try again.'
}
export const INVITE_SENT = 'Invite to Community Sent'
const INVITE_FAILED = 'Error sending invitation. Please try again.'
const INVITABLE_FAILED = "Error loading 'Invite to Community' menu option. Reopen menu to try again."
function memberProfiles(members: CommunityMember[]): Parameters<typeof seedProfiles>[0] {
  return members.map((m) => ({ address: m.address, name: m.hasClaimedName === true || m.name.includes('#') ? m.name : `${m.name}#${m.address.slice(-4)}`, picture: m.picture, claimed: m.hasClaimedName }))
}

// The engine's clock starts at 10:00 and runs at 12× (crates/visuals/src/day_night.rs start_clock).
// Fallbacks only: the engine reports the time of day while the menu is open.
const SKYBOX_START_HOURS = 10
const SKYBOX_DAY_SPEED = 12

const NEARBY_VOICE_RESTRICTION = 'Nearby voice disabled'

const SKYBOX_SETTLE_MS = 300

export const SAVE_FAILED_MESSAGE = 'There was an error updating your avatar profile. Please try again.'

export const OUTFIT_FAILED_MESSAGE = {
  save: "Couldn't save this outfit. Try again.",
  delete: "Couldn't delete this outfit. Try again.",
  deleteExtraWithoutName: "Couldn't clear the second row. Check your connection and try deleting from that row again.",
  extraSlotWithoutName: 'Outfits in the second row need a NAME you own. Delete them before changing your other outfits.'
} as const

export type GiftingQuery = Omit<GiftingQueryRequest, 'kind' | 'requestId'>

export interface CatalogQuery {
  page: number
  pageSize: number
  category?: string
  search?: string
  orderBy?: 'date' | 'rarity' | 'name'
  direction?: 'asc' | 'desc'
  collectiblesOnly?: boolean
  smartOnly?: boolean
}

export interface BackpackState {
  list: Wearable[]
  total: number
  loading: boolean
  failed: boolean
  query: (q: CatalogQuery) => void
  retry: () => void
  equipped: Wearable[]
  open: boolean
  toggle: () => void
  equip: (urns: string[]) => void
  bodyShape?: string
  saveError: string | null
  retrySave: () => void
  revertSave: () => void
  colors?: { skin?: string; hair?: string; eyes?: string }
  setColor: (target: AvatarColorTarget, hex: string) => void
  preview: (urns: string[] | null) => void
  focus: (focus: PreviewFocus) => void
  stage: (rect: { x: number; y: number; width: number; height: number } | null, framing?: PreviewStageFraming) => void
  nametag: (nametag: PreviewNametag | null) => void
  emote: (urn: string | null) => void
  rotate: (degrees: number) => void
  zoom: (zoom: number, anchor: number) => void
  scroll: (delta: number) => void
  pan: (dy: number) => void
  forceRender: string[]
  setForceRender: (categories: string[]) => void
  outfits: OutfitSlot[]
  outfitSlots: number
  warnAboutClearingExtraOutfits: boolean
  outfitsLoaded: boolean
  outfitOperation: OutfitOperation | null
  outfitEquipping: number | null
  saveOutfit: (slot: number) => void
  deleteOutfit: (slot: number) => void
  outfitError: string | null
  dismissOutfitError: () => void
  equipOutfit: (slot: number) => void
  previewOutfit: (slot: number) => void
  restoreOutfitPreview: () => void
  showOutfits: (shown: boolean) => void
  outfitHistory: OutfitHistory
  randomizeOutfit: () => void
  undoOutfit: () => void
  redoOutfit: () => void
}

export interface OutfitOperation {
  slot: number
  action: 'save' | 'delete'
}

export interface OutfitHistory {
  canUndo: boolean
  canRedo: boolean
  rolling: boolean
}

const NO_OUTFIT_HISTORY: OutfitHistory = { canUndo: false, canRedo: false, rolling: false }

export interface CreateCommunityInput {
  name: string
  description: string
  privacy: 'public' | 'private'
  discoverable: boolean
  thumbnail?: string
  placeIds: string[]
}

export type UpdateCommunityInput = Omit<UpdateCommunityRequest, 'kind'>

export type CommunitySave = { status: 'saving' } | { status: 'done'; result: CommunitySaveResultMessage }

export interface CommunityBrowse {
  search: string
  items: Community[]
  total: number
  loading: boolean
  loadingMore: boolean
  failed?: boolean
}

export const BROWSE_ERROR = 'There was an error loading Communities. Please try again.'

const NO_BROWSE: CommunityBrowse = { search: '', items: [], total: 0, loading: false, loadingMore: false }

export interface CommunityPosts {
  id: string
  posts: CommunityPost[]
  total: number
  loading: boolean
  loadingMore: boolean
  posting: boolean
  posted: number
  liking: readonly string[]
  deleting: readonly string[]
  failed?: boolean
}

export interface CommunitiesState {
  list: Community[]
  browse: CommunityBrowse
  loadBrowse: (search: string) => void
  loadMoreBrowse: () => void
  open: boolean
  toggle: () => void
  create: (input: CreateCommunityInput) => void
  remove: (id: string) => void
  deleted: string | null
  update: (input: UpdateCommunityInput) => void
  save: CommunitySave | null
  clearSave: () => void
  placeOptions: CommunityPlaceOptionsMessage | null
  loadPlaceOptions: (communityId?: string) => void
  clearPlaceOptions: () => void
  removePlace: (id: string, placeId: string) => void
  memberAction: (id: string, address: string, action: CommunityMemberAction) => void
  join: (id: string) => void
  requestToJoin: (id: string) => void
  cancelRequest: (id: string, requestId: string) => void
  leave: (id: string) => void
  error: { id: string; message: string } | null
  detail: CommunityDetailMessage | null
  loadDetail: (id: string) => void
  cards: Readonly<Record<string, Community>>
  fetch: (id: string) => void
  invites: CommunityInvitesMessage | null
  loadInvites: () => void
  pendingCount: number | null
  loadInvitesCount: () => void
  manageRequest: (id: string, requestId: string, intention: 'accepted' | 'rejected' | 'cancelled', address?: string) => void
  memberSections: Partial<Record<CommunityMemberSection, CommunityMemberSectionMessage>>
  cardOpen: (id: string | null) => void
  loadMemberSection: (id: string, section: CommunityMemberSection) => void
  invitable: InvitableCommunitiesMessage | null
  loadInvitable: (address: string) => void
  invite: (id: string, address: string) => void
  unban: (id: string, address: string) => void
  posts: CommunityPosts | null
  loadPosts: (id: string) => void
  loadMorePosts: () => void
  createPost: (id: string, content: string) => void
  deletePost: (id: string, postId: string) => void
  likePost: (id: string, postId: string, like: boolean) => void
}

export type TravelOutcome = 'sent' | 'lobby' | 'refused'

export interface MapState {
  x: number
  y: number
  open: boolean
  toggle: () => void
  teleport: (x: number, y: number) => TravelOutcome
  teleportToPlace: (x: number, y: number) => TravelOutcome
  changeRealm: (realm: string) => TravelOutcome
  home: { realm: string | null; parcel: string; pinned: boolean } | null
  canPinHome: boolean
  setHome: (realm: string, parcel: { x: number; y: number }) => void
  clearHome: () => void
}

export interface PlayerPose {
  x: number
  z: number
  yaw: number
  camYaw: number
}

export interface MinimapState {
  /** The pose stream, arriving ~20/s. Deliberately a ref rather than state: the minimap
   *  animates it from a RAF loop, and routing 20 updates/s through React state would
   *  re-render the whole HUD tree for a transform the DOM can apply directly. */
  pose: { current: PlayerPose }
  satelliteView: SatelliteView | null
  sceneTitle: string
  restrictions: string[]
  sceneBan: SceneBanScope | null
  donatePlace: DonatePlace | null
  linkRealm: string | null
  setConfig: (config: { style: MinimapStyle; rotation: MinimapRotation; visibleMeters: number }) => void
  cameraReady: boolean
  reloadScene: () => void
}

export interface PlacesState {
  open: boolean
  toggle: (source?: EventsOpenSource) => void
  close: () => void
  readSigned: (id: string) => Promise<SignedPlace | null>
  worldAccess: (world: string) => Promise<WorldAccessVerdict>
}

export type EventsOpenSource = 'shortcut' | 'start_menu' | 'sidebar'

export interface EventCommunity {
  id: string
  name: string
  thumbnail: string
}

export interface EventsState {
  open: boolean
  toggle: (source?: EventsOpenSource) => void
  close: () => void
  data: EventsData
  memberOf: EventCommunity[]
}

type ShopOpenSource = 'start_menu' | 'lobby'

export interface ShopState {
  open: boolean
  toggle: (source?: ShopOpenSource) => void
  request?: ShopRequestMessage | null
}

// Unity's minimap Night/Day footer: time of day, driven through the engine's `/time <hours> <speed>`.
/** The minimap's Night/Day footer: the time of day, and the Auto switch and slider it opens. */
export interface SkyboxState {
  open: boolean
  /** Show or hide them, leaving every panel as it is: they belong to the minimap. */
  toggle: () => void
  /** Ask the engine for the time of day while the footer shows it; returns the way to stop. */
  watch: () => () => void
  hours: number
  progressing: boolean
  sceneLocked: boolean
  setHours: (hours: number) => void
  setProgressing: (on: boolean) => void
}

export interface PhotoModeState {
  snapshot: PhotoModeSnapshot | null
  active: boolean
  capture: { seq: number; preview: string } | null
  set: (enable: boolean, source: PhotoModeSource) => void
  take: () => void
}

export interface LobbyDataState {
  warm: () => void
  communitiesLoaded: boolean
  covered: boolean
}

export interface ReelPage {
  ok: boolean
  photos: GalleryPhoto[]
  total: number
  max: number
  received?: number
}

export interface ReelWrite {
  ok: boolean
  current?: number
  max?: number
}

export interface GalleryState {
  open: boolean
  toggle: () => void
  fetchPage: (offset: number, limit: number) => Promise<ReelPage>
  metas: Record<string, GalleryPhotoMeta | null | undefined>
  loadPhoto: (id: string) => void
  loadWearables: (urns: string[]) => Promise<Wearable[] | null>
  setPublic: (id: string, isPublic: boolean) => Promise<ReelWrite>
  remove: (id: string) => Promise<ReelWrite>
}

export interface EmotesState {
  list: Emote[]
  open: boolean
  toggle: () => void
  play: (urn: string) => void
  equip: (slot: number, urn: string) => void
}

export interface NotificationsState {
  list: AppNotification[]
  unread: number
  open: boolean
  toggle: () => void
  markAllRead: () => void
}

export interface SettingsState {
  list: Setting[]
  open: boolean
  toggle: () => void
  set: (name: string, value: number) => void
  load: () => void
  refresh: () => void
}

export interface BindingsState {
  list: BindingEntry[]
  set: (bindings: BindingEntry[]) => void
  reset: () => void
  capture: () => { input: Promise<string>; cancel: () => void }
}

export interface ProfileState {
  data: Profile | null
  open: boolean
  toggle: () => void
  ownedNames: string[]
  saving: boolean
  saveError: string | null
  save: (edit: ProfileEdit) => void
  saveNameColor: (color: NonNullable<ProfileEdit['nameColor']>) => void
  requestOwnedNames: () => void
  dismissSaveError: () => void
}

export interface FriendsState {
  available: boolean
  list: Friend[]
  received: FriendRequest[]
  sent: FriendRequest[]
  blocked: string[]
  blockedUsers: BlockedUser[]
  blockedBy: string[]
  loading: boolean
  open: boolean
  toggle: () => void
  close: () => void
  /* TODO: split domain data (queries) from commands — act/toggle don't belong in "State".
   Expose commands as an imperative service/context (like the popup service), not prop-drilled. (#18) */
  /** accept/reject/cancel/delete/block/unblock a user (guest-disabled in-engine). */
  act: (op: FriendAction, address: string, message?: string) => void
  pending: ReadonlySet<string>
  mutuals: Record<string, MutualFriend[]>
  loadMutuals: (address: string) => void
}

export interface MutualFriend {
  address: string
  name: string
  picture?: string
}

export type PermissionRules = Omit<PermissionRulesMessage, 'kind'>

export type VisitAnswer = Omit<PermissionUsedMessage, 'kind'>

export interface TriggeredPermission {
  ty: string
  allowed: boolean
}

export interface PermissionSubject {
  ty: string
  sceneName: string
  scene: string
  realm: string
  scope: 'visit' | 'scene' | 'realm' | 'global'
  value: PermissionRuleValue
}

export interface PermissionsState {
  pending: PermissionRequestMessage[]
  visit: VisitAnswer[]
  triggered: TriggeredPermission[]
  inForce: string[]
  scene: string | undefined
  unseenDenied: number
  markSeen: () => void
  rules: PermissionRules | null
  loadRules: () => void
  setRule: (subject: PermissionSubject, allow: boolean, level: PermissionRuleLevel) => void
  clearRule: (subject: PermissionSubject) => void
  resetDefaults: () => void
  resolve: (id: number, allow: boolean, level: PermissionLevelChoice) => void
}

export interface WorldPasswordState {
  pending: WorldPasswordRequestMessage | null
  resolve: (password: string | null) => void
}

export interface SessionHost {
  purchaseSceneItem?: PurchaseSceneItem
}

export interface PortablesState {
  list: PortableInfo[]
  stop: (hash: string) => void
  restart: (urn: string) => void
}

export type ChatLine = ChatMessage & {
  id: number
  ts: number
  reactions?: MessageReaction[]
}

export function applyReaction(reactions: MessageReaction[], reaction: Pick<ChatReaction, 'emoji' | 'from' | 'remove'>): MessageReaction[] {
  const from = reaction.from.toLowerCase()
  const i = reactions.findIndex((r) => r.emoji === reaction.emoji)
  if (reaction.remove) {
    if (i < 0 || !reactions[i].from.includes(from)) return reactions
    const rest = reactions[i].from.filter((f) => f !== from)
    return rest.length > 0 ? reactions.map((r, j) => (j === i ? { ...r, from: rest } : r)) : reactions.filter((_, j) => j !== i)
  }
  if (i < 0) return [...reactions, { emoji: reaction.emoji, from: [from] }]
  if (reactions[i].from.includes(from)) return reactions
  return reactions.map((r, j) => (j === i ? { ...r, from: [...r.from, from] } : r))
}

export interface Conversation {
  address: string
  unread: number
  state: DmUserState | null
  online: boolean
}

export interface CommunityConversation {
  id: string
  key: string
  name: string
  thumbnail: string
  role: string
  unread: number
  mention: boolean
  members: CommunityMember[] | null
  online: number
  state: DmUserState | null
}

export function channelKey(channel: string): string {
  return channel === 'Nearby' ? channel : channel.toLowerCase()
}

export function isDmChannel(channel: string): boolean {
  return /^0x[0-9a-f]{40}$/i.test(channel)
}

function communityConversation(c: CommunityChannel): CommunityConversation {
  return { id: c.id, key: communityChannel(c.id), name: c.name, thumbnail: c.thumbnail, role: c.role, unread: 0, mention: false, members: null, online: 0, state: null }
}

function dedupeMembers(members: CommunityMember[]): CommunityMember[] {
  const byAddress = new Map(members.map((m) => [m.address.toLowerCase(), m]))
  return [...byAddress.values()]
}

function readAccountList(key: string, account: string): string[] {
  try {
    const parsed: unknown = JSON.parse(getPref(key) ?? '{}')
    const list = parsed != null && typeof parsed === 'object' ? (parsed as Record<string, unknown>)[account] : undefined
    return Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}
function writeAccountList(key: string, account: string, ids: string[]): void {
  let all: Record<string, unknown> = {}
  try {
    const parsed: unknown = JSON.parse(getPref(key) ?? '{}')
    if (parsed != null && typeof parsed === 'object') all = parsed as Record<string, unknown>
  } catch {}
  setPref(key, JSON.stringify({ ...all, [account]: ids }))
}

export interface ChatState {
  messages: ChatLine[]
  send: (text: string) => void
  playSound: (sound: UiSound) => void
  react: (messageId: string, emoji: string, remove: boolean, participated?: boolean) => void
  sendReaction: (emoji: string) => void
  onReaction: (listener: (reaction: SituationalReaction) => void) => () => void
  nearby: ChatLine[]
  bubbleText: (sender: string, messageId: string, message: string) => void
  channel: string
  select: (channel: string) => void
  conversations: Conversation[]
  openConversation: (address: string) => void
  closeConversation: (address: string) => void
  deleteHistory: (address: string) => void
  communities: CommunityConversation[]
  openCommunity: (community: CommunityChannel) => void
  closeCommunity: (id: string) => void
  open: boolean
  toggle: () => void
  members: NearbyMember[]
  speaking: ReadonlySet<string>
  mention: (name: string) => void
  pendingMention: string | null
  consumeMention: () => void
  unread: number
  setActive: (active: boolean) => void
  nearbyUnread: number
  focusTick: number
  requestFocus: () => void
}

const MAX_CHAT_LINES = 200
const GOTO_CANCELED = '🔴 Error: The operation was canceled!'
export const NOTIFICATIONS_KEPT = 50
// The least time between two plays of one repeating sound, an incoming line's, the chat input's or
// a slider's step: lines of a conversation, typed characters and steps of a drag each sound, and a
// flood of lines, a held key or a fast drag does not restart the clip faster than it can be heard.
const SOUND_FLOOR_MS = 100
/** The sounds the page plays that repeat faster than they can be heard. A control's highlight is
 *  not one: the pointer crossing a row of buttons sounds each of them. */
const REPEATING_SOUNDS: ReadonlySet<UiSound> = new Set(['chatInput', 'sliderStep'])

function soundDue(playedAt: Map<UiSound, number>, sound: UiSound): boolean {
  const now = Date.now()
  if (now - (playedAt.get(sound) ?? -Infinity) < SOUND_FLOOR_MS) return false
  playedAt.set(sound, now)
  return true
}

// Render-settle: after a scene first reports loaded, hold the loader at least this long for the
// engine to render the first frame (so the world isn't revealed as black models), and at most this
// long so a stuck/absent render probe never traps the loader. The cap is deliberately short: the
// `renderBusy` probe is best-effort (the engine build may not even expose `#shader-compiling`), so a
// long cap turned a missed probe into a multi-second frozen-looking hold with the engine idle.
const MIN_REVEAL_MS = 300
const MAX_REVEAL_MS = 1500
// While loading, the engine streams scenes and `visible` can briefly drop between one finishing
// and the next starting. Revealing the world in that gap flashes the HUD (chat + sidebar) in and
// out, so we only drop the loader once loading has been stably clear for this long.
const REVEAL_DEBOUNCE_MS = 600
// The longest the Backpack's preview stays shut waiting for the engine's avatarPreviewReady: a bridge
// that never sends it must not hide the preview for good.
const AVATAR_PREVIEW_READY_TIMEOUT_MS = 3000
const MINIMAP_CAMERA_READY_TIMEOUT_MS = 3000

function useFallbackTimer(ms: number): { start: (fire: () => void) => void; clear: () => void } {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const control = useMemo(() => {
    const clear = (): void => {
      if (timer.current != null) clearTimeout(timer.current)
      timer.current = null
    }
    const start = (fire: () => void): void => {
      clear()
      timer.current = setTimeout(() => {
        timer.current = null
        fire()
      }, ms)
    }
    return { start, clear }
  }, [ms])
  useEffect(() => control.clear, [control])
  return control
}

const VERIFY_TIMEOUT_MS = 15_000
// The longest Verifying waits for the bridge scene to answer before its own clock starts anyway:
// the bridge's ready timeout (30 s) plus VERIFY_TIMEOUT_MS. A bridge that never answers and is never
// reported unreachable (an engine run that ended on its own) still ends the wait.
const VERIFY_BRIDGE_WAIT_MS = 45_000
const EMAIL_SUCCESS_MS = 600
export const VERIFY_TIMED_OUT = 'verifying timed out'
const AUTH_PROFILE_WAIT_MS = 30_000
export const BRIDGE_CALL_TIMEOUT_MS = 30_000
export const WORLD_ACCESS_TIMEOUT_MS = 8_000
export const SIGNING_IN_PICK = 'Still signing in. Try again in a moment.'
// camera-reel-service deletes the photo and its thumbnail from S3 in turn, up to 15 s each.
export const GALLERY_DELETE_TIMEOUT_MS = 60_000

type BridgeReply = GalleryMessage | GalleryWriteMessage | GalleryWearablesMessage | ExternalUrlOpenedMessage | SatelliteTileMessage | PlaceMessage | WorldAccessMessage | GiftingPageMessage | PlatformBanCheckedMessage | FeatureFlagsMessage

export type LoginStatus =
  | 'loading'
  | 'sign-in-or-guest'
  | 'reuse-login-or-new'

export type SessionPhase = 'login' | 'welcome' | 'lobby' | 'picking' | 'entering' | 'world'

export type Destination =
  | { kind: 'parcel'; x: number; y: number }
  | { kind: 'world'; realm: string; position?: string }
  | null

export type GuestPick = NewAccountPick

export interface LoginFlow {
  status: LoginStatus
  account: string | null
  authenticated: boolean
  signedInAs: LoginType | null
  busy: boolean
  error: string | null
  engineReady: boolean
  avatarLoaded: boolean
  loadProgress: number
  loadStep: string | null
  startWithAccount: (method?: LoginMethod, options?: { afterEmailVerification?: true }) => void
  authPending: boolean
  held?: boolean
  authCode: string | null
  cancelLogin: () => void
  cancelSignIn: () => void
  exploreAsGuest: () => void
  acceptQueued: boolean
  emailAvailable: boolean
  sendEmailCode: (email: string) => Promise<void>
  verifyEmailCode: (email: string, code: string, signal?: AbortSignal) => Promise<void>
  emailQueued: boolean
}

export interface WelcomeFlow {
  terms: boolean
  newProfile: boolean
  pending: boolean
  saving: boolean
  error: string | null
  showLook: (look: number, avatar: AvatarLook) => void
  accept: (name?: string, newsletter?: boolean) => void
  email: string | null
  openLegal: (doc: 'terms' | 'privacy') => void
}

export interface EditorHostState {
  mode: EditorHudMode
  setMode: (mode: EditorHudMode) => void
}

export interface VoiceChatSession {
  state: VoiceChatState | null
  active: ActiveCommunityVoiceChat[]
  activeLoaded: boolean
  scene: ActiveCommunityVoiceChat | null
  guest: boolean
  act: (action: VoiceChatActionWire) => void
}

type VoiceChatEventListener = (event: CommunityVoiceUpdateMessage) => void
const voiceChatListeners = new Set<VoiceChatEventListener>()
export function onVoiceChatEvent(listener: VoiceChatEventListener): () => void {
  voiceChatListeners.add(listener)
  return () => voiceChatListeners.delete(listener)
}
function emitVoiceChatEvent(event: CommunityVoiceUpdateMessage): void {
  for (const listener of voiceChatListeners) listener(event)
}

export interface EngineSession {
  phase: SessionPhase
  playSound: (sound: UiSound) => void
  playerReady: boolean
  lobbyStageReady: boolean
  signinStageReady: boolean
  turnLobbyAvatar: (degrees: number) => void
  lobbyPage: { open: boolean; toggle: () => void; travel: (dest: Destination) => boolean }
  lobbyData: LobbyDataState
  avatarPreviewRect: { x: number; y: number; width: number; height: number } | null
  avatarPreviewReady: boolean
  passportPreview: {
    send: (msg: PassportPreviewMessage) => void
    state: { id: number; state: 'ready' | 'failed' } | null
  }
  homeScene: () => { realm: string | null; parcel: string; pinned: boolean } | null
  pickDestination: (dest: Destination) => boolean
  login: LoginFlow
  welcome: WelcomeFlow
  sceneLoading: SceneLoadingState | null
  connectivity: ReturnType<typeof useConnectivity>
  loadingProgress: number
  loadingAdvances: number
  travelError: string | null
  dismissTravelError: () => void
  platformBan: {
    notice: PlatformBanNotice | null
    travelRefused: boolean
    dismissTravelRefused: () => void
    confirmed: boolean
    recheck: () => Promise<void>
  }
  travellingTo: string | null
  loadingTips: LoadingTipAudiences | null
  fatalError: FatalError | null
  reload: () => void
  dismissFatal: () => void
  hover: HoverAction[]
  cursorLocked: boolean
  proximity: ProximityTip[]
  chat: ChatState
  friends: FriendsState
  settings: SettingsState
  bindings: BindingsState
  profile: ProfileState
  notifications: NotificationsState
  runDebugCommand: (line: string) => Promise<string>
  skybox: SkyboxState
  emotes: EmotesState
  backpack: BackpackState
  queryGifting: (q: GiftingQuery) => Promise<GiftingPageMessage>
  communities: CommunitiesState
  map: MapState
  minimap: MinimapState
  places: PlacesState
  events: EventsState
  shop: ShopState
  gallery: GalleryState
  photoMode: PhotoModeState
  create: { open: boolean; toggle: () => void; show: (open: boolean) => void }
  permissions: PermissionsState
  worldPassword: WorldPasswordState
  portables: PortablesState
  editor: EditorHostState
  mic: {
    enabled: boolean
    available: boolean
    sceneBlocked: boolean
    refusals: number
    keyHeld: boolean
    toggle: () => void
  }
  nearbyMutes: { muted: ReadonlySet<string>; set: (address: string, muted: boolean) => void }
  voiceChat: VoiceChatSession
  nav: (action: NavAction, options?: { preAuth?: true }) => void
  /** `offered` lists the LOBBY_STAGE_PRESETS ids this session offers, the default one first, as the
   *  system scene last said (remembered from the session before until it says); empty when it never has.
   *  `preset` is the one on show: the stored choice while it is offered, else the default; null
   *  while nothing is known to be offered. `set` stores a choice; `idleEmotes` applies to the lobby
   *  page alone. */
  lobbyStage: { preset: string | null; offered: readonly string[]; set: (options: { preset?: string; idleEmotes?: boolean }) => void }
  /** Open an `https:` url in the user's browser through the engine; resolves whether it opened. */
  openExternalUrl: (url: string) => Promise<boolean>
  fetchSatelliteTile: (path: string) => Promise<string | null>
  setEngineViewport: (
    region: EngineViewportRegion,
    rect: { x: number; y: number; width: number; height: number } | null,
    dpr?: number,
    focus?: { x: number; y: number; width: number; height: number },
    clip?: { x: number; y: number; width: number; height: number }
  ) => void
  setInteractableArea: (area: InteractableArea) => void
  logout: () => void
  menuOpen: boolean
  hudHidden: boolean
  closeAllPanels: () => void
}

export function photoTime(dateTime: string): number {
  if (/^\d+$/.test(dateTime)) {
    const n = Number(dateTime)
    return n < 1e12 ? n * 1000 : n
  }
  const t = Date.parse(dateTime)
  return Number.isNaN(t) ? 0 : t
}

function hudDestinationOf(destination: HudLoginRequest['destination']): Destination {
  if (destination == null) return null
  const [x, y] = (destination.position ?? '').split(',').map((n) => parseInt(n.trim(), 10))
  const hasPosition = Number.isFinite(x) && Number.isFinite(y)
  if (destination.realm != null) return { kind: 'world', realm: destination.realm, position: hasPosition ? `${x},${y}` : undefined }
  return hasPosition ? { kind: 'parcel', x, y } : null
}

function initialMessages(): ChatLine[] {
  return [{ sender: '', message: 'Type /help for available commands.', channel: 'Nearby', messageId: '', id: -1, ts: Date.now() }]
}

export function useEngineSession(createDriver: () => LoginDriver, host: SessionHost = {}): EngineSession {
  const driverRef = useRef<LoginDriver | null>(null)
  const hostRef = useRef(host)
  hostRef.current = host
  const lastItemPurchase = useRef<number | null>(null)
  const [status, setStatus] = useState<LoginStatus>('loading')
  const [stored, setStored] = useState<StoredLogin | null>(null)
  const pendingLoginType = useRef<LoginType | 'stored' | null>(null)
  const pendingFreshLogin = useRef(false)
  const authReturn = useRef(returnedFromAuth)
  const resolvedLogin = useRef<{ cached: boolean; method: string } | null>(null)
  const onboardingReported = useRef(false)
  const browserVerificationReported = useRef<boolean | null>(null)
  const reportLogin = useCallback((login: { cached: boolean; method: string }, newProfile?: boolean) => {
    track(login.cached ? 'logged_in_cached' : 'logged_in', {
      method: login.method,
      ...(newProfile !== undefined && { is_new_account: newProfile })
    })
  }, [])
  const resolveLogin = useCallback((login: { cached: boolean; method: string }, expectWelcome: boolean) => {
    track(login.cached ? 'profile_fetching_cached' : 'profile_fetching')
    track('auth_completed', { is_cached: login.cached })
    if (expectWelcome) resolvedLogin.current = login
    else reportLogin(login)
  }, [reportLogin])
  const lastLoginType = useRef<LoginType | null>(null)
  const [signedInAs, setSignedInAs] = useState<LoginType | null>(null)
  const [acceptedLogin, setAcceptedLogin] = useState<{ address: string | null } | null>(null)
  const authenticated = acceptedLogin != null
  const termsOk = useRef(false)
  const inWorldReported = useRef(false)
  const storedRef = useRef<StoredLogin | null>(null)
  storedRef.current = stored
  const welcomeRef = useRef<{ terms: boolean; newProfile: boolean } | null>(null)
  const guestPick = useRef<GuestPick | null>(null)
  const [queuedGuest, setQueuedGuest] = useState(false)
  const [queuedEmail, setQueuedEmail] = useState<AuthIdentity | null>(null)
  const [signInEmail, setSignInEmail] = useState<string | null>(null)
  const [prevUserId, setPrevUserId] = useState<string | null>(null)
  const account = prevUserId ?? (stored ? rootAddress(stored.identity) : null)
  const accountAddress = status === 'reuse-login-or-new' && account != null ? account : undefined
  const accountProfile = useStoredProfile(accountAddress, returnedFromAuth ? AUTH_PROFILE_WAIT_MS : 0)
  const accountChecking = accountAddress != null && !accountProfile.settled
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  busyRef.current = busy
  const [error, setError] = useState<string | null>(null)
  const [engineReady, setEngineReady] = useState(false)
  const [bridgeAnswered, setBridgeAnswered] = useState(false)
  const [avatarLoaded, setAvatarLoaded] = useState(false)
  const [loadProgress, setLoadProgress] = useState(0)
  const [loadStep, setLoadStep] = useState<string | null>(null)
  const [fatalError, setFatalError] = useState<FatalError | null>(() => {
    const sim = new URLSearchParams(location.search).get('simerror')
    if (sim == null) return null
    if (sim === 'realm') return { message: 'The world "noexiste.dcl.eth" doesn\'t exist. (simulated)', source: 'realm' }
    return {
      message: "panicked at crates/dcl_wasm/src/inner/mod.rs:41:9:\ncan't init wasm queue\n\n(simulated)",
      source: sim === 'launch' ? 'launch' : 'runtime'
    }
  })

  const [submitted, setSubmitted] = useState(false)
  const submittedRef = useRef(false)
  submittedRef.current = submitted
  const fatalErrorRef = useRef<FatalError | null>(null)
  fatalErrorRef.current = fatalError
  const [destinationPicked, setDestinationPicked] = useState(false)
  const [lobby, setLobby] = useState(false)
  const lobbyRef = useRef(false)
  const [lobbyStageReady, setLobbyStageReady] = useState(false)
  // What the engine last offered, remembered across sessions for the stand-in drawn before it answers.
  const [lobbyStageOffered, setLobbyStageOffered] = useState<string[]>(() => {
    try {
      return knownStagePresets(JSON.parse(getPref(PREF.lobbyStageOffered) ?? '[]'))
    } catch {
      return []
    }
  })
  const [communitiesLoaded, setCommunitiesLoaded] = useState(false)
  const [signinStageReady, setSigninStageReady] = useState(false)
  const [avatarPreviewReady, setAvatarPreviewReady] = useState(false)
  const previewOpen = useRef(false)
  const previewReadyFallback = useFallbackTimer(AVATAR_PREVIEW_READY_TIMEOUT_MS)
  const [minimapCameraReady, setMinimapCameraReady] = useState(false)
  const minimapCamera = useRef({ rect: false, style: false, expected: false })
  const minimapReadyFallback = useFallbackTimer(MINIMAP_CAMERA_READY_TIMEOUT_MS)
  const expectMinimapCamera = useCallback(
    (change: { rect?: boolean; style?: boolean }) => {
      const camera = minimapCamera.current
      Object.assign(camera, change)
      const expected = camera.rect && camera.style
      if (expected === camera.expected) return
      camera.expected = expected
      setMinimapCameraReady(false)
      if (!expected) return minimapReadyFallback.clear()
      minimapReadyFallback.start(() => {
        if (minimapCamera.current.expected) setMinimapCameraReady(true)
      })
    },
    [minimapReadyFallback]
  )
  lobbyRef.current = lobby
  const [welcome, setWelcome] = useState<{ terms: boolean; newProfile: boolean } | null>(null)
  const [welcomePending, setWelcomePending] = useState(false)
  const [welcomeSaving, setWelcomeSaving] = useState(false)
  const [welcomeError, setWelcomeError] = useState<string | null>(null)
  const welcomeLink = useRef<Destination>(null)
  const heldDest = useRef<Destination | undefined>(undefined)
  const launchedRef = useRef(false)
  const visitedTitle = useRef('')
  const pendingLogin = useRef<((driver: LoginDriver) => Promise<string | void>) | null>(null)
  const signOuts = useRef(0)
  const askWelcome = useCallback((driver: LoginDriver): void => {
    driver.send({ kind: 'getWelcome', ask: signOuts.current })
  }, [])
  const hudLoginPending = useRef<{ resolve: (reply: HudLoginReply) => void; reject: (error: Error) => void; login: StoredLogin; landed: boolean; welcomeAwaited: boolean } | null>(null)
  const hudDestination = useRef<Destination>(null)
  const hudStored = useRef<{ replaced: StoredLogin | null; landed: boolean } | null>(null)
  const restoreHudSignIn = useCallback((): void => {
    const owned = hudStored.current
    if (owned == null || owned.landed) return
    hudStored.current = null
    setStored(owned.replaced)
    storedRef.current = owned.replaced
  }, [])
  const [hudLoginTick, setHudLoginTick] = useState(0)
  const settleHudLogin = useCallback((outcome: HudLoginReply | Error): void => {
    const pending = hudLoginPending.current
    hudLoginPending.current = null
    hudDestination.current = null
    if (pending == null) return
    if (outcome instanceof Error) pending.reject(outcome)
    else pending.resolve(outcome)
  }, [])
  const [auth, setAuth] = useState<{ code: string | null } | null>(null)
  const authAttempt = useRef(0)
  const bootPollStop = useRef(false)
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Native parcel pick: the engine can only teleport an existing player (there's no boot-at-position
  // when the engine is already running), so the pick is held until playerReady — or sent at once if
  // the player already spawned (see the no-launch pick path).
  const pendingParcel = useRef<{ x: number; y: number } | null>(null)
  const travelSeq = useRef(0)
  const [travellingTo, setTravellingTo] = useState<string | null>(null)
  const gotoReplies = useRef(new Map<number, { ok: string; failed: (reason: string) => string }>())
  const gotoTeleportSeq = useRef(0)
  const gotoSeq = useRef(0)
  const pushSystemMessageRef = useRef<(message: string) => void>(() => undefined)
  const [travelError, setTravelError] = useState<string | null>(null)
  const [platformBan, setPlatformBan] = useState<PlatformBanNotice | null>(null)
  const [sceneBan, setSceneBan] = useState<SceneBanScope | null>(null)
  const [banRefusedTravel, setBanRefusedTravel] = useState(false)
  const [banConfirmed, setBanConfirmed] = useState(false)
  const platformBanRef = useRef(platformBan)
  platformBanRef.current = platformBan
  const banRecheckPending = useRef<number | null>(null)
  const [editorMode, setEditorModeState] = useState<EditorHudMode>('off')
  const [playerReady, setPlayerReady] = useState(false)
  const playerReadyRef = useRef(false)
  const [sceneLoading, setSceneLoading] = useState<SceneLoadingState | null>(null)
  const [hover, setHover] = useState<HoverAction[]>([])
  const [proximity, setProximity] = useState<ProximityTip[]>([])
  const [cursorLocked, setCursorLocked] = useState(false)
  const [messages, setMessages] = useState<ChatLine[]>(initialMessages)
  const [channel, setChannel] = useState('Nearby')
  const channelRef = useRef(channel)
  channelRef.current = channel
  const [conversations, setConversations] = useState<Conversation[]>([])
  const openTabsRef = useRef<Set<string>>(new Set())
  const [dmLines, setDmLines] = useState<Record<string, ChatLine[]>>({})
  const [nearbyReactions, setNearbyReactions] = useState<Record<string, MessageReaction[]>>({})
  const nearbyIdsRef = useRef<Set<string>>(new Set())
  const reactionListeners = useRef(new Set<(reaction: SituationalReaction) => void>())
  const [communityConvos, setCommunityConvos] = useState<CommunityConversation[]>([])
  const communityConvosRef = useRef<CommunityConversation[]>([])
  communityConvosRef.current = communityConvos
  const [closedCommunities, setClosedCommunities] = useState<ReadonlySet<string>>(() => new Set())
  const closedCommunitiesRef = useRef<ReadonlySet<string>>(closedCommunities)
  closedCommunitiesRef.current = closedCommunities
  const [members, setMembers] = useState<NearbyMember[]>([])
  const [speaking, setSpeaking] = useState<ReadonlySet<string>>(() => new Set())
  const [nearbyMuted, setNearbyMuted] = useState<ReadonlySet<string>>(() => new Set())
  const nearbyMutedRef = useRef<ReadonlySet<string>>(nearbyMuted)
  const applyNearbyMuted = useCallback((next: ReadonlySet<string>) => {
    nearbyMutedRef.current = next
    setNearbyMuted(next)
  }, [])
  const cursorLockedRef = useRef(false)
  const [chatOpen, setChatOpen] = useState(true)
  const [chatUnread, setChatUnread] = useState(0)
  const [nearbyUnread, setNearbyUnread] = useState(0)
  const [chatFocusTick, setChatFocusTick] = useState(0)
  const chatOpenRef = useRef(chatOpen)
  chatOpenRef.current = chatOpen
  const chatActiveRef = useRef(false)
  const chatCoveredRef = useRef(false)
  const showUiRef = useRef<() => void>(() => {})
  const requestFocusChat = useCallback(() => {
    if (chatCoveredRef.current || hasOpenPopup()) return
    // Release the browser pointer lock so the mouse stops driving the camera and you can type. On web
    // camera-look IS the pointer lock; exiting it here (the always-firing focus path) reliably releases
    // it, and the engine self-heals — update_pointer_lock drops camera-look on
    // `!document.pointerLockElement`. No-op on native (no DOM pointer lock; the engine frees its own OS
    // cursor grab from the Chat action).
    document.exitPointerLock?.()
    showUiRef.current()
    setFriendsOpen(false)
    setChatOpen(true)
    setChatFocusTick((t) => t + 1)
  }, [])
  const [pendingMention, setPendingMention] = useState<string | null>(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const [uiHidden, setUiHiddenState] = useState<UiHidden>('none')
  const uiHiddenRef = useRef<UiHidden>('none')
  const [friendsData, setFriendsData] = useState<{
    available: boolean
    friends: Friend[]
    received: FriendRequest[]
    sent: FriendRequest[]
    blocked: string[]
    blockedUsers: BlockedUser[]
    blockedBy: string[]
    loading: boolean
  }>({ available: false, friends: [], received: [], sent: [], blocked: [], blockedUsers: [], blockedBy: [], loading: false })
  const [friendsOpen, setFriendsOpen] = useState(false)
  const [friendPending, setFriendPending] = useState<ReadonlySet<string>>(new Set())
  const trackedFriendActions = useRef(new Set<string>())
  const [mutualFriends, setMutualFriends] = useState<Record<string, MutualFriend[]>>({})
  const [settings, setSettings] = useState<Setting[]>([])
  const settingsRef = useRef(settings)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const { bindings } = useBindingsSnapshot()
  const systemActionRef = useRef<(action: string, pressed: boolean, heldByHud?: boolean) => void>(() => {})
  // The active press-a-key capture. Only the newest matters: the engine has no capture
  // cancel (a stale request resolves on the NEXT input), so anything but the active id is
  // dropped when an inputCaptured message lands.
  const captureRef = useRef<{ id: string; resolve: (input: string) => void } | null>(null)
  const captureSeq = useRef(0)
  const [profile, setProfile] = useState<Profile | null>(null)
  const meRef = useRef<Profile | null>(null)
  meRef.current = profile
  const [profileOpen, setProfileOpen] = useState(false)
  const [ownedNames, setOwnedNames] = useState<string[]>([])
  const [ownedNamesKnown, setOwnedNamesKnown] = useState(false)
  const [profileSaving, setProfileSaving] = useState(false)
  const [profileSaveError, setProfileSaveError] = useState<string | null>(null)
  // One submit per Passport form. A second form or color edit can be coalesced while the first
  // waits for its engine reply. Backpack and Welcome send their own updates independently.
  const profileSubmit = useRef<{ address: string; quiet: boolean; requestId: number; nameBefore?: string } | null>(null)
  const confirmedProfile = useRef<Profile | null>(null)
  const queuedProfileEditRef = useRef<{ edit: ProfileEdit; quiet: boolean } | null>(null)
  const startProfileSaveRef = useRef<(edit: ProfileEdit, quiet: boolean, address?: string) => void>(() => undefined)
  const profileRef = useRef(profile)
  profileRef.current = profile
  const ownedNamesRef = useRef(ownedNames)
  ownedNamesRef.current = ownedNames
  const [notifications, setNotifications] = useState<AppNotification[]>([])
  const notificationsRef = useRef(notifications)
  notificationsRef.current = notifications
  const [notificationsOpen, setNotificationsOpen] = useState(false)
  const [skyboxOpen, setSkyboxOpen] = useState(false)
  const [skyboxHours, setSkyboxHoursState] = useState(SKYBOX_START_HOURS)
  const [skyboxProgressing, setSkyboxProgressingState] = useState(true)
  const [skyboxSceneLocked, setSkyboxSceneLocked] = useState(false)
  const [emotes, setEmotes] = useState<Emote[]>([])
  const [emotesOpen, setEmotesOpen] = useState(false)
  const [mic, setMic] = useState({ enabled: false, available: false, sceneBlocked: false, refusals: 0, keyHeld: false })
  const [voiceChatState, setVoiceChatState] = useState<VoiceChatState | null>(null)
  const [activeVoiceChats, setActiveVoiceChats] = useState<ActiveCommunityVoiceChat[]>([])
  const [activeVoiceChatsLoaded, setActiveVoiceChatsLoaded] = useState(false)
  const [scenePlace, setScenePlace] = useState<{ parcel: string; realm: string } | null>(null)
  const [catalogItems, setCatalogItems] = useState<Wearable[]>([])
  const [catalogTotal, setCatalogTotal] = useState(0)
  const [catalogLoading, setCatalogLoading] = useState(false)
  const [catalogFailed, setCatalogFailed] = useState(false)
  const catalogReqId = useRef(0)
  const lastCatalogQuery = useRef<CatalogQuery | null>(null)
  const [equippedWearables, setEquippedWearables] = useState<Wearable[]>([])
  const [bodyShape, setBodyShape] = useState<string | undefined>(undefined)
  const [forceRender, setForceRenderState] = useState<string[]>([])
  const [saveError, setSaveError] = useState<string | null>(null)
  const [avatarColors, setAvatarColors] = useState<{ skin?: string; hair?: string; eyes?: string } | undefined>(undefined)
  const catalogItemsRef = useRef<Wearable[]>([])
  useEffect(() => { catalogItemsRef.current = catalogItems }, [catalogItems])
  const [outfits, setOutfits] = useState<OutfitsMetadata>({ outfits: [], namesForExtraSlots: [] })
  const [outfitsLoaded, setOutfitsLoaded] = useState(false)
  const [outfitFailure, setOutfitFailure] = useState<{ action: 'save' | 'delete'; slot: number } | null>(null)
  const [outfitOperation, setOutfitOperation] = useState<OutfitOperation | null>(null)
  const [outfitEquipping, setOutfitEquipping] = useState<number | null>(null)
  const [outfitHistory, setOutfitHistory] = useState<OutfitHistory>(NO_OUTFIT_HISTORY)
  const [backpackOpen, setBackpackOpen] = useState(false)
  const backpackSource = useRef<BackpackSource>('explore')
  const [communities, setCommunities] = useState<Community[]>([])
  const [communityCards, setCommunityCards] = useState<Record<string, Community>>({})
  const [communityBrowse, setCommunityBrowse] = useState<CommunityBrowse>(NO_BROWSE)
  const communityBrowseRef = useRef<CommunityBrowse>(NO_BROWSE)
  const communityBrowsePage = useRef(0)
  const communityBrowseWanted = useRef<{ search: string; page: number } | null>(null)
  const updateCommunityBrowse = useCallback((next: (prev: CommunityBrowse) => CommunityBrowse) => {
    communityBrowseRef.current = next(communityBrowseRef.current)
    setCommunityBrowse(communityBrowseRef.current)
  }, [])
  const [communityPosts, setCommunityPosts] = useState<CommunityPosts | null>(null)
  const communityPostsRef = useRef<CommunityPosts | null>(null)
  const communityPostsPage = useRef(0)
  const updateCommunityPosts = useCallback((next: (prev: CommunityPosts | null) => CommunityPosts | null) => {
    communityPostsRef.current = next(communityPostsRef.current)
    setCommunityPosts(communityPostsRef.current)
  }, [])
  const [communitiesOpen, setCommunitiesOpen] = useState(false)
  const communitiesOpenRef = useRef(false)
  communitiesOpenRef.current = communitiesOpen
  const [communityDetail, setCommunityDetail] = useState<CommunityDetailMessage | null>(null)
  const [communityError, setCommunityError] = useState<{ id: string; message: string } | null>(null)
  const [communitySave, setCommunitySave] = useState<CommunitySave | null>(null)
  const [deletedCommunity, setDeletedCommunity] = useState<string | null>(null)
  const [communityPlaceOptions, setCommunityPlaceOptions] = useState<CommunityPlaceOptionsMessage | null>(null)
  const placeOptionsWanted = useRef<string | null>(null)
  const detailWanted = useRef<string | null>(null)
  const [communityInvites, setCommunityInvites] = useState<CommunityInvitesMessage | null>(null)
  const communityInvitesRef = useRef<CommunityInvitesMessage | null>(null)
  communityInvitesRef.current = communityInvites
  const [pendingCount, setPendingCount] = useState<number | null>(null)
  const [memberSections, setMemberSections] = useState<Partial<Record<CommunityMemberSection, CommunityMemberSectionMessage>>>({})
  const [invitable, setInvitable] = useState<InvitableCommunitiesMessage | null>(null)
  const invitableWanted = useRef<string | null>(null)
  const answering = useRef(new Set<string>())
  const openCard = useRef<string | null>(null)
  const communitySaveInFlight = useRef(false)
  // Pictures the user saved by editing, by community id. The picture's URL does not change on
  // update, so the browser and the CDN keep showing the old one; as unity-explorer replaces its
  // image cache, the HUD shows the saved picture for the rest of the session.
  const savedCommunityPictures = useRef<Record<string, string>>({})
  const pendingCommunityPicture = useRef<{ id: string; picture: string } | null>(null)
  const withSavedPicture = useCallback(<T extends { id: string; thumbnail?: string }>(c: T): T => {
    const picture = savedCommunityPictures.current[c.id]
    return picture != null ? { ...c, thumbnail: picture } : c
  }, [])
  const showSavedPicture = useCallback((id: string, picture: string) => {
    savedCommunityPictures.current = { ...savedCommunityPictures.current, [id]: picture }
    const swap = <T extends { id: string; thumbnail?: string }>(c: T): T => (c.id === id ? { ...c, thumbnail: picture } : c)
    setCommunities((prev) => prev.map(swap))
    setCommunityCards((prev) => (prev[id] != null ? { ...prev, [id]: swap(prev[id]) } : prev))
    updateCommunityBrowse((prev) => ({ ...prev, items: prev.items.map(swap) }))
    setCommunityConvos((prev) => prev.map(swap))
  }, [updateCommunityBrowse])
  const [mapParcel, setMapParcel] = useState({ x: 0, y: 0 })
  const [mapOpen, setMapOpen] = useState(false)
  const poseRef = useRef<PlayerPose>({ x: 0, z: 0, yaw: 0, camYaw: 0 })
  const [satelliteView, setSatelliteView] = useState<SatelliteView | null>(null)
  const [sceneTitle, setSceneTitle] = useState('')
  const [donatePlaceKey, setDonatePlaceKey] = useState<string | null>(null)
  const [linkRealm, setLinkRealm] = useState<string | null>(null)
  const [realmName, setRealmName] = useState<string | null>(null)
  const [arrivedRealm, setArrivedRealm] = useState<string | null>(null)
  const donateSceneRef = useRef<string | null>(null)
  const [placesOpen, setPlacesOpen] = useState(false)
  const [lobbyOpen, setLobbyOpen] = useState(false)
  const [home, setHome] = useState<{ realm: string | null; parcel: string; pinned: boolean } | null>(null)
  const [canPinHome, setCanPinHome] = useState(false)
  const [eventsOpen, setEventsOpen] = useState(false)
  const eventsOpenSource = useRef<EventsOpenSource | null>(null)
  const eventsData = useEventsData(driverRef, (event) => track('event_set_as_interested', eventAnalytics(event)))
  const [shopOpen, setShopOpen] = useState(false)
  const [shopAsk, setShopAsk] = useState<ShopRequestMessage | null>(null)
  const [shopRequest, setShopRequest] = useState<ShopRequestMessage | null>(null)
  const lastShopRequest = useRef<number | null>(null)
  const bridgeRequestRef = useRef(0)
  const bridgePendingRef = useRef(new Map<number, (msg: BridgeReply) => void>())
  const [galleryMetas, setGalleryMetas] = useState<Record<string, GalleryPhotoMeta | null>>({})
  const [galleryOpen, setGalleryOpen] = useState(false)
  const [photoMode, setPhotoMode] = useState<PhotoModeSnapshot | null>(null)
  const [photoCapture, setPhotoCapture] = useState<{ seq: number; preview: string } | null>(null)
  const photoModeActiveRef = useRef(false)
  const photoModeSeqRef = useRef(0)
  const [createOpen, setCreateOpen] = useState(false)
  const [permissionQueue, setPermissionQueue] = useState<PermissionRequestMessage[]>([])
  const [visitAnswers, setVisitAnswers] = useState<VisitAnswer[]>([])
  const [triggeredPermissions, setTriggeredPermissions] = useState<(TriggeredPermission & { scene: string })[]>([])
  // Kept for every scene, not the current one only: a start can arrive before the scene message
  // that says the player stands there, and the engine sends it once.
  const [permissionsInForce, setPermissionsInForce] = useState<{ scene: string; ty: string }[]>([])
  const [refusedTypes, setRefusedTypes] = useState<string[]>([])
  const [seenDenied, setSeenDenied] = useState<string[]>([])
  const skipRefusal = useRef(new Set<string>())
  const [permissionRules, setPermissionRules] = useState<PermissionRules | null>(null)
  const currentScene = useRef<string | undefined>(undefined)
  const [sceneHash, setSceneHash] = useState<string | undefined>(undefined)
  const answeredPermissions = useRef(new Map<string, boolean | null>())
  const [worldPassword, setWorldPassword] = useState<WorldPasswordRequestMessage | null>(null)
  const [portables, setPortables] = useState<PortableInfo[]>([])
  const portableStates = useRef<Map<string, PortableState> | null>(null)
  const portableToasts = useRef(false)
  const ownConsoleCommands = useRef<string[]>([])
  const chatId = useRef(0)
  const soundAtRef = useRef<Map<UiSound, number>>(new Map())
  const appendedRef = useRef<Map<string, Set<string>>>(new Map())
  const dmNextIdRef = useRef<Map<string, number>>(new Map())
  const nextDmId = (key: string): number => {
    const id = dmNextIdRef.current.get(key) ?? 0
    dmNextIdRef.current.set(key, id + 1)
    return id
  }
  const chatAccountRef = useRef<string | null>(null)
  const skyboxDaySpeed = useRef(SKYBOX_DAY_SPEED)
  const skyboxDragged = useRef(false)
  const skyboxSentAt = useRef(0)
  const fetchedRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    const driver = createDriver()
    driverRef.current = driver
    lastItemPurchase.current = null
    lastShopRequest.current = null
    setProfileRequester((address, extras, requestId) => driver.send({ kind: 'getUserProfile', address, extras, requestId }))
    setMapTransport((msg) => driver.send(msg))
    setNativeQuit(() => driver.send({ kind: 'quit' }))
    nearbyPlayers.setTransport((on) => driver.send({ kind: 'watchMapPlayers', on }))

    const discardSessionEdits = (): void => {
      const formSave = profileSubmit.current?.quiet === false || queuedProfileEditRef.current?.quiet === false
      profileSubmit.current = null
      queuedProfileEditRef.current = null
      setProfileSaving(false)
      setProfileSaveError(formSave ? 'Your session changed before the save was confirmed.' : null)
    }

    const settleProfileSave = ({ ok, error, profile: committed, requestId, accountChanged }: Omit<ProfileSavedMessage, 'kind'>): void => {
      const submit = profileSubmit.current
      if (!submit || (requestId !== undefined && requestId !== submit.requestId) || (committed && committed.address.toLowerCase() !== submit.address)) return
      if (accountChanged) {
        discardSessionEdits()
        confirmedProfile.current = null
        profileRef.current = null
        setOwnProfile(null)
        setProfile(null)
        driver.send({ kind: 'getProfile' })
        return
      }
      profileSubmit.current = null
      const next = committed !== undefined ? committed : (ok ? profileRef.current : confirmedProfile.current)
      if (ok && submit.nameBefore != null && next != null && submit.nameBefore !== next.name) track('profile_name_changed')
      confirmedProfile.current = next
      profileRef.current = next
      setProfile(next)
      finishProfileSave(submit.address, next)
      if (!ok && !submit.quiet) setProfileSaveError(error ?? 'Could not save your profile.')
      const queued = queuedProfileEditRef.current
      queuedProfileEditRef.current = null
      if (queued == null || queued.quiet) setProfileSaving(false)
      if (queued != null) startProfileSaveRef.current(queued.edit, queued.quiet, submit.address)
    }

    const forgetCommunity = (id: string): void => {
      const key = communityChannel(id)
      driver.send({ kind: 'dmDelete', address: key })
      clearPingMode(key)
      clearAutoTranslate(key)
      setCommunityConvos((prev) => prev.filter((c) => c.id !== id))
      const account = chatAccountRef.current
      if (account != null) writeAccountList(PREF.chatKnownCommunities, account, readAccountList(PREF.chatKnownCommunities, account).filter((k) => k !== id))
      setClosedCommunities((prev) => {
        if (!prev.has(id)) return prev
        const next = new Set(prev)
        next.delete(id)
        if (chatAccountRef.current != null) writeAccountList(PREF.chatClosedCommunities, chatAccountRef.current, [...next])
        return next
      })
      setDmLines((prev) => {
        if (!(key in prev)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
      if (channelRef.current === key) setChannel('Nearby')
    }
    const off = driver.on((msg) => {
      switch (msg.kind) {
        case 'event':
          if (msg.name === 'playerReady') {
            playerReadyRef.current = true
            setPlayerReady(true)
            portableToasts.current = portableStates.current != null
            bootPollStop.current = true // world reached → stop watching for a boot panic
            // The bridge pushes bindings at registration, but that can race the page's channel
            // subscription — re-request now that both ends are up (shortcut hints need them).
            driver.send({ kind: 'getBindings' })
            driver.send({ kind: 'getHomeScene' })
            if (pendingParcel.current != null) {
              driver.send({ kind: 'teleport', ...pendingParcel.current })
              pendingParcel.current = null
            }
          }
          break
        case 'analytics':
          if (msg.event === 'First Move In World' && !inWorldReported.current) {
            const terms = termsOk.current || driver.termsAccepted?.() === true
            if (inShell && terms) {
              inWorldReported.current = true
              postToShell({ type: 'bevy-shell:in-world', login_type: lastLoginType.current, session_id: sessionId() })
            }
          }
          break
        case 'loginCode':
          if (browserVerificationReported.current === false) {
            browserVerificationReported.current = true
            trackPreAuth('verification_requested')
          }
          setAuth((a) => (a == null ? a : { code: msg.code }))
          break
        case 'sceneLoading':
          setSceneLoading(msg.state)
          break
        case 'textureOptimization':
          showTextureOptimization(msg, (scene) => driver.send({ kind: 'reloadScene', scene }))
          break
        case 'hover': {
          const next = msg.actions
          setHover((prev) => (hoverKey(prev) === hoverKey(next) ? prev : next))
          break
        }
        case 'cursorLock':
          cursorLockedRef.current = msg.locked
          setCursorLocked(msg.locked)
          break
        case 'proximity': {
          const next = msg.tips
          setProximity((prev) => (proximityKey(prev) === proximityKey(next) ? prev : next))
          break
        }
        case 'photoMode': {
          const state = msg.state
          if (state.active && !photoModeActiveRef.current) panelSetters.forEach((set) => set(false))
          photoModeActiveRef.current = state.active
          if (state.event === 'uploadFailed' && state.eventSeq !== photoModeSeqRef.current) {
            showToast('There was an error uploading your screenshot.', { tone: 'error' })
          }
          if (state.event === 'captured' && state.eventSeq !== photoModeSeqRef.current) {
            setPhotoCapture({ seq: state.eventSeq, preview: state.previewJpegBase64 })
          }
          if (!state.active) setPhotoCapture(null)
          if (state.event !== 'none') photoModeSeqRef.current = state.eventSeq
          setPhotoMode(state)
          break
        }
        case 'avatarClick': {
          // The card's scrim swallows mouse input, so the engine's raycast freezes and never sends
          // the hover-exit — clear the hover here or its tooltip stays painted beside the card.
          setHover([])
          const p = cursorLockedRef.current ? { x: window.innerWidth / 2, y: window.innerHeight / 2 } : getCursor()
          openProfileCard(msg.address, p.x, p.y)
          break
        }
        case 'chat': {
          const me = meRef.current
          const own = me != null && msg.chat.sender.toLowerCase() === me.address.toLowerCase()
          const system = msg.chat.sender === '' || msg.chat.sender.toLowerCase() === 'system'
          const mentioned = !own && !system && me != null && mentionsName(msg.chat.message, mentionName(me.name, me.address, me.hasClaimedName))
          const ping = (channel: string): void => {
            if (own || system || !shouldPing(channel, mentioned)) return
            const selected = channelRef.current === channel
            const sound: UiSound = !selected ? 'chatUnfocused' : mentioned ? 'chatMention' : 'chatMessage'
            if (soundDue(soundAtRef.current, sound)) driver.send({ kind: 'playUiSound', sound })
          }
          const communityId = communityIdOf(msg.chat.channel)
          if (communityId != null) {
            const key = communityChannel(communityId)
            if (!communityConvosRef.current.some((c) => c.id === communityId) || closedCommunitiesRef.current.has(communityId)) break
            const shown = chatOpenRef.current && channelRef.current === key
            if (!shown && !(chatOpenRef.current && chatActiveRef.current)) setChatUnread((n) => n + 1)
            setCommunityConvos((prev) => {
              const i = prev.findIndex((c) => c.id === communityId)
              if (i < 0) return prev
              const c = shown ? prev[i] : { ...prev[i], unread: prev[i].unread + 1, mention: prev[i].mention || mentioned }
              return [c, ...prev.slice(0, i), ...prev.slice(i + 1)]
            })
            if (shown) {
              if (msg.chat.messageId !== '') {
                const appended = appendedRef.current.get(key) ?? new Set<string>()
                appended.add(msg.chat.messageId)
                appendedRef.current.set(key, appended)
              }
              const line: ChatLine = { sender: msg.chat.sender, message: msg.chat.message, channel: key, messageId: msg.chat.messageId, id: nextDmId(key), ts: Date.now(), reactions: [] }
              setDmLines((prev) => ({ ...prev, [key]: [...(prev[key] ?? []), line].slice(-MAX_CHAT_LINES) }))
            }
            ping(key)
            break
          }
          const key = isDmChannel(msg.chat.channel) ? channelKey(msg.chat.channel) : 'Nearby'
          const shown = chatOpenRef.current && channelRef.current === key
          if (!shown && !(chatOpenRef.current && chatActiveRef.current)) setChatUnread((n) => n + 1)
          if (key !== 'Nearby' || msg.chat.channel === 'Nearby') ping(key)
          if (key === 'Nearby') {
            if (!shown) setNearbyUnread((n) => n + 1)
            if (msg.chat.messageId !== '') nearbyIdsRef.current.add(msg.chat.messageId)
            setMessages((prev) =>
              [...prev, { ...msg.chat, id: chatId.current++, ts: Date.now() }].slice(
                -MAX_CHAT_LINES
              )
            )
            break
          }
          ensureConversation(key)
          if (shown) {
            driverRef.current?.send({ kind: 'dmHistory', address: key })
          } else {
            setConversations((prev) => prev.map((c) => (c.address === key ? { ...c, unread: c.unread + 1 } : c)))
          }
          break
        }
        case 'dmHistory': {
          const key = channelKey(msg.address)
          const communityId = communityIdOf(key)
          const communityOpen = communityId != null && communityConvosRef.current.some((c) => c.id === communityId) && !closedCommunitiesRef.current.has(communityId)
          if (!openTabsRef.current.has(key) && !communityOpen) break
          const entries = msg.entries.slice(Math.max(0, msg.entries.length - MAX_CHAT_LINES))
          const appended = appendedRef.current.get(key)
          setDmLines((prev) => {
            const shown = prev[key] ?? []
            const known = new Map(rowKeys(shown.map((l) => l.messageId)).map((k, i) => [k, shown[i].id]))
            const keys = rowKeys(entries.map((e) => e.messageId))
            const lines: ChatLine[] = entries.map((e, i) => ({
              sender: e.from,
              message: e.message,
              channel: key,
              messageId: e.messageId,
              id: known.get(keys[i]) ?? nextDmId(key),
              ts: e.receivedAt,
              reactions: e.reactions
            }))
            const nextId = (): number => nextDmId(key)
            if (appended == null || appended.size === 0) return { ...prev, [key]: risingIds(lines, nextId) }
            const stored = new Set(lines.map((l) => l.messageId))
            const pending = shown.filter((l) => appended.has(l.messageId) && !stored.has(l.messageId))
            appendedRef.current.set(key, new Set(pending.map((l) => l.messageId)))
            return { ...prev, [key]: risingIds([...lines, ...pending], nextId).slice(-MAX_CHAT_LINES) }
          })
          break
        }
        case 'reaction':
          for (const listener of reactionListeners.current) listener(msg.reaction)
          break
        case 'chatReaction': {
          const r = msg.reaction
          if (r.channel === 'Nearby') {
            if (!nearbyIdsRef.current.has(r.messageId)) break
            setNearbyReactions((prev) => {
              const next = applyReaction(prev[r.messageId] ?? [], r)
              return next === prev[r.messageId] ? prev : { ...prev, [r.messageId]: next }
            })
            break
          }
          const key = channelKey(r.channel)
          setDmLines((prev) => {
            const lines = prev[key]
            const i = lines?.findIndex((l) => l.messageId === r.messageId) ?? -1
            if (lines == null || i < 0) return prev
            const reactions = applyReaction(lines[i].reactions ?? [], r)
            if (reactions === lines[i].reactions) return prev
            return { ...prev, [key]: lines.map((l, j) => (j === i ? { ...l, reactions } : l)) }
          })
          break
        }
        case 'dmUserState': {
          const key = channelKey(msg.address)
          const communityId = communityIdOf(key)
          if (communityId != null) {
            setCommunityConvos((prev) => prev.map((c) => (c.id === communityId ? { ...c, state: msg.state } : c)))
            break
          }
          setConversations((prev) => prev.map((c) => (c.address === key ? { ...c, state: msg.state, online: msg.online } : c)))
          break
        }
        case 'focusChat':
          requestFocusChat()
          break
        case 'chatVisibility':
          setChatOpen(msg.open)
          break
        case 'members':
          setMembers(msg.members)
          seedProfiles(msg.members)
          break
        case 'voiceActivity': {
          const address = msg.address.toLowerCase()
          setSpeaking((prev) => {
            if (prev.has(address) === msg.active) return prev
            const next = new Set(prev)
            if (msg.active) next.add(address)
            else next.delete(address)
            return next
          })
          break
        }
        case 'voiceChatState':
          setVoiceChatState(msg.state)
          break
        case 'communityVoiceUpdate':
          emitVoiceChatEvent(msg)
          break
        case 'activeCommunityVoiceChats':
          setActiveVoiceChats(msg.chats)
          setActiveVoiceChatsLoaded(msg.loaded !== false)
          break
        case 'menuVisibility':
          setMenuOpen(msg.open)
          break
        case 'friendActionDone':
        case 'friendActionFailed': {
          const ok = msg.kind === 'friendActionDone'
          const receiver_id = msg.address.toLowerCase()
          const key = `${msg.op}:${receiver_id}`
          const trackedAction = trackedFriendActions.current.delete(key)
          if (trackedAction && ok) {
            const event = {
              request: 'friend_request_sent',
              accept: 'friend_request_accepted',
              reject: 'friend_request_rejected',
              cancel: 'friend_request_canceled',
              delete: 'friendship_deleted',
              block: 'block_user',
              unblock: 'unblock_user'
            }[msg.op]
            track(event, msg.op === 'block' ? { action_confirmed: true } : undefined)
          }
          setFriendPending((prev) => {
            const next = new Set(prev)
            next.delete(key)
            return next
          })
          emitFriendEvent({ op: msg.op, address: msg.address, ok })
          toastFriendResult(msg.op, msg.address, ok)
          break
        }
        case 'mutualFriends':
          setMutualFriends((prev) => ({ ...prev, [msg.address.toLowerCase()]: msg.friends }))
          break
        case 'friendOnline':
          toastFriendOnline(msg.address)
          break
        case 'friends':
          setFriendsData({
            available: msg.available,
            friends: msg.friends,
            received: msg.received,
            sent: msg.sent,
            blocked: msg.blocked,
            blockedUsers: msg.blockedUsers ?? [],
            blockedBy: msg.blockedBy ?? [],
            loading: msg.loading === true
          })
          seedProfiles([...msg.friends, ...msg.received, ...msg.sent])
          break
        case 'settings': {
          settingsRef.current = msg.settings
          setSettings(msg.settings)
          applyLanguageSetting(msg.settings)
          break
        }
        case 'bindings':
          setBindingsSnapshot(msg.bindings)
          break
        case 'inputCaptured':
          if (captureRef.current?.id === msg.id) {
            const { resolve } = captureRef.current
            captureRef.current = null
            resolve(msg.input)
          }
          break
        case 'systemAction':
          systemActionRef.current(msg.action, msg.pressed)
          break
        case 'bridgeReady':
          setBridgeAnswered(true)
          setPermissionsInForce([])
          setOutfitOperation(null)
          setOutfitEquipping(null)
          break
        case 'bridgeUnavailable':
          setBridgeAnswered(true)
          // Every panel behind the bridge would stay empty with nothing to explain why. Not a crash:
          // the engine and the world itself are fine, so it opens as an ordinary dialog (issue #1233).
          // With the HUD hidden (?hud=0, or a substituted ui scene) there are no panels to explain.
          if (bootMode().hideHud) break
          setFatalError((prev) => prev ?? {
            message: 'The HUD could not reach the explorer bridge, so panels may stay empty. Restarting usually fixes it.',
            source: 'bridge'
          })
          break
        case 'profile': {
          if (profileSubmit.current && (!msg.profile || msg.profile.address.toLowerCase() === profileSubmit.current.address)) break
          if (profileSubmit.current) discardSessionEdits()
          setOwnProfile(msg.profile?.address ?? null)
          const stale = msg.profile != null && !receiveOwnProfile(msg.profile)
          if (stale && profileRef.current?.address.toLowerCase() === msg.profile?.address.toLowerCase()) break
          confirmedProfile.current = msg.profile
          profileRef.current = msg.profile
          setProfile(msg.profile)
          if (stale) driver.send({ kind: 'getProfile' })
          break
        }
        case 'userProfile':
          receiveProfile(msg.address, msg.profile, msg.requestId)
          break
        case 'profileChanged':
          profileChanged(msg.address, msg.version)
          break
        case 'ownedNames':
          setOwnedNames(msg.names)
          setOwnedNamesKnown(msg.failed !== true)
          break
        case 'profileSaved':
          settleProfileSave(msg)
          break
        case 'notifications':
          setNotifications(msg.notifications)
          notificationsRef.current = msg.notifications
          break
        case 'notificationsNew': {
          const known = new Set(notificationsRef.current.map((n) => n.id))
          const at = (n: AppNotification): number => notificationTimeMs(n.timestamp) ?? 0
          const fresh = msg.notifications.filter((n) => !known.has(n.id)).sort((a, b) => at(b) - at(a))
          if (fresh.length === 0) break
          notificationsRef.current = [...fresh, ...notificationsRef.current].slice(0, NOTIFICATIONS_KEPT)
          setNotifications((prev) => {
            const have = new Set(prev.map((n) => n.id))
            return [...fresh.filter((n) => !have.has(n.id)), ...prev].slice(0, NOTIFICATIONS_KEPT)
          })
          if (communitiesOpenRef.current && fresh.some((n) => COMMUNITY_REQUEST_NOTIFICATIONS.has(n.type))) {
            driverRef.current?.send({ kind: communityInvitesRef.current != null ? 'getCommunityInvites' : 'getCommunityInvitesCount' })
          }
          const joined = fresh.filter((n) => n.type === 'community_request_to_join_accepted').map((n) => n.metadata?.communityId).filter((id): id is string => typeof id === 'string')
          if (joined.length > 0) {
            if (communitiesOpenRef.current) {
              driverRef.current?.send({ kind: 'getCommunities' })
              if (communityBrowsePage.current > 0) loadCommunityBrowse(communityBrowseRef.current.search)
            }
            const open = detailWanted.current
            if (open != null && joined.includes(open)) {
              driverRef.current?.send({ kind: 'getCommunity', id: open })
              driverRef.current?.send({ kind: 'getCommunityDetail', id: open })
            }
          }
          const arrived = [...fresh].reverse()
          queueNotificationToasts(arrived)
          if (!bootMode().hideHud && !msg.backlog) queueRewardPopups(arrived)
          break
        }
        case 'emotes':
          setEmotes(msg.emotes)
          break
        case 'skyTime': {
          // read before the engine applied what the footer just sent
          if (Date.now() - skyboxSentAt.current < SKYBOX_SETTLE_MS) break
          const { hours, locked, speed, followsClock } = msg.state
          setSkyboxSceneLocked(locked)
          setSkyboxProgressingState(speed !== 0)
          if (speed !== 0) skyboxDaySpeed.current = speed
          // The footer shows the time the sky shows, except an hour the player dragged a stopped
          // clock to: the sky is still on its way there.
          const playersClock = followsClock && speed === 0 && !locked
          if (!playersClock) skyboxDragged.current = false
          // to the minute, as the footer shows it: a report within the same minute renders nothing
          if (!skyboxDragged.current) setSkyboxHoursState(Math.round(hours * 60) / 60)
          break
        }
        case 'mic':
          setMic((m) => ({ enabled: msg.enabled, available: msg.available, sceneBlocked: msg.sceneBlocked === true, refusals: msg.refusals ?? m.refusals, keyHeld: msg.keyHeld === true }))
          break
        case 'nearbyMutes':
          applyNearbyMuted(new Set(msg.addresses.map((a) => a.toLowerCase())))
          break
        case 'requestFailed':
          fetchedRef.current.delete(msg.request)
          console.error(`[bridge] ${msg.request} failed:`, msg.error)
          if (msg.request === 'saveProfile' && profileSubmit.current) settleProfileSave({ ok: false, requestId: msg.profileSaveId })
          if (msg.request === 'getUserProfile' && msg.profileRead != null) {
            profileReadFailed(msg.profileRead.address, msg.profileRead.requestId)
          }
          if (msg.request === 'setHomeScene' || msg.request === 'clearHomeScene') driver.send({ kind: 'getHomeScene' })
          break
        case 'avatarSaveFailed':
          setSaveError(SAVE_FAILED_MESSAGE)
          console.error('[backpack] deploy failed:', msg.message)
          break
        case 'avatarSaved':
          track('avatar_changed', { source: msg.source })
          break
        case 'wearables':
          setEquippedWearables(msg.equipped)
          if (msg.bodyShape) setBodyShape(msg.bodyShape)
          if (msg.forceRender) setForceRenderState(msg.forceRender)
          if (msg.colors) {
            const c = msg.colors
            setAvatarColors((prev) => ({
              skin: c.skin ? color3ToHex(c.skin) : prev?.skin,
              hair: c.hair ? color3ToHex(c.hair) : prev?.hair,
              eyes: c.eyes ? color3ToHex(c.eyes) : prev?.eyes
            }))
          }
          setCatalogItems((list) =>
            list.map((w) => ({
              ...w,
              equipped: msg.equipped.some((e) => e.urn === w.urn || e.urn.startsWith(`${w.urn}:`))
            }))
          )
          break
        case 'catalogPage':
          if (msg.catalog === 'wearables' && msg.requestId === catalogReqId.current) {
            setCatalogItems(msg.items)
            setCatalogTotal(msg.total)
            setCatalogFailed(msg.failed)
            setCatalogLoading(false)
          }
          break
        case 'outfits':
          if (msg.savedWearables != null) track('save_outfit', { wearables_urn: msg.savedWearables })
          setOutfits(msg.metadata)
          setOutfitsLoaded(true)
          setOutfitFailure(null)
          break
        case 'outfitEquipped':
          track('equip_outfit')
          break
        case 'outfitSaveFailed':
          setOutfitFailure({ action: msg.action, slot: msg.slot })
          console.error(`[outfits] ${msg.action} of slot ${msg.slot} failed:`, msg.message)
          break
        case 'outfitBusy': {
          const { slot, action, busy } = msg
          if (action === 'equip' || action === 'preview') setOutfitEquipping((prev) => (busy ? slot : prev === slot ? null : prev))
          else setOutfitOperation((prev) => (busy ? { slot, action } : prev?.slot === slot && prev.action === action ? null : prev))
          break
        }
        case 'outfitHistory':
          setOutfitHistory({ canUndo: msg.canUndo, canRedo: msg.canRedo, rolling: msg.rolling })
          break
        case 'communities':
          setCommunities(msg.communities.map(withSavedPicture))
          setCommunitiesLoaded(true)
          break
        case 'community': {
          const fresh = withSavedPicture(msg.community)
          setCommunityCards((prev) => ({ ...prev, [fresh.id]: fresh }))
          setCommunities((prev) => (prev.some((c) => c.id === fresh.id) ? prev.map((c) => (c.id === fresh.id ? { ...fresh, friends: fresh.friends ?? c.friends } : c)) : prev))
          if (communityBrowseRef.current.items.some((c) => c.id === fresh.id)) {
            updateCommunityBrowse((prev) => ({
              ...prev,
              items: prev.items.map((c) => (c.id === fresh.id ? { ...fresh, friends: fresh.friends ?? c.friends } : c))
            }))
          }
          break
        }
        case 'communityBrowse': {
          const wanted = communityBrowseWanted.current
          if (wanted == null || wanted.search !== msg.search || wanted.page !== msg.page) break
          communityBrowseWanted.current = null
          if (msg.failed === true) {
            showToast(BROWSE_ERROR, { tone: 'error' })
            updateCommunityBrowse((prev) => ({ ...prev, loading: false, loadingMore: false, failed: msg.page === 1 }))
            break
          }
          communityBrowsePage.current = msg.page
          const page = msg.communities.map(withSavedPicture)
          updateCommunityBrowse((prev) => {
            const items = msg.page === 1 ? page : [...prev.items, ...page.filter((c) => !prev.items.some((p) => p.id === c.id))]
            return { search: msg.search, items, total: msg.total, loading: false, loadingMore: false }
          })
          break
        }
        case 'communityPosts': {
          const current = communityPostsRef.current
          if (current == null || current.id !== msg.id) break
          communityPostsPage.current = msg.page
          seedProfiles(msg.posts.map((p) => ({ address: p.authorAddress, name: p.hasClaimedName || p.author.includes('#') ? p.author : `${p.author}#${p.authorAddress.slice(-4)}`, picture: p.authorPicture, claimed: p.hasClaimedName })))
          updateCommunityPosts((prev) => {
            if (prev == null || prev.id !== msg.id) return prev
            const posts = msg.page === 1 ? msg.posts : [...prev.posts, ...msg.posts.filter((p) => !prev.posts.some((q) => q.id === p.id))]
            return { ...prev, posts, total: msg.total, loading: false, loadingMore: false, failed: false, deleting: msg.page === 1 ? [] : prev.deleting }
          })
          break
        }
        case 'communityPostCreated':
          updateCommunityPosts((prev) => (prev == null || prev.id !== msg.id ? prev : { ...prev, posting: false, posted: prev.posted + (msg.ok ? 1 : 0) }))
          if (!msg.ok) showToast(COMMUNITY_ERROR.createPost, { tone: 'error' })
          break
        case 'communityPostLiked':
          updateCommunityPosts((prev) => {
            if (prev == null || prev.id !== msg.id) return prev
            const liking = prev.liking.filter((p) => p !== msg.postId)
            if (!msg.ok) return { ...prev, liking }
            const posts = prev.posts.map((p) => (p.id === msg.postId && p.likedByMe !== msg.liked ? { ...p, likedByMe: msg.liked, likes: Math.max(0, p.likes + (msg.liked ? 1 : -1)) } : p))
            return { ...prev, liking, posts }
          })
          if (!msg.ok) showToast(COMMUNITY_ERROR.likePost, { tone: 'error' })
          break
        case 'communityActionFailed':
          if (msg.action === 'fetchPosts') updateCommunityPosts((prev) => (prev == null || prev.id !== msg.id ? prev : { ...prev, loading: false, loadingMore: false, failed: prev.posts.length === 0 }))
          if (msg.action === 'deletePost')
            updateCommunityPosts((prev) => (prev == null || prev.id !== msg.id ? prev : { ...prev, deleting: msg.postId == null ? [] : prev.deleting.filter((p) => p !== msg.postId) }))
          if (TOASTED_COMMUNITY_ACTIONS.has(msg.action)) showToast(COMMUNITY_ERROR[msg.action], { tone: 'error' })
          else {
            setCommunityError({ id: msg.id, message: COMMUNITY_ERROR[msg.action] })
            if (msg.id !== openCard.current && (msg.action === 'join' || msg.action === 'requestToJoin' || msg.action === 'cancelJoinRequest')) {
              showToast(COMMUNITY_ERROR[msg.action], { tone: 'error' })
            }
          }
          break
        case 'communityRequestSettled':
          answering.current.delete(msg.requestId)
          break
        case 'communityInvites':
          for (const list of msg.failed) showToast(INVITES_LOAD_ERROR[list], { tone: 'error' })
          seedProfiles(memberProfiles(msg.requestsReceived.flatMap((g) => g.requests)))
          setCommunityInvites({ ...msg, invites: msg.invites.map(withSavedPicture), requestsSent: msg.requestsSent.map(withSavedPicture) })
          setPendingCount(msg.invites.length + msg.requestsReceived.reduce((n, g) => n + g.total, 0))
          break
        case 'communityJoinRequest': {
          const patch = (c: Community): Community => (c.id === msg.id ? { ...c, pendingRequestId: msg.requestId } : c)
          setCommunityCards((prev) => (prev[msg.id] != null ? { ...prev, [msg.id]: patch(prev[msg.id]) } : prev))
          setCommunities((prev) => (prev.some((c) => c.id === msg.id) ? prev.map(patch) : prev))
          if (communityBrowseRef.current.items.some((c) => c.id === msg.id)) updateCommunityBrowse((prev) => ({ ...prev, items: prev.items.map(patch) }))
          break
        }
        case 'communityInvitesCount':
          setPendingCount(msg.count)
          break
        case 'communityMemberSection':
          if (msg.id !== detailWanted.current) break
          seedProfiles(memberProfiles(msg.members))
          setMemberSections((prev) => ({ ...prev, [msg.section]: msg }))
          break
        case 'invitableCommunities':
          if (msg.address !== invitableWanted.current) break
          if (msg.failed === true) showToast(INVITABLE_FAILED, { tone: 'error' })
          setInvitable(msg)
          break
        case 'communityInviteSent':
          showToast(msg.ok ? INVITE_SENT : INVITE_FAILED, msg.ok ? {} : { tone: 'error' })
          break
        case 'communityPlaceOptions':
          if (placeOptionsWanted.current !== (msg.communityId ?? '')) break
          setCommunityPlaceOptions(msg)
          break
        case 'communitySaveResult': {
          if (!communitySaveInFlight.current) break
          communitySaveInFlight.current = false
          setCommunitySave({ status: 'done', result: msg })
          const pending = pendingCommunityPicture.current
          pendingCommunityPicture.current = null
          if (msg.mode === 'update' && msg.id != null && pending?.id === msg.id) showSavedPicture(pending.id, pending.picture)
          if (msg.id != null && communityBrowsePage.current > 0) loadCommunityBrowse(communityBrowseRef.current.search)
          break
        }
        case 'communityDeleted':
          setDeletedCommunity(msg.id)
          if (communityBrowseRef.current.items.some((c) => c.id === msg.id)) {
            updateCommunityBrowse((prev) => ({ ...prev, items: prev.items.filter((c) => c.id !== msg.id), total: Math.max(0, prev.total - 1) }))
          }
          setCommunityCards((prev) => {
            const { [msg.id]: _gone, ...rest } = prev
            return rest
          })
          break
        case 'communityDetail':
          if (msg.id !== detailWanted.current) break
          seedProfiles(memberProfiles(msg.members))
          setCommunityDetail(msg)
          break
        case 'events':
        case 'eventAttending':
        case 'eventPlaces':
          eventsData.onMessage(msg)
          receiveMapReply(msg)
          break
        case 'communityChannels': {
          setCommunityConvos((prev) => {
            const next = msg.communities.map(withSavedPicture).map((c) => {
              const old = prev.find((p) => p.id === c.id)
              return old != null ? { ...old, name: c.name, thumbnail: c.thumbnail, role: c.role } : communityConversation(c)
            })
            const order = new Map(prev.map((c, i) => [c.id, i]))
            return next.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity))
          })
          if (chatAccountRef.current != null) {
            const account = chatAccountRef.current
            const ids = msg.communities.map((c) => c.id)
            for (const id of readAccountList(PREF.chatKnownCommunities, account)) if (!ids.includes(id)) forgetCommunity(id)
            writeAccountList(PREF.chatKnownCommunities, account, ids)
          }
          const shownId = communityIdOf(channelRef.current)
          if (shownId != null && !msg.communities.some((c) => c.id === shownId)) {
            const key = communityChannel(shownId)
            setDmLines((prev) => {
              if (!(key in prev)) return prev
              const next = { ...prev }
              delete next[key]
              return next
            })
            setChannel('Nearby')
          }
          break
        }
        case 'communityChannelAdded': {
          const added = withSavedPicture(msg.community)
          setCommunityConvos((prev) => (prev.some((c) => c.id === added.id) ? prev.map((c) => (c.id === added.id ? { ...c, name: added.name, thumbnail: added.thumbnail, role: added.role } : c)) : [...prev, communityConversation(added)]))
          const account = chatAccountRef.current
          if (account != null) {
            const known = readAccountList(PREF.chatKnownCommunities, account)
            if (!known.includes(msg.community.id)) writeAccountList(PREF.chatKnownCommunities, account, [...known, msg.community.id])
          }
          break
        }
        case 'communityChannelRemoved':
          forgetCommunity(msg.id)
          break
        case 'communityOnlineMembers':
          setCommunityConvos((prev) => prev.map((c) => (c.id === msg.id ? { ...c, members: dedupeMembers(msg.members) } : c)))
          break
        case 'communityPresence':
          setCommunityConvos((prev) => {
            const i = prev.findIndex((c) => c.id === msg.communityId)
            const c = i < 0 ? undefined : prev[i]
            if (c?.members == null) return prev
            const same = (m: CommunityMember): boolean => m.address.toLowerCase() === msg.member.address.toLowerCase()
            const listed = c.members.find(same)
            const rest = c.members.filter((m) => !same(m))
            const members = msg.online ? [...rest, listed != null ? { ...msg.member, role: listed.role } : msg.member] : rest
            return prev.map((p, j) => (j === i ? { ...c, members } : p))
          })
          break
        case 'mapState':
          setMapParcel({ x: msg.x, y: msg.y })
          break
        case 'playerPose': {
          // Mutate the ref instead of setState: this arrives ~20/s and the minimap reads
          // it from a RAF loop, so it must not drive React renders.
          poseRef.current = { x: msg.x, z: msg.z, yaw: msg.yaw, camYaw: msg.camYaw }
          const px = Math.floor(msg.x / PARCEL_METERS)
          const py = Math.floor(msg.z / PARCEL_METERS)
          setMapParcel((prev) => (prev.x === px && prev.y === py ? prev : { x: px, y: py }))
          break
        }
        case 'consoleReply': {
          const own = ownConsoleCommands.current.indexOf([msg.command, ...msg.args].join(' '))
          if (own >= 0) {
            ownConsoleCommands.current.splice(own, 1)
            if (!msg.ok) showToast(formatConsoleReply(msg.command, msg.args, msg.output), { tone: 'error' })
            break
          }
          setMessages((prev) =>
            [
              ...prev,
              { sender: '', message: formatConsoleReply(msg.command, msg.args, msg.output), channel: 'Nearby', messageId: '', id: chatId.current++, ts: Date.now() }
            ].slice(-MAX_CHAT_LINES)
          )
          break
        }
        case 'realmInfo':
          setSatelliteView(msg.satelliteView)
          setRealmName(msg.realm)
          setArrivedRealm(null)
          break
        case 'homeScene':
          setHome({ realm: msg.realm === DEFAULT_REALM ? null : msg.realm, parcel: `${msg.parcel.x},${msg.parcel.y}`, pinned: msg.pinned })
          setCanPinHome(msg.pinnable)
          break
        case 'travelResult': {
          const reply = gotoReplies.current.get(msg.travelId)
          const banned = !msg.ok && msg.message === PLATFORM_BANNED_REFUSAL
          if (reply != null) {
            gotoReplies.current.delete(msg.travelId)
            if (!banned) pushSystemMessageRef.current(msg.ok ? reply.ok : reply.failed(msg.message ?? 'unknown error'))
          }
          if (msg.travelId < 0) break
          if (msg.ok) {
            travelCount.traveled()
            setArrivedRealm(msg.realm)
          }
          if (msg.travelId !== travelSeq.current) break
          setTravellingTo(null)
          if (!msg.ok) {
            if (banned) setBanRefusedTravel(true)
            else if (reply == null) setTravelError(`Couldn't travel to "${msg.realm}": ${msg.message ?? 'unknown error'}`)
          }
          if (lobbyRef.current) {
            if (msg.ok) setLobby(false)
            else setDestinationPicked(false)
          }
          break
        }
        case 'lobbyStageReady':
          setLobbyStageReady(true)
          setAvatarLoaded(true)
          break
        case 'lobbyStagePresets': {
          const ids = knownStagePresets(msg.ids)
          if (ids.length === 0) break
          if (getPref(PREF.lobbyStageOffered) !== JSON.stringify(ids)) setPref(PREF.lobbyStageOffered, JSON.stringify(ids))
          setLobbyStageOffered((current) => (current.length === ids.length && current.every((id, i) => id === ids[i]) ? current : ids))
          break
        }
        case 'signinStageReady':
          setSigninStageReady(true)
          break
        case 'passportPreviewState':
          setPassportPreviewState({ id: msg.id, state: msg.state })
          break
        case 'avatarPreviewReady':
          previewReadyFallback.clear()
          if (previewOpen.current) setAvatarPreviewReady(true)
          break
        case 'minimapReady':
          minimapReadyFallback.clear()
          if (minimapCamera.current.expected) setMinimapCameraReady(true)
          break
        case 'welcome': {
          if (msg.ask !== undefined ? msg.ask !== signOuts.current : !submittedRef.current) break
          const login = resolvedLogin.current
          if (login != null) {
            resolvedLogin.current = null
            reportLogin(login, msg.newProfile)
          }
          const hudLogin = hudLoginPending.current
          if (hudLogin != null) {
            hudLogin.welcomeAwaited = false
            setHudLoginTick((n) => n + 1)
            if (msg.newProfile && guestPick.current == null) settleHudLogin(new Error('the account has no profile yet: a first login needs --name and --look (/hud_logout, then sign in again with them)'))
          }
          const chosen: { name?: string } | null =
            MOCK_HOLD === 'welcome' ? null : (guestPick.current ?? (hudLoginPending.current != null || !msg.newProfile ? {} : null))
          guestPick.current = null
          if (chosen == null || (!msg.terms && !msg.newProfile)) setWelcomePending(false)
          if (msg.terms && driver.launch == null && welcomeLink.current != null) heldDest.current = welcomeLink.current
          if (!msg.terms) termsOk.current = true
          if (!msg.terms && !msg.newProfile) {
            releaseLinkRef.current()
            break
          }
          if (msg.newProfile && !fetchedRef.current.has('getProfile')) {
            fetchedRef.current.add('getProfile')
            driver.send({ kind: 'getProfile' })
          }
          welcomeRef.current = { terms: msg.terms, newProfile: msg.newProfile }
          if (!msg.terms) termsOk.current = true
          if (chosen != null) {
            setWelcomeSaving(true)
            setWelcomeError(null)
            driver.send({ kind: 'acceptWelcome', name: msg.newProfile ? chosen.name : undefined })
            break
          }
          screenViewed(msg.newProfile ? 'AVATAR_NAMING' : 'WELCOME')
          if (msg.newProfile && !onboardingReported.current) {
            onboardingReported.current = true
            track('new_account_onboarding_started')
            track('avatar_selection_screen')
          }
          setWelcome({ terms: msg.terms, newProfile: msg.newProfile })
          break
        }
        case 'welcomeAccepted': {
          setWelcomeSaving(false)
          setWelcomePending(false)
          if (!msg.ok) {
            setWelcomeError(msg.error ?? 'Saving failed')
            settleHudLogin(new Error(`accepting the welcome page failed: ${msg.error ?? 'Saving failed'}`))
            if (welcomeRef.current != null) setWelcome((w) => w ?? welcomeRef.current)
            break
          }
          releaseLinkRef.current()
          termsOk.current = true
          setWelcome(null)
          if (fetchedRef.current.has('getProfile')) driverRef.current?.send({ kind: 'getProfile' })
          if (welcomeRef.current?.newProfile) {
            screenViewed('AUTH_DEPLOY_SUCCESS')
            track('profile_finalized')
            if (heldDest.current === undefined && welcomeLink.current == null && hudLoginPending.current == null) pickDestinationRef.current(null)
          }
          welcomeRef.current = null
          break
        }
        case 'sceneInfo':
          setSceneTitle(msg.title)
          setScenePlace(msg.parcel == null ? null : { parcel: `${msg.parcel.x},${msg.parcel.y}`, realm: msg.realm ?? '' })
          {
            const here = donatePlaceOf(msg)
            setLinkRealm(here == null ? null : 'world' in here ? here.world : DEFAULT_REALM)
            const sceneKey = donateSceneKey(msg)
            if (sceneKey !== donateSceneRef.current) {
              donateSceneRef.current = sceneKey
              const place = sceneKey ? donatePlaceOf(msg) : null
              setDonatePlaceKey(place ? JSON.stringify(place) : null)
            }
          }
          if (msg.scene !== currentScene.current) {
            const left = currentScene.current
            if (left != null) {
              setVisitAnswers((u) => u.filter((e) => e.scene !== left))
              for (const key of answeredPermissions.current.keys()) {
                if (key.startsWith(`${left}|`)) answeredPermissions.current.delete(key)
              }
            }
            currentScene.current = msg.scene
            setSceneHash(msg.scene)
            setTriggeredPermissions([])
            setRefusedTypes([])
            setSeenDenied([])
            setPermissionRules(null)
            skipRefusal.current.clear()
          }
          if (msg.title !== '' && msg.parcel != null && msg.realm && !msg.preview && (msg.genesis || msg.realm.includes('.'))) {
            const key = `${msg.realm}|${msg.title}`
            if (key !== visitedTitle.current) {
              visitedTitle.current = key
              recordVisit({ realm: msg.realm, genesis: msg.genesis === true, parcel: msg.parcel }).catch(() => undefined)
            }
          }
          break
        case 'placesAt':
        case 'placeSearch':
        case 'placeLike':
        case 'placeFavorite':
        case 'placePhotos':
          receiveMapReply(msg)
          break
        case 'mapPlayers':
          nearbyPlayers.receive(msg.players)
          break
        case 'mapPins':
          mapPins.receive(msg.pins)
          break
        case 'gallery':
        case 'galleryWrite':
        case 'galleryWearables':
        case 'externalUrlOpened':
        case 'platformBanChecked':
        case 'satelliteTile':
        case 'place':
        case 'worldAccess':
        case 'giftingPage':
        case 'featureFlags': {
          const resolve = bridgePendingRef.current.get(msg.requestId)
          bridgePendingRef.current.delete(msg.requestId)
          resolve?.(msg)
          break
        }
        case 'galleryPhoto':
          setGalleryMetas((prev) => ({ ...prev, [msg.id]: msg.meta }))
          break
        case 'permissionRequest': {
          const remembered = answeredPermissions.current.get(`${msg.scene}|${msg.ty}`)
          if (typeof remembered === 'boolean') {
            driverRef.current?.send({ kind: 'permissionResolve', id: msg.id, ty: msg.ty, allow: remembered, level: 'visit', scene: msg.scene, realm: msg.realm })
            break
          }
          setPermissionQueue((q) => (q.some((r) => r.id === msg.id) ? q : [...q, msg]))
          break
        }
        case 'permissionWithdrawn':
          setPermissionQueue((q) => q.filter((r) => r.id !== msg.id))
          break
        case 'permissionUsed':
          if (msg.inForce != null) {
            setPermissionsInForce((f) => {
              const rest = f.filter((e) => !(e.scene === msg.scene && e.ty === msg.ty))
              if (!msg.inForce) return rest.length === f.length ? f : rest
              return rest.length === f.length ? [...f, { scene: msg.scene, ty: msg.ty }] : f
            })
            break
          }
          if (msg.scene !== currentScene.current) break
          setTriggeredPermissions((t) => {
            const same = t.find((e) => e.scene === msg.scene && e.ty === msg.ty)
            if (same?.allowed === msg.allowed) return t
            return [...t.filter((e) => e !== same), { scene: msg.scene, ty: msg.ty, allowed: msg.allowed }]
          })
          if (!msg.allowed && !skipRefusal.current.delete(`${msg.scene}|${msg.ty}`)) {
            setRefusedTypes((r) => (r.includes(msg.ty) ? r : [...r, msg.ty]))
          }
          break
        case 'permissionRules': {
          const { kind: _kind, ...rules } = msg
          if (msg.scene === currentScene.current) setPermissionRules(rules)
          break
        }
        case 'worldPasswordRequest':
          setWorldPassword(msg)
          break
        case 'worldPasswordWithdrawn':
          setWorldPassword(null)
          break
        case 'itemPurchaseRequest':
          // answered here, on receipt: the engine holds the scene's call until it is. The bridge
          // sends an unanswered request again to a page that says hello; each is answered once.
          if (lastItemPurchase.current === msg.id) break
          lastItemPurchase.current = msg.id
          answerItemPurchase(msg, (id, state) => driverRef.current?.send({ kind: 'itemPurchaseState', id, state }), hostRef.current.purchaseSceneItem)
          break
        case 'shopRequest':
          if (lastShopRequest.current === msg.id) break
          lastShopRequest.current = msg.id
          setShopAsk(msg)
          break
        case 'platformBan':
          setPlatformBan(msg.ban.banned ? msg.ban : null)
          if (!msg.ban.banned) setBanConfirmed(false)
          break
        case 'sceneBan':
          setSceneBan(msg.ban.scope)
          break
        case 'portables': {
          const before = portableStates.current
          portableStates.current = new Map(msg.portables.map((p) => [portableKey(p), p.state]))
          if (playerReadyRef.current) {
            if (portableToasts.current && before != null) toastPortableChanges(before, msg.portables)
            portableToasts.current = true
          }
          setPortables(msg.portables)
          break
        }
      }
    })
    if (typeof driver.bridgeReady !== 'function' || driver.bridgeReady()) setBridgeAnswered(true)

    if (boot.current.autoLogin !== 'unattended') {
      const login = getLogin().catch(() => null)
      const signOut = signOuts.current
      void login.then((read) => {
        if (signOuts.current !== signOut) return
        const owned = hudStored.current
        if (owned == null) setStored(read)
        else owned.replaced = read
      })
      const screen = (stored: boolean): void => {
        if (boot.current.autoLogin == null) setStatus(stored ? 'reuse-login-or-new' : 'sign-in-or-guest')
      }
      driver
        .getPreviousLogin()
        .then((r) => {
          if (signOuts.current !== signOut) return
          setPrevUserId(r.userId)
          screen(Boolean(r.userId))
        })
        .catch(() => login.then((l) => signOuts.current === signOut && screen(l != null)))
    }

    return () => {
      off()
      setMapTransport(null)
      setNativeQuit(null)
      nearbyPlayers.setTransport(null)
      mapPins.clear()
      driver.dispose()
      driverRef.current = null
    }
    // createDriver is stable; run-once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const driver = driverRef.current
    if (driver == null || typeof driver.engineReady !== 'function') {
      setEngineReady(true)
      setAvatarLoaded(true)
      setLoadProgress(100)
      return
    }
    if (driver.engineReady()) {
      setEngineReady(true)
      setLoadProgress(100)
      return
    }
    const id = setInterval(() => {
      const d = driverRef.current
      setLoadProgress(d?.loadProgress?.() ?? 0)
      setLoadStep(d?.loadStep?.() ?? null)
      if (d?.engineReady?.() === true) {
        setEngineReady(true)
        setLoadProgress(100)
        setLoadStep(null)
        clearInterval(id)
      }
    }, 200)
    return () => clearInterval(id)
  }, [])

  // Runtime engine crashes (heartbeat stall) are detected by the bundle's watchdog and surfaced to us
  // directly (the engine's own crash overlay is hidden behind react-web's HUD).
  useEffect(() => {
    const w = window as Window & {
      __onEngineCrash?: (message: string, source: string) => void
      __onScenePolicyMissing?: (message: string) => void
    }
    w.__onEngineCrash = (message) => {
      setFatalError((prev) => prev ?? { message: message || 'The engine stopped responding.', source: 'runtime' })
    }
    w.__onScenePolicyMissing = (message) => showToast(message, { tone: 'error' })
    return () => {
      delete w.__onEngineCrash
      delete w.__onScenePolicyMissing
    }
  }, [])

  useEffect(() => () => { if (pollTimer.current) clearTimeout(pollTimer.current) }, [])

  useEffect(() => {
    if (!playerReady) return
    if (!fetchedRef.current.has('getProfile')) {
      fetchedRef.current.add('getProfile')
      driverRef.current?.send({ kind: 'getProfile' })
    }
    if (!fetchedRef.current.has('getNotifications')) {
      fetchedRef.current.add('getNotifications')
      driverRef.current?.send({ kind: 'getNotifications' })
    }
  }, [playerReady])

  const commerceAccount = acceptedLogin == null ? null : acceptedLogin.address ?? profile?.address ?? null
  useEffect(() => listenForShellCommerce(commerceAccount), [commerceAccount])
  useEffect(() => {
    if (!inShell || acceptedLogin == null || acceptedLogin.address != null || fetchedRef.current.has('getProfile')) return
    fetchedRef.current.add('getProfile')
    driverRef.current?.send({ kind: 'getProfile' })
  }, [acceptedLogin])

  const chatAccount = profile?.address.toLowerCase() ?? null
  chatAccountRef.current = chatAccount
  useEffect(() => {
    setClosedCommunities(new Set(chatAccount == null ? [] : readAccountList(PREF.chatClosedCommunities, chatAccount)))
  }, [chatAccount])
  useEffect(() => {
    if (!playerReady || chatAccount == null) return
    if (!fetchedRef.current.has('getCommunityChannels')) {
      fetchedRef.current.add('getCommunityChannels')
      driverRef.current?.send({ kind: 'getCommunityChannels' })
    }
  }, [playerReady, chatAccount])
  const setCommunityClosed = useCallback((id: string, closed: boolean) => {
    setClosedCommunities((prev) => {
      if (prev.has(id) === closed) return prev
      const next = new Set(prev)
      if (closed) next.add(id)
      else next.delete(id)
      if (chatAccount != null) writeAccountList(PREF.chatClosedCommunities, chatAccount, [...next])
      return next
    })
  }, [chatAccount])
  const openCommunityIds = useMemo(() => communityConvos.filter((c) => !closedCommunities.has(c.id)).map((c) => c.id).sort().join(','), [communityConvos, closedCommunities])
  useEffect(() => {
    if (!playerReady) return
    driverRef.current?.send({ kind: 'setCommunityChannels', ids: openCommunityIds === '' ? [] : openCommunityIds.split(',') })
  }, [openCommunityIds, playerReady])
  useEffect(() => {
    const key = channel
    if (!chatOpen || communityIdOf(key) == null) return
    driverRef.current?.send({ kind: 'dmWatch', address: key, on: true })
    return () => driverRef.current?.send({ kind: 'dmWatch', address: key, on: false })
  }, [chatOpen, channel])

  const pushSystemMessage = useCallback((message: string) => {
    setMessages((prev) =>
      [...prev, { sender: '', message, channel: 'Nearby', messageId: '', id: chatId.current++, ts: Date.now() }].slice(-MAX_CHAT_LINES)
    )
  }, [])
  pushSystemMessageRef.current = pushSystemMessage

  const travel = useCallback((msg: ChangeRealmRequest | (TeleportRequest & { realm: string })) => {
    setLobbyOpen(false)
    const travelId = ++travelSeq.current
    for (const id of gotoReplies.current.keys()) {
      if (id < 0) continue
      gotoReplies.current.delete(id)
      pushSystemMessageRef.current(GOTO_CANCELED)
    }
    setTravellingTo(msg.realm)
    driverRef.current?.send({ ...msg, travelId })
    return travelId
  }, [])
  const changeRealm = useCallback((realm: string) => void travel({ kind: 'changeRealm', realm }), [travel])
  const dismissTravelError = useCallback(() => setTravelError(null), [])
  const dismissBanRefusedTravel = useCallback(() => setBanRefusedTravel(false), [])

  const reloadScene = useCallback(() => {
    driverRef.current?.send({ kind: 'reloadScene' })
    answeredPermissions.current.clear()
    setVisitAnswers([])
    setTriggeredPermissions([])
    setRefusedTypes([])
    setSeenDenied([])
    skipRefusal.current.clear()
  }, [])

  const hereRef = useRef<GotoHere>({ kind: 'other', realm: null, parcel: mapParcel, heading: null })
  const headedTo = travellingTo ?? arrivedRealm
  const headedWorld = worldOfRealm(headedTo ?? '')
  const headed = headedTo === DEFAULT_REALM ? 'genesis' : headedWorld != null ? 'world' : null
  const reported = headed == null && travellingTo == null
  const world = headed === 'world' ? headedWorld : reported ? worldOfRealm(realmName ?? '') : null
  const genesis = headed != null ? headed === 'genesis' : reported && isGenesisSatelliteView(satelliteView)
  hereRef.current = { kind: genesis ? 'genesis' : world != null ? 'world' : 'other', realm: world, parcel: mapParcel, heading: travellingTo }
  const goto = useCallback(
    async (target: GotoTarget, local: boolean) => {
      if (driverRef.current == null) {
        pushSystemMessage('🔴 Error running command.')
        return
      }
      const asked = ++gotoSeq.current
      let destination = target
      if (target.random || target.crowd) {
        const signOut = signOuts.current
        const stale = (): boolean => signOuts.current !== signOut || gotoSeq.current !== asked
        try {
          destination = { ...target, parcel: target.random ? randomParcel() : await fetchCrowd() }
        } catch (e) {
          console.warn('[chat] /goto crowd', e)
          if (!stale()) pushSystemMessage('🔴 Error running command.')
          return
        }
        if (stale()) return
      }
      const plan = resolveGoto(destination, local, hereRef.current, DEFAULT_REALM)
      if (plan.kind === 'reply') {
        pushSystemMessage(plan.message)
        return
      }
      const { spawnPoint } = plan
      if (plan.kind === 'teleport') {
        const travelId = --gotoTeleportSeq.current
        for (const id of gotoReplies.current.keys()) if (id < 0) gotoReplies.current.delete(id)
        gotoReplies.current.set(travelId, { ok: plan.reply, failed: (reason) => `🔴 Error: ${reason}` })
        driverRef.current?.send({ kind: 'teleport', x: plan.x, y: plan.y, spawnPoint, travelId })
        return
      }
      const travelId = travel(plan.parcel == null ? { kind: 'changeRealm', realm: plan.realm, spawnPoint } : { kind: 'teleport', realm: plan.realm, ...plan.parcel, spawnPoint })
      const { world } = plan
      gotoReplies.current.set(travelId, {
        ok: plan.reply,
        failed: (reason) => {
          if (reason.startsWith('superseded')) return GOTO_CANCELED
          if (world != null && /\b404\b/.test(reason)) return `🔴 Error: The world ${world} doesn't exist or not reachable!`
          return `🔴 Error: ${reason}`
        }
      })
    },
    [pushSystemMessage, travel]
  )

  const playUiSound = useCallback((sound: UiSound) => {
    const driver = driverRef.current
    // Messages sent before the bridge scene answers are held and then sent together: a sound from
    // the sign-in screens would be heard late, all of them at once.
    if (driver == null || (typeof driver.bridgeReady === 'function' && !driver.bridgeReady())) return
    if (REPEATING_SOUNDS.has(sound) && !soundDue(soundAtRef.current, sound)) return
    driver.send({ kind: 'playUiSound', sound })
  }, [])

  const sendChat = useCallback(
    (text: string) => {
      const cmd = parseChatCommand(text)
      if (cmd.kind !== 'send' && driverRef.current != null) {
        const channel = channelRef.current
        const community_id = communityIdOf(channel)
        const is_private = channel !== 'Nearby' && community_id == null
        track('Chat Message Sent', {
          length: Array.from(text.trim()).length,
          channel: is_private ? 'private' : 'nearby',
          is_command: true,
          is_private,
          is_mention: text.includes('@'),
          origin: 'chat',
          ...(community_id != null && { community_id })
        })
      }
      switch (cmd.kind) {
        case 'send':
          if (cmd.text) {
            driverRef.current?.send({ kind: 'sendChat', message: cmd.text, channel: channelRef.current })
            if (sendSoundEnabled()) playUiSound('chatSend')
          }
          break
        case 'goto':
          void goto(cmd.target, cmd.local)
          break
        case 'reload':
          reloadScene()
          break
        case 'debug':
          requestDebugPanel(cmd.target, pushSystemMessage)
          break
        case 'commands':
          driverRef.current?.send({ kind: 'consoleCommand', command: 'help' })
          break
        case 'console': {
          const run = (window as Window & { engine_console_command?: (line: string) => Promise<string> }).engine_console_command
          if (run == null) {
            pushSystemMessage('The engine console is not available.')
            break
          }
          const reply = (output: unknown) =>
            pushSystemMessage(formatConsoleReply(cmd.command, cmd.hasArgs ? [cmd.line] : [], output instanceof Error ? output.message : String(output)))
          run(cmd.line).then(reply, reply)
          break
        }
        case 'system':
          pushSystemMessage(cmd.message)
          break
      }
    },
    [pushSystemMessage, goto, reloadScene, playUiSound]
  )

  // Toggle one exclusive panel (closing chat + all others); optionally run onOpen.
  // All exclusive (one-at-a-time) panel setters. Toggling one closes chat + the rest.
  const panelSetters = [setFriendsOpen, setSettingsOpen, setProfileOpen, setNotificationsOpen, setEmotesOpen, setBackpackOpen, setCommunitiesOpen, setMapOpen, setPlacesOpen, setEventsOpen, setShopOpen, setGalleryOpen, setCreateOpen]
  const exclusive = useCallback(
    (setSelf: React.Dispatch<React.SetStateAction<boolean>>, onOpen?: () => void) => {
      setChatOpen(false)
      panelSetters.forEach((set) => {
        if (set !== setSelf) set(false)
      })
      setSelf((o) => {
        if (!o && onOpen) onOpen()
        return !o
      })
    },
    // panelSetters are stable useState setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  )
  const showOnly = useCallback(
    (setSelf: React.Dispatch<React.SetStateAction<boolean>> | null, onOpen?: () => void) => {
      setChatOpen(false)
      panelSetters.forEach((set) => {
        if (set !== setSelf) set(false)
      })
      setSelf?.((o) => {
        if (!o && onOpen) onOpen()
        return true
      })
    },
    // panelSetters are stable useState setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  )
  const send = useCallback(
    (kind: 'getSettings' | 'getProfile' | 'getNotifications' | 'getEmotes' | 'getWearables' | 'getCommunities' | 'getMap') => {
      driverRef.current?.send({ kind })
    },
    []
  )
  const ensure = useCallback(
    (kind: 'getSettings' | 'getProfile' | 'getEmotes' | 'getWearables' | 'getOutfits' | 'getCommunities') => {
      if (fetchedRef.current.has(kind)) return
      fetchedRef.current.add(kind)
      driverRef.current?.send({ kind })
    },
    []
  )
  const loadLobbyEvents = eventsData.loadLobby
  const warmLobby = useCallback(() => {
    ensure('getCommunities')
    loadLobbyEvents()
  }, [ensure, loadLobbyEvents])
  const closeAllPanels = useCallback(() => {
    setChatOpen(false)
    setLobbyOpen(false)
    panelSetters.forEach((set) => set(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const toggleChat = useCallback(() => {
    panelSetters.forEach((set) => set(false))
    setChatOpen((o) => !o)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useEffect(() => {
    if (!chatOpen) return
    setChatUnread(0)
    const key = channelRef.current
    if (key === 'Nearby') {
      setNearbyUnread(0)
    } else {
      setConversations((prev) => prev.map((c) => (c.address === key ? { ...c, unread: 0 } : c)))
      showCommunity(key)
      driverRef.current?.send({ kind: 'dmHistory', address: key })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatOpen])
  const showCommunity = useCallback((key: string) => {
    const id = communityIdOf(key)
    if (id == null) return
    setCommunityConvos((prev) => prev.map((c) => (c.id === id ? { ...c, unread: 0, mention: false } : c)))
    driverRef.current?.send({ kind: 'getCommunityOnlineMembers', id })
  }, [])
  const setChatActive = useCallback((active: boolean) => {
    chatActiveRef.current = active
    if (active) setChatUnread(0)
  }, [])
  const mentionInChat = useCallback((name: string) => {
    panelSetters.forEach((set) => set(false))
    setChatOpen(true)
    setPendingMention(name)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const consumeMention = useCallback(() => setPendingMention(null), [])
  const ensureConversation = useCallback((key: string) => {
    if (openTabsRef.current.has(key)) return
    openTabsRef.current.add(key)
    setConversations((prev) => [...prev, { address: key, unread: 0, state: null, online: false }])
    driverRef.current?.send({ kind: 'dmWatch', address: key, on: true })
  }, [])
  const selectChannel = useCallback((next: string, wasAlreadyOpen = true) => {
    const key = channelKey(next)
    if (driverRef.current != null) track('chat_conversation_opened', { was_already_open: wasAlreadyOpen })
    setChannel(key)
    if (key === 'Nearby') {
      setNearbyUnread(0)
    } else {
      setConversations((prev) => prev.map((c) => (c.address === key ? { ...c, unread: 0 } : c)))
      if (chatOpenRef.current) showCommunity(key)
      if (chatOpenRef.current) driverRef.current?.send({ kind: 'dmHistory', address: key })
    }
  }, [showCommunity])
  const openCommunity = useCallback((community: CommunityChannel) => {
    const key = communityChannel(community.id)
    const wasOpen = communityConvosRef.current.some((c) => c.id === community.id) && !closedCommunitiesRef.current.has(community.id)
    setCommunityClosed(community.id, false)
    setCommunityConvos((prev) => (prev.some((c) => c.id === community.id) ? prev : [communityConversation(community), ...prev]))
    panelSetters.forEach((set) => set(false))
    setChatOpen(true)
    selectChannel(key, wasOpen)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setCommunityClosed, selectChannel])
  const closeCommunity = useCallback((id: string) => {
    const key = communityChannel(id)
    if (driverRef.current != null && !closedCommunities.has(id)) track('chat_conversation_closed')
    setCommunityClosed(id, true)
    setCommunityConvos((prev) => prev.map((c) => (c.id === id ? { ...c, unread: 0, mention: false, members: null, state: null } : c)))
    setDmLines((prev) => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    if (channelRef.current === key) setChannel('Nearby')
  }, [closedCommunities, setCommunityClosed])
  const communityConversations = useMemo(() => {
    const blocked = new Set(friendsData.blocked.map((a) => a.toLowerCase()))
    return communityConvos
      .filter((c) => !closedCommunities.has(c.id))
      .map((c) => {
        const members = c.members?.filter((m) => m.address.toLowerCase() !== chatAccount && !blocked.has(m.address.toLowerCase())) ?? null
        return { ...c, members, online: members?.length ?? 0 }
      })
  }, [communityConvos, closedCommunities, chatAccount, friendsData.blocked])
  const openConversation = useCallback((address: string) => {
    const key = channelKey(address)
    panelSetters.forEach((set) => set(false))
    setChatOpen(true)
    const wasOpen = openTabsRef.current.has(key)
    ensureConversation(key)
    selectChannel(key, wasOpen)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const closeConversation = useCallback((address: string) => {
    const key = channelKey(address)
    if (openTabsRef.current.delete(key) && driverRef.current != null) track('chat_conversation_closed')
    setConversations((prev) => prev.filter((c) => c.address !== key))
    setDmLines((prev) => {
      const next = { ...prev }
      delete next[key]
      return next
    })
    driverRef.current?.send({ kind: 'dmWatch', address: key, on: false })
    if (channelRef.current === key) setChannel('Nearby')
  }, [])
  const deleteHistory = useCallback((address: string) => {
    const key = channelKey(address)
    if (key === 'Nearby') {
      setMessages([])
      setNearbyUnread(0)
      return
    }
    driverRef.current?.send({ kind: 'dmDelete', address: key })
    setDmLines((prev) => ({ ...prev, [key]: [] }))
    driverRef.current?.send({ kind: 'dmHistory', address: key })
  }, [])
  useEffect(() => {
    const ids = new Set(messages.map((l) => l.messageId).filter((id) => id !== ''))
    nearbyIdsRef.current = ids
    setNearbyReactions((prev) => {
      const kept = Object.entries(prev).filter(([id]) => ids.has(id))
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept)
    })
  }, [messages])
  const channelMessages = useMemo(
    () =>
      channel === 'Nearby'
        ? messages.map((l) => (nearbyReactions[l.messageId] != null ? { ...l, reactions: nearbyReactions[l.messageId] } : l))
        : (dmLines[channel] ?? []),
    [messages, nearbyReactions, dmLines, channel]
  )
  const reactInChat = useCallback((messageId: string, emoji: string, remove: boolean, participated?: boolean) => {
    driverRef.current?.send({ kind: 'sendChatReaction', channel: channelRef.current, messageId, emoji, remove, ...(participated !== undefined && { participated }) })
  }, [])
  const sendReaction = useCallback((emoji: string) => {
    driverRef.current?.send({ kind: 'sendReaction', emoji })
  }, [])
  const onReaction = useCallback((listener: (reaction: SituationalReaction) => void) => {
    reactionListeners.current.add(listener)
    return () => {
      reactionListeners.current.delete(listener)
    }
  }, [])
  const bubbleText = useCallback((sender: string, messageId: string, message: string) => {
    driverRef.current?.send({ kind: 'chatBubbleText', sender, messageId, message })
  }, [])

  const menuPageOpen =
    settingsOpen || backpackOpen || communitiesOpen || mapOpen || placesOpen || eventsOpen || shopOpen || galleryOpen || lobbyOpen || createOpen
  chatCoveredRef.current =
    menuPageOpen || emotesOpen || permissionQueue.length > 0 || fatalError != null || (EDITOR_BUILD && editorMode !== 'off')

  const anyPanelOpen =
    menuPageOpen || friendsOpen || profileOpen || notificationsOpen || emotesOpen
  // Everything that can sit over the in-world lobby: Cancel closes these before the lobby.
  const anyPanelOpenExceptLobby =
    settingsOpen || backpackOpen || communitiesOpen || mapOpen || placesOpen || eventsOpen || shopOpen || galleryOpen ||
    friendsOpen || profileOpen || notificationsOpen || emotesOpen
  const toggleFriends = useCallback(() => exclusive(setFriendsOpen), [exclusive])
  const closeFriends = useCallback(() => setFriendsOpen(false), [])
  const friendsVisitReported = useRef(false)
  useEffect(() => {
    if (friendsOpen && !friendsVisitReported.current) track('friends_panel_opened')
    friendsVisitReported.current = friendsOpen
  }, [friendsOpen])
  const loadSettings = useCallback(() => ensure('getSettings'), [ensure])
  const refreshSettings = useCallback(() => send('getSettings'), [send])
  const toggleSettings = useCallback(() => exclusive(setSettingsOpen, () => send('getSettings')), [exclusive, send])
  const toggleProfile = useCallback(() => exclusive(setProfileOpen, () => ensure('getProfile')), [exclusive, ensure])
  const toggleNotifications = useCallback(() => exclusive(setNotificationsOpen, () => send('getNotifications')), [exclusive, send])
  const toggleEmotes = useCallback(() => exclusive(setEmotesOpen, () => ensure('getEmotes')), [exclusive, ensure])
  const toggleBackpack = useCallback(
    () => {
      if (!playerReadyRef.current) return
      exclusive(setBackpackOpen, () => {
        ensure('getWearables')
        ensure('getEmotes')
        ensure('getOutfits')
        driverRef.current?.send({ kind: 'getOwnedNames' })
      })
    },
    [exclusive, ensure]
  )
  const toggleCommunities = useCallback(() => exclusive(setCommunitiesOpen, () => ensure('getCommunities')), [exclusive, ensure])
  const communitiesVisitReported = useRef(false)
  useEffect(() => {
    if (communitiesOpen && !communitiesVisitReported.current) track('open_community_browsers')
    communitiesVisitReported.current = communitiesOpen
  }, [communitiesOpen])
  const loadCommunityBrowse = useCallback((search: string) => {
    communityBrowseWanted.current = { search, page: 1 }
    communityBrowsePage.current = 0
    updateCommunityBrowse(() => ({ search, items: [], total: 0, loading: true, loadingMore: false }))
    driverRef.current?.send({ kind: 'browseCommunities', search, page: 1 })
  }, [updateCommunityBrowse])
  const loadMoreCommunityBrowse = useCallback(() => {
    const current = communityBrowseRef.current
    if (communityBrowseWanted.current != null || current.loading || current.loadingMore) return
    if (communityBrowsePage.current === 0 || current.items.length >= current.total) return
    const page = communityBrowsePage.current + 1
    communityBrowseWanted.current = { search: current.search, page }
    updateCommunityBrowse((prev) => ({ ...prev, loadingMore: true }))
    driverRef.current?.send({ kind: 'browseCommunities', search: current.search, page })
  }, [updateCommunityBrowse])
  const fetchCommunity = useCallback((id: string) => {
    setCommunityError((prev) => (prev?.id === id ? null : prev))
    driverRef.current?.send({ kind: 'getCommunity', id })
  }, [])
  const toggleMap = useCallback(() => exclusive(setMapOpen, () => send('getMap')), [exclusive, send])
  const placesOpenSource = useRef<EventsOpenSource | null>(null)
  const togglePlaces = useCallback((source?: EventsOpenSource) => {
    placesOpenSource.current = typeof source === 'string' ? source : null
    exclusive(setPlacesOpen)
  }, [exclusive])
  useEffect(() => {
    const source = placesOpenSource.current
    placesOpenSource.current = null
    if (placesOpen && source != null) track('places_section_opened', { source })
  }, [placesOpen])
  const closePlaces = useCallback(() => setPlacesOpen(false), [])
  const toggleEvents = useCallback(
    (source?: EventsOpenSource) => {
      eventsOpenSource.current = typeof source === 'string' ? source : null
      exclusive(setEventsOpen)
    },
    [exclusive]
  )
  const closeEvents = useCallback(() => setEventsOpen(false), [])
  const clearEvents = eventsData.clear
  const resetEvents = eventsData.resetAll
  useEffect(() => {
    if (!eventsOpen) {
      clearEvents()
      return
    }
    if (eventsOpenSource.current != null) track('events_section_opened', { source: eventsOpenSource.current })
    eventsOpenSource.current = null
  }, [eventsOpen, clearEvents])
  const eventCommunities = useMemo(() => communityConvos.map((c) => ({ id: c.id, name: c.name, thumbnail: c.thumbnail })), [communityConvos])
  const shopOpenSource = useRef<ShopOpenSource | null>(null)
  const toggleShop = useCallback(
    (source?: ShopOpenSource) => {
      shopOpenSource.current = source === 'start_menu' || source === 'lobby' ? source : null
      exclusive(setShopOpen, () => {
        if (IN_WORLD_SHOP && playerReadyRef.current) ensure('getWearables')
      })
    },
    [exclusive, ensure]
  )
  const showShop = useCallback(
    () =>
      showOnly(setShopOpen, () => {
        if (IN_WORLD_SHOP && playerReadyRef.current) ensure('getWearables')
      }),
    [showOnly, ensure]
  )
  useEffect(() => {
    const source = shopOpenSource.current
    shopOpenSource.current = null
    if (!shopOpen) setShopRequest(null)
    else if (source != null) trackShop('shop_section_opened', { source })
  }, [shopOpen])
  const toggleCreate = useCallback(() => exclusive(setCreateOpen), [exclusive])
  const showCreate = useCallback((open: boolean) => showOnly(open ? setCreateOpen : null), [showOnly])
  const runDebugCommand = useCallback((line: string) =>
    driverRef.current?.command?.(line) ?? Promise.reject(new Error('Engine console unavailable')), [])

  const setClock = useCallback((hours: number, speed: number) => {
    skyboxSentAt.current = Date.now()
    driverRef.current
      ?.command?.(`/time ${hours.toFixed(2)} ${speed}`)
      .catch((e: unknown) => console.warn('[hud] /time failed:', e))
  }, [])
  const toggleSkybox = useCallback(() => setSkyboxOpen((o) => !o), [])
  // How many footers show the time of day: the engine reports it while one does.
  const [skyWatchers, setSkyWatchers] = useState(0)
  const watchSky = useCallback(() => {
    setSkyWatchers((n) => n + 1)
    return () => setSkyWatchers((n) => n - 1)
  }, [])
  const watchingSky = skyWatchers > 0
  const setSkyboxHours = useCallback(
    (hours: number) => {
      setSkyboxHoursState(hours)
      if (skyboxProgressing) return
      skyboxDragged.current = true
      setClock(hours, 0)
    },
    [skyboxProgressing, setClock]
  )
  const setSkyboxProgressing = useCallback(
    (on: boolean) => {
      setSkyboxProgressingState(on)
      // Off freezes the clock at the hour shown, which follows the engine while the footer shows it.
      setClock(skyboxHours, on ? skyboxDaySpeed.current : 0)
    },
    [skyboxHours, setClock]
  )
  // While a footer shows the time of day the engine reports it: at once, then once a second.
  useEffect(() => {
    if (!watchingSky) return
    driverRef.current?.send({ kind: 'watchSkyTime', on: true })
    return () => driverRef.current?.send({ kind: 'watchSkyTime', on: false })
  }, [watchingSky])
  // the slider follows the engine again each time it is shown
  useEffect(() => {
    if (skyboxOpen) skyboxDragged.current = false
  }, [skyboxOpen])
  const toggleGallery = useCallback(() => exclusive(setGalleryOpen), [exclusive])
  const setPhotoModeEnabled = useCallback((enable: boolean, source: PhotoModeSource) => {
    driverRef.current?.send({ kind: 'setPhotoMode', enable, source })
  }, [])
  const takePhoto = useCallback(() => {
    driverRef.current?.send({ kind: 'takePhoto' })
  }, [])
  const loadGalleryPhoto = useCallback((id: string) => {
    driverRef.current?.send({ kind: 'getGalleryPhoto', id })
  }, [])
  const bridgeCall = useCallback(
    <K extends BridgeReply['kind']>(
      kind: K,
      build: (requestId: number) => PageToScene,
      timeoutMs = BRIDGE_CALL_TIMEOUT_MS
    ): Promise<Extract<BridgeReply, { kind: K }> | null> => {
      const driver = driverRef.current
      if (driver == null) return Promise.resolve(null)
      const requestId = ++bridgeRequestRef.current
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          bridgePendingRef.current.delete(requestId)
          resolve(null)
        }, timeoutMs)
        bridgePendingRef.current.set(requestId, (msg) => {
          clearTimeout(timer)
          resolve(msg.kind === kind ? (msg as Extract<BridgeReply, { kind: K }>) : null)
        })
        try {
          driver.send(build(requestId))
        } catch (e) {
          console.error(`[bridge] ${kind} request could not be sent`, e)
          clearTimeout(timer)
          bridgePendingRef.current.delete(requestId)
          resolve(null)
        }
      })
    },
    []
  )
  const fetchGalleryPage = useCallback(
    async (offset: number, limit: number): Promise<ReelPage> => {
      const msg = await bridgeCall('gallery', (requestId) => ({ kind: 'getGallery', requestId, offset, limit }))
      return msg == null
        ? { ok: false, photos: [], total: 0, max: 0 }
        : { ok: msg.ok, photos: msg.photos, total: msg.current, max: msg.max, received: msg.received }
    },
    [bridgeCall]
  )
  const readSignedPlace = useCallback(
    async (id: string): Promise<SignedPlace | null> => (await bridgeCall('place', (requestId) => ({ kind: 'getPlace', requestId, id })))?.place ?? null,
    [bridgeCall]
  )
  const worldAccess = useCallback(
    async (world: string): Promise<WorldAccessVerdict> =>
      (await bridgeCall('worldAccess', (requestId) => ({ kind: 'getWorldAccess', requestId, world }), WORLD_ACCESS_TIMEOUT_MS))?.access ?? 'failed',
    [bridgeCall]
  )
  const openExternalUrl = useCallback(
    async (url: string): Promise<boolean> => (await bridgeCall('externalUrlOpened', (requestId) => ({ kind: 'openExternalUrl', requestId, url })))?.ok === true,
    [bridgeCall]
  )
  const recheckPlatformBan = useCallback(async (): Promise<void> => {
    const signOut = signOuts.current
    if (banRecheckPending.current === signOut) return
    banRecheckPending.current = signOut
    try {
      const ban = (await bridgeCall('platformBanChecked', (requestId) => ({ kind: 'checkPlatformBan', requestId })))?.ban
      if (signOuts.current !== signOut) return
      if (ban == null) {
        setBanConfirmed(platformBanRef.current != null)
        return
      }
      setPlatformBan(ban.banned ? ban : null)
      setBanConfirmed(ban.banned)
    } finally {
      if (banRecheckPending.current === signOut) banRecheckPending.current = null
    }
  }, [bridgeCall])
  const fetchSatelliteTile = useCallback(
    async (path: string): Promise<string | null> => {
      const msg = await bridgeCall('satelliteTile', (requestId) => ({ kind: 'getSatelliteTile', requestId, path }))
      return msg?.ok === true && typeof msg.data === 'string' ? msg.data : null
    },
    [bridgeCall]
  )
  const [loadingTips, setLoadingTips] = useState<LoadingTipAudiences | null>(null)
  useEffect(() => {
    if (!bridgeAnswered) return
    let live = true
    const names = [LOADING_TIPS_FLAG]
    void bridgeCall('featureFlags', (requestId) => ({ kind: 'getFeatureFlags', requestId, names })).then((msg) => {
      const tips = flaggedTips(msg?.flags?.find((flag) => flag.name === LOADING_TIPS_FLAG))
      if (live && tips != null) setLoadingTips(tips)
    })
    return () => {
      live = false
    }
  }, [bridgeAnswered, bridgeCall])
  const loadGalleryWearables = useCallback(
    async (urns: string[]): Promise<Wearable[] | null> => {
      const msg = await bridgeCall('galleryWearables', (requestId) => ({ kind: 'getGalleryWearables', requestId, urns }))
      return msg?.ok === true ? msg.wearables : null
    },
    [bridgeCall]
  )
  const setGalleryPhotoPublic = useCallback(
    async (id: string, isPublic: boolean): Promise<ReelWrite> =>
      (await bridgeCall('galleryWrite', (requestId) => ({ kind: 'setGalleryPhotoPublic', requestId, id, isPublic }))) ?? { ok: false },
    [bridgeCall]
  )
  const removeGalleryPhoto = useCallback(
    async (id: string): Promise<ReelWrite> =>
      (await bridgeCall('galleryWrite', (requestId) => ({ kind: 'deleteGalleryPhoto', requestId, id }), GALLERY_DELETE_TIMEOUT_MS)) ?? { ok: false },
    [bridgeCall]
  )
  const teleport = useCallback((x: number, y: number) => {
    setLobbyOpen(false)
    driverRef.current?.send({ kind: 'teleport', x, y })
  }, [])
  const teleportToPlace = useCallback(
    (x: number, y: number) => {
      if (!isGenesisSatelliteView(satelliteView)) travel({ kind: 'teleport', realm: DEFAULT_REALM, x, y })
      else teleport(x, y)
    },
    [satelliteView, teleport, travel]
  )
  const toggleLobby = useCallback(() => {
    const closing = lobbyOpen && !anyPanelOpenExceptLobby
    setChatOpen(false)
    panelSetters.forEach((set) => set(false))
    setLobbyOpen(!closing)
    if (!closing) {
      setLobbyStageReady(false)
      screenViewed('LOBBY')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lobbyOpen, anyPanelOpenExceptLobby])
  const homeScene = useCallback(() => {
    if (home != null) return home
    const boot = driverRef.current?.homeScene?.() ?? null
    return boot != null && boot.realm === DEFAULT_REALM ? { ...boot, realm: null } : boot
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [home, engineReady])
  const setHomeScene = useCallback((realm: string, parcel: { x: number; y: number }) => {
    setHome({ realm: realm === DEFAULT_REALM ? null : realm, parcel: `${parcel.x},${parcel.y}`, pinned: true })
    driverRef.current?.send({ kind: 'setHomeScene', realm, parcel })
  }, [])
  const clearHomeScene = useCallback(() => {
    setHome({ realm: null, parcel: '0,0', pinned: false })
    driverRef.current?.send({ kind: 'clearHomeScene' })
  }, [])
  useEffect(() => {
    if (!lobby && !lobbyOpen) return
    if (driverRef.current?.homeScene == null) setHome(null)
    driverRef.current?.send({ kind: 'getHomeScene' })
  }, [lobby, lobbyOpen])
  const travelFromLobbyInWorld = useCallback(
    (dest: Destination): boolean => {
      if (dest == null) {
        const home = homeScene()
        if (home == null) return false
        const [x, y] = home.parcel.split(',').map(Number)
        travel({ kind: 'teleport', realm: home.realm ?? DEFAULT_REALM, x, y })
      } else if (dest.kind === 'parcel') teleportToPlace(dest.x, dest.y)
      else {
        const [x, y] = (dest.position ?? '').split(',').map(Number)
        if (Number.isFinite(x) && Number.isFinite(y)) travel({ kind: 'teleport', realm: dest.realm, x, y })
        else travel({ kind: 'changeRealm', realm: dest.realm })
      }
      setLobbyOpen(false)
      return true
    },
    [homeScene, teleportToPlace, travel]
  )
  const setMinimapConfig = useCallback(
    (config: { style: MinimapStyle; rotation: MinimapRotation; visibleMeters: number }) => {
      expectMinimapCamera({ style: config.style === 'imposters' })
      driverRef.current?.send({ kind: 'minimapConfig', ...config })
    },
    [expectMinimapCamera]
  )
  const loadPermissionRules = useCallback(() => {
    const scene = currentScene.current
    if (scene != null) driverRef.current?.send({ kind: 'getPermissionRules', scene })
  }, [])

  const answerPermission = (subject: Omit<VisitAnswer, 'allowed'>, allow: boolean, level: PermissionRuleLevel): void => {
    const key = `${subject.scene}|${subject.ty}`
    answeredPermissions.current.set(key, level === 'visit' ? allow : null)
    const others = (u: VisitAnswer[]): VisitAnswer[] => u.filter((e) => !(e.scene === subject.scene && e.ty === subject.ty))
    const answer: VisitAnswer = { ty: subject.ty, sceneName: subject.sceneName, scene: subject.scene, realm: subject.realm, allowed: allow }
    setVisitAnswers((u) => (level === 'visit' ? [...others(u), answer] : others(u)))
    setTriggeredPermissions((t) => t.filter((e) => !(e.scene === subject.scene && e.ty === subject.ty)))
    setRefusedTypes((r) => r.filter((ty) => ty !== subject.ty))
    setSeenDenied((s) => s.filter((ty) => ty !== subject.ty))
  }

  const setPermissionRule = useCallback(
    (subject: PermissionSubject, allow: boolean, level: PermissionRuleLevel) => {
      driverRef.current?.send({ kind: 'permissionRule', ty: subject.ty, level, allow, scene: subject.scene, realm: subject.realm })
      answerPermission(subject, allow, level)
      loadPermissionRules()
    },
    [loadPermissionRules]
  )

  const clearPermissionRule = useCallback(
    (subject: PermissionSubject) => {
      if (subject.scope !== 'visit') {
        driverRef.current?.send({ kind: 'permissionRule', ty: subject.ty, level: subject.scope, allow: null, scene: subject.scene, realm: subject.realm })
      }
      answeredPermissions.current.delete(`${subject.scene}|${subject.ty}`)
      setVisitAnswers((u) => u.filter((e) => !(e.scene === subject.scene && e.ty === subject.ty)))
      setTriggeredPermissions((t) => t.filter((e) => !(e.scene === subject.scene && e.ty === subject.ty)))
      setRefusedTypes((r) => r.filter((ty) => ty !== subject.ty))
      setSeenDenied((s) => s.filter((ty) => ty !== subject.ty))
      loadPermissionRules()
    },
    [loadPermissionRules]
  )

  const resetPermissions = useCallback(() => {
    driverRef.current?.send({ kind: 'resetPermissions' })
    answeredPermissions.current.clear()
    setVisitAnswers([])
    setTriggeredPermissions([])
    setRefusedTypes([])
    setSeenDenied([])
    skipRefusal.current.clear()
    loadPermissionRules()
  }, [loadPermissionRules])

  const markPermissionsSeen = useCallback(() => setSeenDenied(refusedTypes), [refusedTypes])
  const unseenDenied = refusedTypes.filter((ty) => !seenDenied.includes(ty)).length

  const resolvePermission = useCallback(
    (id: number, allow: boolean, level: PermissionLevelChoice) => {
      setPermissionQueue((q) => {
        const req = q.find((r) => r.id === id)
        if (req) {
          if (level === 'once') answeredPermissions.current.set(`${req.scene}|${req.ty}`, null)
          else answerPermission({ ty: req.ty, sceneName: req.sceneName, scene: req.scene, realm: req.realm }, allow, level)
          if (!allow) skipRefusal.current.add(`${req.scene}|${req.ty}`)
          driverRef.current?.send({ kind: 'permissionResolve', id, ty: req.ty, allow, level, scene: req.scene, realm: req.realm })
          if (level === 'visit') {
            const same = q.filter((r) => r.id !== id && r.scene === req.scene && r.ty === req.ty)
            for (const r of same) driverRef.current?.send({ kind: 'permissionResolve', id: r.id, ty: r.ty, allow, level, scene: r.scene, realm: r.realm })
            return q.filter((r) => r.id !== id && !same.includes(r))
          }
        }
        return q.filter((r) => r.id !== id)
      })
    },
    []
  )
  const ownConsoleCommand = useCallback((command: string, args: string[]) => {
    ownConsoleCommands.current.push([command, ...args].join(' '))
    driverRef.current?.send({ kind: 'consoleCommand', command, args })
  }, [])
  const setUiHidden = useCallback(
    (next: UiHidden) => {
      const prev = uiHiddenRef.current
      if (prev === next) return
      uiHiddenRef.current = next
      setUiHiddenState(next)
      if ((prev === 'all') !== (next === 'all')) ownConsoleCommand('show_ui', ['all', next === 'all' ? 'false' : 'true'])
      showHideUiToast(next, keyHintFor(getBindingsSnapshot(), 'HideUi') ?? 'U')
    },
    [ownConsoleCommand]
  )
  showUiRef.current = () => setUiHidden('none')
  const stopPortable = useCallback((hash: string) => ownConsoleCommand('stop_portable', [hash]), [ownConsoleCommand])
  const restartSmartWearable = useCallback((urn: string) => ownConsoleCommand('smart_wearable', ['restart', urn]), [ownConsoleCommand])
  const resolveWorldPassword = useCallback((password: string | null) => {
    setWorldPassword((p) => {
      if (p == null) return p
      driverRef.current?.send({ kind: 'worldPasswordResolve', password })
      return null
    })
  }, [])
  const runPendingLogin = useCallback((driver: NonNullable<typeof driverRef.current>): void => {
    const login = pendingLogin.current
    pendingLogin.current = null
    const type = pendingLoginType.current
    pendingLoginType.current = null
    const fresh = pendingFreshLogin.current
    pendingFreshLogin.current = false
    const signOut = signOuts.current
    const stale = (): boolean => {
      if (signOuts.current === signOut) return false
      setBusy(false)
      return true
    }
    Promise.resolve(login?.(driver))
      .then((address) => {
        if (stale()) {
          if (login != null) driver.logout().catch((e: Error) => console.error('[session] logout failed', e))
          return
        }
        if (type != null) {
          setAcceptedLogin({ address: address || null })
          lastLoginType.current = type === 'stored' ? storedLoginType(storedRef.current) : type
          if (boot.current.autoLogin == null) setSignedInAs(lastLoginType.current)
          screenViewed('AUTH_SUCCESS', { login_type: lastLoginType.current })
          if (boot.current.autoLogin !== 'unattended' && hudLoginPending.current == null) {
            if (fresh) authReturn.current = false
            const method = lastLoginType.current === 'guest'
              ? (boot.current.autoLogin === 'guest' ? 'EPHEMERAL_GUEST' : 'GUEST')
              : type === 'fully_registered' ? 'EMAIL_OTP' : 'ANY'
            resolveLogin({ cached: type === 'stored' && !fresh, method }, welcomeShown())
          }
        }
        if (login != null) driver.send({ kind: 'getHomeScene' })
        welcomeLink.current = urlDestination.current
        urlDestination.current = null
        if (login != null && hudStored.current != null) hudStored.current.landed = true
        if (login != null && hudLoginPending.current != null) {
          hudLoginPending.current.landed = true
          hudLoginPending.current.welcomeAwaited = welcomeShown()
          setHudLoginTick((n) => n + 1)
        }
        setBusy(false)
        if (welcomeShown()) askWelcome(driver)
      })
      .catch((e: unknown) => {
        console.error('[login] post-launch login failed:', e)
        if (boot.current.autoLogin !== 'unattended' && stale()) return
        restoreHudSignIn()
        // The engine driver rejects with a RAW STRING (wasm-bindgen JsValue), not an Error —
        // e.message would be undefined and the login screen would show no error at all.
        const msg = e instanceof Error ? e.message : String(e)
        screenViewed('AUTH_ERROR', { error: msg })
        settleHudLogin(new Error(msg !== '' ? msg : 'Login failed'))
        if (boot.current.autoLogin === 'unattended') {
          const run = unattendedRun()
          if (run != null && driverRef.current != null) run.loginFailed(driverRef.current, `sign-in failed: ${msg}`)
          return
        }
        setError(msg !== '' ? msg : 'Login failed')
        setBusy(false)
        setSubmitted(false)
        setDestinationPicked(false)
        setLobby(false)
        setWelcomePending(false)
        guestPick.current = null
        setStatus('sign-in-or-guest')
      })
  }, [])

  const launchEngine = useCallback(
    (driver: NonNullable<typeof driverRef.current>, realm: string, position?: string, host?: LaunchHostOptions): boolean => {
      bootPollStop.current = false
      driver.clearEnginePanic?.()
      try {
        driver.launch?.(realm, position, host)
      } catch (e) {
        // A boot-time engine panic throws synchronously out of launch() (a generic "unreachable"
        // wasm trap). The readable message is captured on the engine via enginePanic().
        const panic = driverRef.current?.enginePanic?.()?.message
        setFatalError({ message: panic ?? (e as Error)?.message ?? 'The engine failed to start.', source: 'launch' })
        driverRef.current?.clearEnginePanic?.()
        setBusy(false)
        return false
      }
      launchedRef.current = true
      // A boot panic can also surface a frame or two AFTER launch() returns (async wasm init / OnceCell)
      // — launch() returns normally, so poll the panic hook during boot and raise it as a FATAL 'launch'
      // error, not the dismissable 'runtime' crash the heartbeat watchdog would otherwise mislabel it as.
      // Stops on world-entry (bootPollStop) or after the window elapses.
      let polls = 0
      const pollPanic = (): void => {
        if (bootPollStop.current) return
        const panic = driverRef.current?.enginePanic?.()?.message
        if (panic != null) {
          setFatalError((prev) => prev ?? { message: panic, source: 'launch' })
          driverRef.current?.clearEnginePanic?.()
          return
        }
        if (++polls < 24) pollTimer.current = setTimeout(pollPanic, 250)
      }
      pollTimer.current = setTimeout(pollPanic, 250)
      return true
    },
    []
  )

  useEffect(() => {
    if (engineReady && urlDestination.current != null) setAvatarLoaded(true)
  }, [engineReady])

  useEffect(() => {
    const driver = driverRef.current
    if (!engineReady || submitted || status !== 'sign-in-or-guest' || driver?.launch == null || launchedRef.current) return
    if (urlDestination.current != null || boot.current.autoLogin != null) return
    const home = driver.homeScene?.()
    launchEngine(driver, home?.realm ?? DEFAULT_REALM, home?.parcel ?? '0,0', { holdWorld: true })
  }, [engineReady, submitted, status, launchEngine])

  const travelInPlace = useCallback(
    (driver: NonNullable<typeof driverRef.current>, dest: Destination): void => {
      const sendParcel = (x: number, y: number): void => {
        if (playerReadyRef.current) driver.send({ kind: 'teleport', x, y })
        else pendingParcel.current = { x, y }
      }
      if (dest?.kind === 'world') {
        travel({ kind: 'changeRealm', realm: dest.realm })
        const [x, y] = (dest.position ?? '').split(',').map(Number)
        if (Number.isFinite(x) && Number.isFinite(y)) sendParcel(x, y)
      } else if (dest?.kind === 'parcel') {
        sendParcel(dest.x, dest.y)
      }
    },
    [travel]
  )

  // Leaving the lobby. The engine is holding the world on its boot realm (native holds whenever
  // the lobby shows, see src/lib.rs), and only a realm change releases it, so every destination
  // names its realm (Skip goes home).
  const travelFromLobby = useCallback(
    (dest: Destination): void => {
      if (dest == null) {
        const home = homeScene()
        const [x, y] = (home?.parcel ?? '0,0').split(',').map(Number)
        travel({ kind: 'teleport', realm: home?.realm ?? DEFAULT_REALM, x, y })
      } else if (dest.kind === 'parcel') {
        travel({ kind: 'teleport', realm: DEFAULT_REALM, x: dest.x, y: dest.y })
      } else {
        const [x, y] = (dest.position ?? '').split(',').map(Number)
        if (Number.isFinite(x) && Number.isFinite(y)) travel({ kind: 'teleport', realm: dest.realm, x, y })
        else travel({ kind: 'changeRealm', realm: dest.realm })
      }
    },
    [homeScene, travel]
  )
  const releaseLink = useCallback(() => {
    const dest = heldDest.current
    heldDest.current = undefined
    welcomeLink.current = null
    if (dest !== undefined && !lobbyRef.current) travelFromLobby(dest)
  }, [travelFromLobby])
  const releaseLinkRef = useRef(releaseLink)
  releaseLinkRef.current = releaseLink

  const pickDestination = useCallback((dest: Destination): boolean => {
    const driver = driverRef.current
    if (driver == null) return false
    if (lobbyRef.current && busyRef.current) return false
    setDestinationPicked(true)
    setAvatarLoaded(true)
    if (lobbyRef.current) {
      travelFromLobby(dest)
      return true
    }
    setBusy(true)

    // Boot the engine straight at the chosen destination, then run the deferred login. `engine_run`
    // is heavy and runs on the shared main thread, so defer it a paint (rAF, setTimeout fallback) so
    // the loading overlay is on screen before the freeze — same trick as the login loader. Run once.
    const signOut = signOuts.current
    let ran = false
    const run = (): void => {
      // Bail if the session unmounted during the deferred kick — cleanup nulls driverRef, so this
      // guards against launching on a disposed driver (the rAF/timeout aren't otherwise cancellable).
      if (ran || driverRef.current == null) return
      ran = true
      if (signOuts.current !== signOut) return setBusy(false)
      if (driver.launch == null) {
        travelInPlace(driver, dest)
        runPendingLogin(driver)
        return
      }
      let launched: boolean
      if (dest == null) {
        const home = driver.homeScene?.()
        launched = launchEngine(driver, home?.realm ?? DEFAULT_REALM, home?.parcel ?? '0,0', holdForTerms(driver, dest))
      } else if (dest.kind === 'world') launched = launchEngine(driver, dest.realm, dest.position, holdForTerms(driver, dest))
      else launched = launchEngine(driver, DEFAULT_REALM, `${dest.x},${dest.y}`, holdForTerms(driver, dest))
      if (launched) runPendingLogin(driver)
      else {
        restoreHudSignIn()
        settleHudLogin(new Error('the engine failed to launch'))
      }
    }
    requestAnimationFrame(() => requestAnimationFrame(run))
    setTimeout(run, 60)
    return true
  }, [launchEngine, runPendingLogin, travelFromLobby, travelInPlace, settleHudLogin, restoreHudSignIn])
  const pickDestinationRef = useRef<(dest: Destination) => boolean>(() => false)
  pickDestinationRef.current = pickDestination
  const boot = useRef(bootMode())
  const welcomeShown = (): boolean =>
    !boot.current.hideHud && boot.current.autoLogin !== 'guest' && boot.current.autoLogin !== 'unattended'
  const holdForTerms = (driver: LoginDriver, dest: Destination): LaunchHostOptions | undefined => {
    if (!welcomeShown() || new URLSearchParams(location.search).has('preview') || driver.termsAccepted?.() !== false) return undefined
    heldDest.current = dest
    return { holdWorld: true }
  }
  const urlDestination = useRef<Destination>(
    (() => {
      const q = new URLSearchParams(location.search)
      const raw = q.get('position')
      const [x, y] = raw?.split(',').map((n) => parseInt(n.trim(), 10)) ?? []
      const hasPosition = Number.isFinite(x) && Number.isFinite(y)
      const realm = entryRealm(q)
      if (realm != null) return { kind: 'world', realm, position: hasPosition ? `${x},${y}` : undefined }
      if (hasPosition) return { kind: 'parcel', x, y }
      if (boot.current.hideHud) return { kind: 'parcel', x: 0, y: 0 }
      const run = boot.current.autoLogin === 'unattended' ? unattendedRun() : null
      if (run != null) return run.destination
      if (editorEntry(location.search).open) return { kind: 'parcel', x: 0, y: 0 }
      return null
    })()
  )
  const validatingRealm = useRef<number | null>(null)
  useEffect(() => {
    if (!submitted || destinationPicked || urlDestination.current == null) return
    const dest = urlDestination.current
    if (dest.kind === 'world' && driverRef.current?.launch == null) {
      pickDestination(null)
      return
    }
    if (dest.kind === 'world' && boot.current.autoLogin === 'unattended') {
      pickDestination(dest)
      return
    }
    if (dest != null && dest.kind === 'world') {
      if (validatingRealm.current === signOuts.current) return
      const signOut = signOuts.current
      validatingRealm.current = signOut
      checkRealm(dest.realm)
        .then((result) => {
          if (signOuts.current !== signOut) return
          if (result === 'ok') pickDestination(dest)
          else {
            urlDestination.current = null
            setFatalError({ message: realmCheckMessage(dest.realm, result), source: 'realm' })
            const runners = hudStored.current != null && !hudStored.current.landed
            restoreHudSignIn()
            settleHudLogin(new Error(realmCheckMessage(dest.realm, result)))
            if (runners) {
              guestPick.current = null
              pendingLogin.current = null
              pendingLoginType.current = null
              setSubmitted(false)
              submittedRef.current = false
            }
          }
        })
        .finally(() => {
          if (validatingRealm.current === signOut) validatingRealm.current = null
        })
      return
    }
    pickDestination(dest)
  }, [submitted, destinationPicked, pickDestination, settleHudLogin, restoreHudSignIn])
  const applyEquippedOptimistic = useCallback((urns: string[]) => {
    const matches = (u: string, urn: string): boolean => u === urn || u.startsWith(`${urn}:`)
    setCatalogItems((list) => list.map((w) => ({ ...w, equipped: urns.some((u) => matches(u, w.urn)) })))
    setEquippedWearables((prev) => {
      const pool = new Map<string, Wearable>([...catalogItemsRef.current, ...prev].map((w) => [w.urn, w]))
      return urns
        .map((u): Wearable | null => {
          const w = pool.get(u) ?? [...pool.values()].find((x) => u.startsWith(`${x.urn}:`))
          return w != null ? { ...w, equipped: true } : null
        })
        .filter((w): w is Wearable => w != null)
    })
  }, [])
  const equipWearables = useCallback((urns: string[]) => {
    driverRef.current?.send({ kind: 'equip', urns })
    applyEquippedOptimistic(urns)
  }, [applyEquippedOptimistic])
  const retrySave = useCallback(() => {
    setSaveError(null)
    driverRef.current?.send({ kind: 'commitAvatar', source: backpackSource.current })
  }, [])
  const revertSave = useCallback(() => {
    setSaveError(null)
    driverRef.current?.send({ kind: 'revertAvatar' })
    send('getWearables')
    send('getEmotes')
  }, [send])
  const backpackWasOpen = useRef(false)
  useEffect(() => {
    if (!backpackWasOpen.current && backpackOpen) {
      backpackSource.current = lobbyOpen || (lobby && !destinationPicked) ? 'lobby' : 'explore'
      track('backpack_opened', { source: backpackSource.current })
    }
    if (backpackWasOpen.current && !backpackOpen) {
      driverRef.current?.send({ kind: 'resetOutfitHistory' })
      driverRef.current?.send({ kind: 'restoreOutfitPreview' })
      driverRef.current?.send({ kind: 'commitAvatar', source: backpackSource.current })
      setOutfitHistory(NO_OUTFIT_HISTORY)
    }
    backpackWasOpen.current = backpackOpen
  }, [backpackOpen, destinationPicked, lobby, lobbyOpen])
  const setAvatarColor = useCallback((target: AvatarColorTarget, hex: string) => {
    setAvatarColors((prev) => ({ ...prev, [target]: hex }))
    driverRef.current?.send({ kind: 'setAvatarColor', target, color: hexToColor3(hex) })
  }, [])
  const previewWearables = useCallback((urns: string[] | null) => {
    driverRef.current?.send({ kind: 'previewAvatar', urns })
  }, [])
  const focusPreview = useCallback((focus: PreviewFocus) => {
    driverRef.current?.send({ kind: 'previewFocus', focus })
  }, [])
  const stagePreview = useCallback((rect: { x: number; y: number; width: number; height: number } | null, framing?: PreviewStageFraming) => {
    driverRef.current?.send(framing != null ? { kind: 'previewStage', rect, framing } : { kind: 'previewStage', rect })
  }, [])
  const nametagPreview = useCallback((nametag: PreviewNametag | null) => {
    driverRef.current?.send({ kind: 'previewNametag', nametag })
  }, [])
  const emotePreview = useCallback((urn: string | null) => {
    driverRef.current?.send({ kind: 'previewEmote', urn })
  }, [])
  const rotatePreview = useCallback((degrees: number) => {
    driverRef.current?.send({ kind: 'previewRotate', degrees })
  }, [])
  const [passportPreviewState, setPassportPreviewState] = useState<{ id: number; state: 'ready' | 'failed' } | null>(null)
  const sendPassportPreview = useCallback((msg: PassportPreviewMessage) => {
    driverRef.current?.send(msg)
  }, [])
  const passportPreview = useMemo(() => ({ send: sendPassportPreview, state: passportPreviewState }), [sendPassportPreview, passportPreviewState])
  const turnLobbyAvatar = useCallback((degrees: number) => {
    driverRef.current?.send({ kind: 'previewRotate', degrees, stage: 'lobby' })
  }, [])
  const zoomPreview = useCallback((zoom: number, anchor: number) => {
    driverRef.current?.send({ kind: 'previewZoom', zoom, anchor })
  }, [])
  const scrollPreview = useCallback((delta: number) => {
    driverRef.current?.send({ kind: 'previewScroll', delta })
  }, [])
  const panPreview = useCallback((dy: number) => {
    driverRef.current?.send({ kind: 'previewPan', dy })
  }, [])
  const setForceRender = useCallback((categories: string[]) => {
    setForceRenderState(categories)
    driverRef.current?.send({ kind: 'setForceRender', categories })
  }, [])
  const queryCatalog = useCallback((q: CatalogQuery) => {
    catalogReqId.current += 1
    lastCatalogQuery.current = q
    setCatalogLoading(true)
    driverRef.current?.send({ kind: 'catalogQuery', catalog: 'wearables', requestId: catalogReqId.current, ...q })
  }, [])
  const retryCatalog = useCallback(() => {
    if (lastCatalogQuery.current != null) queryCatalog(lastCatalogQuery.current)
  }, [queryCatalog])
  const queryGifting = useCallback(
    async (q: GiftingQuery): Promise<GiftingPageMessage> =>
      (await bridgeCall('giftingPage', (requestId) => ({ kind: 'giftingQuery', requestId, ...q }))) ?? {
        kind: 'giftingPage',
        catalog: q.catalog,
        items: [],
        total: 0,
        equipped: [],
        failed: true,
        requestId: 0
      },
    [bridgeCall]
  )
  const saveOutfit = useCallback((slot: number) => {
    const driver = driverRef.current
    if (driver == null) return
    setOutfitOperation({ slot, action: 'save' })
    driver.send({ kind: 'saveOutfit', slot })
  }, [])
  const deleteOutfit = useCallback((slot: number) => {
    const driver = driverRef.current
    if (driver == null) return
    setOutfitOperation({ slot, action: 'delete' })
    driver.send({ kind: 'deleteOutfit', slot })
  }, [])
  const dismissOutfitError = useCallback(() => setOutfitFailure(null), [])
  const extraSlotCount = outfits.outfits.filter((o) => o.slot >= 5).length
  const extraOutfitSlots =
    extraSlotCount > 0 || (ownedNamesKnown ? ownedNames.length > 0 : outfits.namesForExtraSlots.length > 0)
  const extraSlotsWithoutName = ownedNamesKnown && ownedNames.length === 0 && extraSlotCount > 0
  const warnAboutClearingExtraOutfits = extraSlotsWithoutName && extraSlotCount > 1
  let outfitError: string | null = null
  if (outfitFailure != null) {
    outfitError = OUTFIT_FAILED_MESSAGE[outfitFailure.action]
    if (extraSlotsWithoutName) {
      if (outfitFailure.action !== 'delete' || outfitFailure.slot < 5) {
        outfitError = OUTFIT_FAILED_MESSAGE.extraSlotWithoutName
      } else if (warnAboutClearingExtraOutfits) {
        outfitError = OUTFIT_FAILED_MESSAGE.deleteExtraWithoutName
      }
    }
  }
  const equipOutfit = useCallback((slot: number) => {
    const driver = driverRef.current
    if (driver == null) return
    setOutfitEquipping(slot)
    driver.send({ kind: 'equipOutfit', slot })
  }, [])
  const previewOutfit = useCallback((slot: number) => {
    const driver = driverRef.current
    if (driver == null) return
    setOutfitEquipping(slot)
    driver.send({ kind: 'previewOutfit', slot })
  }, [])
  const restoreOutfitPreview = useCallback(() => {
    driverRef.current?.send({ kind: 'restoreOutfitPreview' })
  }, [])
  const showOutfits = useCallback((shown: boolean) => {
    driverRef.current?.send({ kind: 'showOutfits', shown })
  }, [])
  const randomizeOutfit = useCallback(() => {
    driverRef.current?.send({ kind: 'randomizeOutfit' })
  }, [])
  const undoOutfit = useCallback(() => {
    driverRef.current?.send({ kind: 'undoOutfit' })
  }, [])
  const redoOutfit = useCallback(() => {
    driverRef.current?.send({ kind: 'redoOutfit' })
  }, [])
  const createCommunity = useCallback((input: CreateCommunityInput) => {
    communitySaveInFlight.current = true
    pendingCommunityPicture.current = null
    setCommunitySave({ status: 'saving' })
    driverRef.current?.send({ kind: 'createCommunity', ...input })
  }, [])
  const updateCommunity = useCallback((input: UpdateCommunityInput) => {
    communitySaveInFlight.current = true
    pendingCommunityPicture.current = input.thumbnail != null ? { id: input.id, picture: input.thumbnail } : null
    setCommunitySave({ status: 'saving' })
    driverRef.current?.send({ kind: 'updateCommunity', ...input })
  }, [])
  const clearCommunitySave = useCallback(() => {
    communitySaveInFlight.current = false
    pendingCommunityPicture.current = null
    setCommunitySave(null)
  }, [])
  const loadCommunityPlaceOptions = useCallback((communityId?: string) => {
    placeOptionsWanted.current = communityId ?? ''
    setCommunityPlaceOptions(null)
    driverRef.current?.send({ kind: 'getCommunityPlaceOptions', ...(communityId != null ? { communityId } : {}) })
  }, [])
  const clearCommunityPlaceOptions = useCallback(() => {
    placeOptionsWanted.current = null
    setCommunityPlaceOptions(null)
  }, [])
  const deleteCommunity = useCallback((id: string) => {
    setCommunityError(null)
    driverRef.current?.send({ kind: 'deleteCommunity', id })
  }, [])
  const removeCommunityPlace = useCallback((id: string, placeId: string) => {
    setCommunityError(null)
    driverRef.current?.send({ kind: 'removeCommunityPlace', id, placeId })
  }, [])
  const communityMemberAction = useCallback((id: string, address: string, action: CommunityMemberAction) => {
    setCommunityError(null)
    driverRef.current?.send({ kind: 'communityMemberAction', id, address, action })
  }, [])
  const joinCommunity = useCallback((id: string) => {
    setCommunityError(null)
    driverRef.current?.send({ kind: 'joinCommunity', id })
  }, [])
  const requestToJoinCommunity = useCallback((id: string) => {
    setCommunityError(null)
    driverRef.current?.send({ kind: 'requestToJoinCommunity', id })
  }, [])
  const cancelJoinRequest = useCallback((id: string, requestId: string) => {
    setCommunityError(null)
    driverRef.current?.send({ kind: 'cancelJoinRequest', id, requestId })
  }, [])
  const leaveCommunity = useCallback((id: string) => {
    setCommunityError(null)
    driverRef.current?.send({ kind: 'leaveCommunity', id })
  }, [])
  const loadCommunityInvites = useCallback(() => {
    driverRef.current?.send({ kind: 'getCommunityInvites' })
  }, [])
  const loadCommunityInvitesCount = useCallback(() => {
    driverRef.current?.send({ kind: 'getCommunityInvitesCount' })
  }, [])
  const manageCommunityRequest = useCallback((id: string, requestId: string, intention: 'accepted' | 'rejected' | 'cancelled', address?: string) => {
    if (answering.current.has(requestId)) return
    answering.current.add(requestId)
    driverRef.current?.send({ kind: 'manageCommunityRequest', id, requestId, intention, ...(address != null ? { address } : {}) })
  }, [])
  const setOpenCard = useCallback((id: string | null) => {
    openCard.current = id
  }, [])
  const loadMemberSection = useCallback((id: string, section: CommunityMemberSection) => {
    driverRef.current?.send({ kind: 'getCommunityMemberSection', id, section })
  }, [])
  const loadInvitable = useCallback((address: string) => {
    invitableWanted.current = address
    setInvitable(null)
    driverRef.current?.send({ kind: 'getInvitableCommunities', address })
  }, [])
  const loadCommunityPosts = useCallback((id: string) => {
    communityPostsPage.current = 0
    updateCommunityPosts(() => ({ id, posts: [], total: 0, loading: true, loadingMore: false, posting: false, posted: 0, liking: [], deleting: [] }))
    driverRef.current?.send({ kind: 'getCommunityPosts', id, page: 1 })
  }, [updateCommunityPosts])
  const loadMoreCommunityPosts = useCallback(() => {
    const current = communityPostsRef.current
    if (current == null || current.loading || current.loadingMore) return
    if (communityPostsPage.current === 0 || current.posts.length >= current.total) return
    updateCommunityPosts((prev) => (prev == null ? prev : { ...prev, loadingMore: true }))
    driverRef.current?.send({ kind: 'getCommunityPosts', id: current.id, page: communityPostsPage.current + 1 })
  }, [updateCommunityPosts])
  const createCommunityPost = useCallback((id: string, content: string) => {
    const current = communityPostsRef.current
    if (current == null || current.id !== id || current.posting) return
    updateCommunityPosts((prev) => (prev == null ? prev : { ...prev, posting: true }))
    driverRef.current?.send({ kind: 'createCommunityPost', id, content })
  }, [updateCommunityPosts])
  const deleteCommunityPost = useCallback((id: string, postId: string) => {
    const current = communityPostsRef.current
    if (current == null || current.id !== id || current.deleting.includes(postId)) return
    updateCommunityPosts((prev) => (prev == null ? prev : { ...prev, deleting: [...prev.deleting, postId] }))
    driverRef.current?.send({ kind: 'deleteCommunityPost', id, postId })
  }, [updateCommunityPosts])
  const likeCommunityPost = useCallback((id: string, postId: string, like: boolean) => {
    const current = communityPostsRef.current
    if (current == null || current.id !== id || current.liking.includes(postId)) return
    updateCommunityPosts((prev) => (prev == null ? prev : { ...prev, liking: [...prev.liking, postId] }))
    driverRef.current?.send({ kind: 'likeCommunityPost', id, postId, like })
  }, [updateCommunityPosts])
  const unbanCommunityMember = useCallback((id: string, address: string) => {
    driverRef.current?.send({ kind: 'unbanCommunityMember', id, address })
  }, [])
  const inviteToCommunity = useCallback((id: string, address: string) => {
    driverRef.current?.send({ kind: 'inviteToCommunity', id, address })
  }, [])
  const loadCommunityDetail = useCallback((id: string) => {
    if (detailWanted.current !== id) setMemberSections({})
    detailWanted.current = id
    setCommunityDetail(null)
    driverRef.current?.send({ kind: 'getCommunityDetail', id })
  }, [])
  const playEmote = useCallback((urn: string) => {
    driverRef.current?.send({ kind: 'triggerEmote', urn })
    setEmotesOpen(false)
  }, [])
  const equipEmote = useCallback((slot: number, urn: string) => {
    const driver = driverRef.current
    if (driver == null) return
    driver.send({ kind: 'equipEmote', slot, urn })
    const emote = emotes.find((e) => e.urn === urn)
    if (emote != null && emote.slot !== slot) {
      track('equipped_emote', {
        item_id: urn,
        is_base: !urn.startsWith('urn:') || urn.startsWith('urn:decentraland:off-chain:'),
        name: emote.name,
        emote_index: slot,
        source: 'backpack'
      })
    }
    setEmotes((list) =>
      list.map((e) => {
        if (e.urn === urn) return { ...e, slot }
        if (e.slot === slot) return { ...e, slot: undefined }
        return e
      })
    )
  }, [emotes])
  const voiceChatAct = useCallback((action: VoiceChatActionWire) => {
    driverRef.current?.send({ kind: 'voiceChatAction', action })
  }, [])
  const sceneVoiceChat = useMemo(
    () => (scenePlace == null ? null : streamHere(activeVoiceChats, scenePlace.parcel, scenePlace.realm)),
    [activeVoiceChats, scenePlace]
  )
  const toggleMic = useCallback(() => {
    setMic((m) => {
      driverRef.current?.send({ kind: 'setMic', enabled: !m.enabled })
      return { ...m, enabled: !m.enabled }
    })
  }, [])
  const setNearbyMute = useCallback((address: string, muted: boolean) => {
    const wallet_id = address.toLowerCase()
    if (nearbyMutedRef.current.has(wallet_id) === muted) return
    const next = new Set(nearbyMutedRef.current)
    if (muted) next.add(wallet_id)
    else next.delete(wallet_id)
    applyNearbyMuted(next)
    track('nearby_voice_user_mute', { wallet_id, is_muted: muted })
    driverRef.current?.send({ kind: 'setNearbyMute', address: wallet_id, muted })
  }, [])
  const markNotificationsRead = useCallback(() => {
    const unreadIds = notifications.filter((n) => !n.read).map((n) => n.id)
    if (unreadIds.length === 0) return
    driverRef.current?.send({ kind: 'markNotificationsRead', ids: unreadIds })
    setNotifications((prev) => prev.map((n) => (n.read ? n : { ...n, read: true })))
  }, [notifications])
  const requestOwnedNames = useCallback(() => {
    driverRef.current?.send({ kind: 'getOwnedNames' })
  }, [])
  startProfileSaveRef.current = (edit: ProfileEdit, quiet: boolean, address = profileRef.current?.address.toLowerCase() ?? ''): void => {
    const current = profileRef.current
    const requestId = nextRequestId()
    profileSubmit.current = { address, quiet, requestId, nameBefore: edit.name != null ? current?.name : undefined }
    if (!quiet) {
      setProfileSaveError(null)
      setProfileSaving(true)
    }
    const next = current != null ? applyProfileEdit(current, edit, ownedNamesRef.current) : current
    profileRef.current = next
    setProfile(next)
    beginProfileSave(address, (mine) => applyProfileEdit(mine, edit, ownedNamesRef.current))
    const info = edit.infoPatch !== undefined && next != null ? next.info ?? {} : undefined
    driverRef.current?.send({ kind: 'saveProfile', requestId, address, ...edit, info })
  }
  const queueOrStartProfileSave = useCallback((edit: ProfileEdit, quiet: boolean) => {
    if (!profileSubmit.current) {
      startProfileSaveRef.current(edit, quiet)
      return
    }
    const waiting = queuedProfileEditRef.current
    const merged = { ...waiting?.edit, ...edit }
    if (waiting?.edit.infoPatch && edit.infoPatch) merged.infoPatch = { ...waiting.edit.infoPatch, ...edit.infoPatch }
    queuedProfileEditRef.current = { edit: merged, quiet: (waiting?.quiet ?? true) && quiet }
    if (!quiet) {
      setProfileSaveError(null)
      setProfileSaving(true)
    }
  }, [])
  const saveProfile = useCallback((edit: ProfileEdit) => queueOrStartProfileSave(edit, false), [queueOrStartProfileSave])
  const saveNameColor = useCallback(
    (nameColor: NonNullable<ProfileEdit['nameColor']>) => queueOrStartProfileSave({ nameColor }, true),
    [queueOrStartProfileSave]
  )
  const dismissProfileSaveError = useCallback(() => setProfileSaveError(null), [])
  const friendAct = useCallback((op: FriendAction, address: string, message?: string) => {
    const key = `${op}:${address.toLowerCase()}`
    if (driverRef.current != null) trackedFriendActions.current.add(key)
    setFriendPending((prev) => new Set(prev).add(key))
    const receiver_id = address.toLowerCase()
    if (op === 'request') track('Friend Request', { receiver_id })
    else if (op === 'accept') track('Friend Accept', { receiver_id })
    else if (op === 'delete') track('Unfriend', { receiver_id })
    else if (op === 'block') track('Block User', { receiver_id, is_friend: friendsData.friends.some((f) => f.address.toLowerCase() === receiver_id) })
    driverRef.current?.send({ kind: 'friendAction', op, address, message })
  }, [friendsData.friends])
  const loadMutualFriends = useCallback((address: string) => {
    driverRef.current?.send({ kind: 'getMutualFriends', address })
  }, [])
  const settingSet = useCallback((name: string, value: number) => {
    const driver = driverRef.current
    if (driver == null) return
    driver.send({ kind: 'setSetting', name, value })
    if (name !== 'Language') return
    const setting = settingsRef.current.find((s) => s.name === name)
    if (setting == null || setting.value === value) return
    const language = setting.namedVariants[value]?.name
    if (language != null) track('choose_preferred_language', { language_chosen: language })
  }, [])
  const bindingsSet = useCallback((entries: BindingEntry[]) => {
    driverRef.current?.send({ kind: 'setBindings', bindings: entries })
  }, [])
  const bindingsReset = useCallback(() => {
    driverRef.current?.send({ kind: 'resetBindings' })
  }, [])
  const captureBinding = useCallback(() => {
    const id = `capture-${++captureSeq.current}`
    const input = new Promise<string>((resolve) => {
      captureRef.current = { id, resolve }
    })
    driverRef.current?.send({ kind: 'captureInput', id })
    return {
      input,
      cancel: () => {
        if (captureRef.current?.id === id) captureRef.current = null
      }
    }
  }, [])

  const nav = useCallback((action: NavAction, options?: { preAuth?: true }) => {
    closeAllPanels()
    if (action === 'support') track('open_support', {}, options)
    driverRef.current?.send({ kind: 'navAction', action })
  }, [closeAllPanels])

  const setEditorMode = useCallback((mode: EditorHudMode) => {
    if (mode !== 'off') panelSetters.forEach((set) => set(false))
    setEditorModeState(mode)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const signOut = useCallback((forget: boolean) => {
    signOuts.current += 1
    gotoReplies.current.clear()
    setUiHidden('none')
    driverRef.current?.logout(forget).catch((e: Error) => console.error('[session] logout failed', e))
    if (forget) {
      clearLogins()
      setStored(null)
      storedRef.current = null
    }
    pendingLoginType.current = null
    pendingFreshLogin.current = false
    resolvedLogin.current = null
    onboardingReported.current = false
    lastLoginType.current = null
    setSignedInAs(null)
    setAcceptedLogin(null)
    setHome(null)
    setCanPinHome(false)
    welcomeRef.current = null
    guestPick.current = null
    setQueuedGuest(false)
    setQueuedEmail(null)
    setSignInEmail(null)
    setStatus('sign-in-or-guest')
    closeAllPanels()
    setPlayerReady(false)
    setSubmitted(false)
    submittedRef.current = false
    setDestinationPicked(false)
    setLobby(false)
    setLobbyOpen(false)
    setLobbyStageReady(false)
    setWelcome(null)
    setWelcomePending(false)
    setWelcomeSaving(false)
    setWelcomeError(null)
    welcomeLink.current = null
    heldDest.current = undefined
    visitedTitle.current = ''
    pendingLogin.current = null
    hudStored.current = null
    settleHudLogin(new Error('signed out'))
    fetchedRef.current.clear()
    playerReadyRef.current = false
    pendingParcel.current = null
    backpackWasOpen.current = false
    profileSubmit.current = null
    confirmedProfile.current = null
    queuedProfileEditRef.current = null
    setOwnProfile(null)
    setProfile(null)
    setPrevUserId(null)
    setOwnedNames([])
    setOwnedNamesKnown(false)
    setProfileSaving(false)
    setProfileSaveError(null)
    setSaveError(null)
    setEquippedWearables([])
    setBodyShape(undefined)
    setForceRenderState([])
    setAvatarColors(undefined)
    setNotifications([])
    clearNotificationToasts()
    clearRewardPopups()
    clearGiftPopups()
    setVoiceChatState(null)
    setActiveVoiceChats([])
    setActiveVoiceChatsLoaded(false)
    setCommunities([])
    setCommunitiesLoaded(false)
    resetEvents()
    setCommunityCards({})
    setCommunityInvites(null)
    setPendingCount(null)
    answering.current.clear()
    setMemberSections({})
    setInvitable(null)
    communityBrowseWanted.current = null
    communityBrowsePage.current = 0
    updateCommunityBrowse(() => NO_BROWSE)
    clearCommunitySave()
    clearCommunityPlaceOptions()
    setDeletedCommunity(null)
    savedCommunityPictures.current = {}
    setFriendPending(new Set())
    trackedFriendActions.current.clear()
    setMutualFriends({})
    setMessages(initialMessages)
    setChannel('Nearby')
    openTabsRef.current.clear()
    setConversations([])
    setCommunityConvos([])
    setClosedCommunities(new Set())
    setDmLines({})
    setChatUnread(0)
    setNearbyUnread(0)
    setPortables([])
    portableStates.current = null
    portableToasts.current = false
    setPlatformBan(null)
    setSceneBan(null)
    setBanRefusedTravel(false)
    setBanConfirmed(false)
    travelSeq.current++
    setTravellingTo(null)
  }, [closeAllPanels, resetEvents, setUiHidden])
  const logout = useCallback(() => signOut(true), [signOut])
  const cancelSignIn = useCallback(
    (reason?: string) => {
      signOut(false)
      setError(reason ?? null)
    },
    [signOut]
  )

  const [avatarPreviewRect, setAvatarPreviewRect] = useState<{ x: number; y: number; width: number; height: number } | null>(null)
  // The player's own choice, kept as stored even while it is not on offer.
  const [lobbyStageStored, setLobbyStageStored] = useState(() => getPref(PREF.lobbyStagePreset))
  const lobbyStagePresetState = useMemo(() => chosenStagePreset(lobbyStageStored, lobbyStageOffered), [lobbyStageStored, lobbyStageOffered])
  const lobbyStageOptions = useRef({ preset: getPref(PREF.lobbyStagePreset) ?? undefined, idleEmotes: false })
  const lastLobbyReport = useRef<{ rect: { x: number; y: number; width: number; height: number } | null; dpr?: number } | null>(null)
  const setEngineViewport = useCallback(
    (
      region: EngineViewportRegion,
      rect: { x: number; y: number; width: number; height: number } | null,
      dpr?: number,
      focus?: { x: number; y: number; width: number; height: number },
      clip?: { x: number; y: number; width: number; height: number }
    ) => {
      if (region === 'avatarPreview') {
        setAvatarPreviewRect(rect)
        if (rect == null) {
          previewOpen.current = false
          previewReadyFallback.clear()
          setAvatarPreviewReady(false)
        } else if (!previewOpen.current) {
          previewOpen.current = true
          setAvatarPreviewReady(false)
          previewReadyFallback.start(() => {
            if (previewOpen.current) setAvatarPreviewReady(true)
          })
        }
      }
      if (region === 'map') expectMinimapCamera({ rect: rect != null })
      if (region === 'signin' && rect == null) setSigninStageReady(false)
      if (region === 'lobby' && rect == null) setLobbyStageReady(false)
      if (region === 'lobby') {
        lastLobbyReport.current = { rect, dpr }
        const { preset, idleEmotes } = lobbyStageOptions.current
        driverRef.current?.send({ kind: 'engineViewport', region, rect, dpr, stagePreset: preset, idleEmotes })
        return
      }
      driverRef.current?.send({ kind: 'engineViewport', region, rect, dpr, ...(focus != null && rect != null ? { focus } : {}), ...(clip != null && rect != null ? { clip } : {}) })
    },
    [previewReadyFallback, expectMinimapCamera]
  )
  const setLobbyStage = useCallback((options: { preset?: string; idleEmotes?: boolean }) => {
    lobbyStageOptions.current = { ...lobbyStageOptions.current, ...options }
    if (options.preset != null) setPref(PREF.lobbyStagePreset, options.preset)
    const last = lastLobbyReport.current
    if (last?.rect != null) {
      const { preset, idleEmotes } = lobbyStageOptions.current
      driverRef.current?.send({ kind: 'engineViewport', region: 'lobby', rect: last.rect, dpr: last.dpr, stagePreset: preset, idleEmotes })
    }
    if (options.preset != null) setLobbyStageStored(options.preset)
  }, [])

  const setInteractableArea = useCallback((area: InteractableArea) => {
    driverRef.current?.send({ kind: 'interactableArea', ...area })
  }, [])

  // engine_run briefly blocks the main thread, so the lobby (or the loader) paints first and the
  // launch runs behind it (the first screen's early launch, above, is the one that runs under an
  // interactive screen). On failure, back to sign-in.
  const submitLogin = useCallback(
    (loginCall: (driver: LoginDriver) => Promise<string | void>, loginType: LoginType | 'stored' | null, fresh = false): boolean => {
      const driver = driverRef.current
      if (driver == null || busy || !engineReady) return false
      setError(null)
      pendingLogin.current = loginCall
      pendingLoginType.current = loginType
      pendingFreshLogin.current = fresh
      setSubmitted(true)
      submittedRef.current = true
      if (urlDestination.current != null) {
        setWelcomePending(welcomeShown())
        return true
      }
      setLobby(true)
      setWelcomePending(welcomeShown())
      if (!launchedRef.current) setLobbyStageReady(false)
      setBusy(true)
      busyRef.current = true
      const signOut = signOuts.current
      let ran = false
      const run = (): void => {
        if (ran || driverRef.current == null) return
        ran = true
        if (signOuts.current !== signOut) return setBusy(false)
        if (MOCK_HOLD === 'verifying') return
        if (driver.launch != null && !launchedRef.current) {
          const home = driver.homeScene?.()
          if (!launchEngine(driver, home?.realm ?? DEFAULT_REALM, home?.parcel ?? '0,0', { holdWorld: true })) {
            setWelcomePending(false)
            restoreHudSignIn()
            settleHudLogin(new Error('the engine failed to launch'))
            return
          }
        }
        runPendingLogin(driver)
      }
      requestAnimationFrame(() => requestAnimationFrame(run))
      setTimeout(run, 60)
      return true
    },
    [busy, engineReady, launchEngine, runPendingLogin, settleHudLogin, restoreHudSignIn]
  )

  const hudLogin = useCallback(
    (request: HudLoginRequest): Promise<HudLoginReply> =>
      new Promise((resolve, reject) => {
        if (hudLoginPending.current != null) return reject(new Error('a /hud_login is already under way: /hud_logout ends it'))
        if (fatalErrorRef.current != null) return reject(new Error(fatalErrorRef.current.message))
        if (submittedRef.current) return reject(new Error('already signed in: /hud_logout first'))
        if (busyRef.current) return reject(new Error('a sign-in is still finishing'))
        if (!engineReady) return reject(new Error('the engine is not ready to take a sign-in yet'))
        const { identity, guest, defaultOnError, pick, destination } = request
        const login: StoredLogin = { address: rootAddress(identity).toLowerCase(), identity, guest }
        hudStored.current = { replaced: storedRef.current, landed: false }
        setStored(login)
        storedRef.current = login
        guestPick.current = pick ?? null
        hudDestination.current = hudDestinationOf(destination)
        autoEntered.current = true
        hudLoginPending.current = { resolve, reject, login, landed: false, welcomeAwaited: false }
        if (!submitLogin((d) => d.loginWithIdentity(identity, defaultOnError, guest, pick), 'stored')) {
          guestPick.current = null
          restoreHudSignIn()
          settleHudLogin(new Error('the sign-in could not start: another is under way'))
        }
      }),
    [engineReady, submitLogin, settleHudLogin, restoreHudSignIn]
  )
  const hudLoginRef = useRef(hudLogin)
  hudLoginRef.current = hudLogin
  const logoutRef = useRef(logout)
  logoutRef.current = logout
  useEffect(() => {
    provideHudLogin((request) => hudLoginRef.current(request))
    provideHudLogout(() => logoutRef.current())
    return () => {
      provideHudLogin(null)
      provideHudLogout(null)
    }
  }, [])
  useEffect(() => () => settleHudLogin(new Error('the HUD unmounted')), [settleHudLogin])

  const showLook = useCallback((look: number, avatar: AvatarLook) => {
    driverRef.current?.send({ kind: 'showLook', look, avatar })
  }, [])
  const openLegal = useCallback((doc: 'terms' | 'privacy') => driverRef.current?.send({ kind: 'openLegal', doc }), [])
  const acceptWelcome = useCallback((name?: string, newsletter?: boolean) => {
    clickButton('LETS_GO', welcomeRef.current?.newProfile ? 'AVATAR_NAMING' : 'WELCOME')
    if (newsletter === true && signInEmail != null) {
      void fetch(`${serviceUrl('builderApi')}/v1/newsletter`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: signInEmail, source: 'auth' })
      })
        .then((res) => {
          if (!res.ok) console.error('[welcome] newsletter sign-up failed', res.status)
          return res.body?.cancel()
        })
        .catch((e: unknown) => console.error('[welcome] newsletter sign-up failed', e))
    }
    setWelcomeSaving(true)
    setWelcomeError(null)
    driverRef.current?.send({ kind: 'acceptWelcome', name })
  }, [signInEmail])

  const startGuest = useCallback(() => {
    const persistent = driverRef.current?.loginPersistentGuest != null
    guestPick.current = null
    if (submitLogin((d) => d.loginPersistentGuest?.() ?? d.loginGuest(), 'guest') && persistent) screenViewed('ACCOUNT_GUEST_CREATE')
  }, [submitLogin])
  const exploreAsGuest = useCallback(() => {
    clickButton('PLAY_GUEST', 'ACCOUNT_HOME')
    trackPreAuth('login_requested')
    if (!engineReady && driverRef.current != null) {
      setQueuedGuest(true)
      return
    }
    startGuest()
  }, [engineReady, startGuest])
  useEffect(() => {
    if (!queuedGuest || !engineReady) return
    setQueuedGuest(false)
    startGuest()
  }, [queuedGuest, engineReady, startGuest])
  const sendEmailCode = useCallback(async (email: string) => {
    const driver = driverRef.current
    if (driver?.emailSendCode == null) throw new Error('email sign-in is not available here')
    await driver.emailSendCode(email)
  }, [])
  const verifyEmailCode = useCallback(async (email: string, code: string, signal?: AbortSignal) => {
    const driver = driverRef.current
    if (driver?.emailVerify == null) throw new Error('email sign-in is not available here')
    const identity = await driver.emailVerify(email, code)
    if (signal?.aborted) return clearLogins()
    setSignInEmail(email)
    setQueuedEmail(identity)
  }, [])
  useEffect(() => {
    if (queuedEmail == null || !engineReady) return
    const id = setTimeout(() => {
      setQueuedEmail(null)
      submitLogin(async (d) => {
        await (d.loginEmail?.(queuedEmail) ?? d.loginWithIdentity(queuedEmail))
        return rootAddress(queuedEmail)
      }, 'fully_registered')
    }, EMAIL_SUCCESS_MS)
    return () => clearTimeout(id)
  }, [queuedEmail, engineReady, submitLogin])
  const autoGuest = useCallback(() => submitLogin((d) => d.loginGuest(), 'guest'), [submitLogin])
  const unattendedLogin = useCallback(
    () => submitLogin((d) => unattendedRun()?.login(d) ?? d.loginGuest(), 'guest'),
    [submitLogin]
  )
  const enterStored = useCallback(() => submitLogin((d) => d.jumpIn(), 'stored', authReturn.current), [submitLogin])
  const autoEntered = useRef(false)
  useEffect(() => {
    if (status !== 'reuse-login-or-new' || submitted || !engineReady || autoEntered.current) return
    if (MOCK_HOLD === 'returning') return
    if (accountChecking) return
    autoEntered.current = true
    enterStored()
  }, [status, submitted, engineReady, enterStored, accountChecking])

  const leavingForAuth = useRef(false)
  useEffect(() => {
    const shown = (): void => {
      leavingForAuth.current = false
    }
    window.addEventListener('pageshow', shown)
    return () => window.removeEventListener('pageshow', shown)
  }, [])
  // Where its origin has no sign-in page the shell signs in with the browser wallet instead of
  // leaving, and loads the page again once signed in. It answers only when that came to nothing,
  // a wallet that never answered included: the methods are offered again.
  useEffect(() => {
    if (!inShell) return
    return onShellMessage('bevy-shell:auth-login-failed', (m) => {
      const failure = walletLoginFailure(m.code)
      leavingForAuth.current = false
      screenViewed('AUTH_ERROR', { error: `wallet sign-in: ${failure.code}` })
      showToast(failure.message, { tone: 'error' })
    })
  }, [])

  // Fresh sign-in (or signing in with a different account). Web: bounce to the same-domain
  // auth site, which writes the identity back to this origin's localStorage and redirects
  // here; on an origin without that site the shell signs in with the browser wallet itself.
  // Native (the driver has loginNew): that redirect would resolve against cef:// and
  // 404 into the asset server — instead run the engine's remote-wallet flow, which opens the
  // auth site in the user's EXTERNAL browser and streams back a verification code to show.
  // The auth runs now (not deferred like Jump in — it needs the user at the code panel);
  // approval means the engine is already logged in, so the destination pick has no deferred
  // login left to run.
  const startWithAccount = useCallback((method?: LoginMethod, options?: { afterEmailVerification?: true }) => {
    if (busy || leavingForAuth.current) return
    if (options?.afterEmailVerification !== true) {
      clickButton('SIGN_IN', 'ACCOUNT_HOME')
      trackPreAuth('login_requested')
    }
    guestPick.current = null
    const driver = driverRef.current
    if (driver?.loginNew == null) {
      leavingForAuth.current = true
      screenViewed('AUTH_BROWSER_OPEN', { method: method ?? 'sso' })
      if (!options?.afterEmailVerification) trackPreAuth('verification_requested')
      redirectToAuth(undefined, method)
      return
    }
    const attempt = ++authAttempt.current
    browserVerificationReported.current = options?.afterEmailVerification === true
    setError(null)
    setBusy(true)
    setAuth({ code: null })
    driver
      .loginNew()
      .then(() => {
        if (attempt !== authAttempt.current) return
        browserVerificationReported.current = null
        setAuth(null)
        setBusy(false)
        pendingLogin.current = null
        setSubmitted(true)
        setAcceptedLogin({ address: null })
        resolveLogin({ cached: false, method: 'ANY' }, welcomeShown())
        submittedRef.current = true
        welcomeLink.current = urlDestination.current
        if (welcomeShown() && driverRef.current != null) askWelcome(driverRef.current)
        if (urlDestination.current == null) {
          setLobby(true)
          setLobbyStageReady(false)
          setWelcomePending(welcomeShown())
        }
      })
      .catch((e: unknown) => {
        if (attempt !== authAttempt.current) return
        browserVerificationReported.current = null
        setAuth(null)
        setBusy(false)
        const msg = e instanceof Error ? e.message : String(e)
        setError(msg !== '' ? msg : 'Sign-in failed')
      })
  }, [busy, resolveLogin])

  const cancelLogin = useCallback(() => {
    authAttempt.current++
    browserVerificationReported.current = null
    setAuth(null)
    setBusy(false)
    driverRef.current?.loginCancel().catch(() => {})
  }, [])

  useEffect(() => {
    if (boot.current.autoLogin == null || !engineReady || submitted) return
    if (boot.current.autoLogin === 'guest') autoGuest()
    else if (boot.current.autoLogin === 'scene-owned') submitLogin(() => Promise.resolve(), null)
    else unattendedLogin()
  }, [engineReady, submitted, autoGuest, unattendedLogin, submitLogin])

  const [revealing, setRevealing] = useState(false)
  const prevSceneVisible = useRef<boolean | undefined>(undefined)
  useEffect(() => {
    const visible = sceneLoading?.visible
    const justLoaded = prevSceneVisible.current === true && visible === false
    prevSceneVisible.current = visible
    if (!justLoaded || typeof driverRef.current?.renderBusy !== 'function') return
    setRevealing(true)
    const startedAt = performance.now()
    let timer: ReturnType<typeof setTimeout>
    const tick = (): void => {
      const elapsed = performance.now() - startedAt
      const stillRendering = driverRef.current?.renderBusy?.() === true
      if ((elapsed >= MIN_REVEAL_MS && !stillRendering) || elapsed >= MAX_REVEAL_MS) {
        setRevealing(false)
        return
      }
      timer = setTimeout(tick, 120)
    }
    timer = setTimeout(tick, MIN_REVEAL_MS)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sceneLoading?.visible])

  const loadingNow = travellingTo != null || sceneLoading?.visible !== false || !playerReady || revealing
  const [loaderActive, setLoaderActive] = useState(true)
  useEffect(() => {
    if (loadingNow) {
      setLoaderActive(true)
      return
    }
    if (typeof driverRef.current?.renderBusy !== 'function') {
      setLoaderActive(false)
      return
    }
    const t = setTimeout(() => setLoaderActive(false), REVEAL_DEBOUNCE_MS)
    return () => clearTimeout(t)
  }, [loadingNow])

  const sceneBanAnnounced = useRef(false)
  useEffect(() => {
    if (sceneBan == null) {
      sceneBanAnnounced.current = false
      dismissToast(SCENE_BAN_TOAST)
      return
    }
    if (loaderActive || sceneBanAnnounced.current) return
    sceneBanAnnounced.current = true
    showToast(SCENE_BAN_NOTICE[sceneBan], { key: SCENE_BAN_TOAST, duration: SCENE_BAN_NOTICE_MS })
  }, [sceneBan, loaderActive])

  const loadingTracker = useRef(createLoadingProgress())
  if (!loaderActive) loadingTracker.current.reset()
  const loadingProgress = loaderActive
    ? MOCK_HOLD === 'loading'
      ? MOCK_HOLD_LOADING_PROGRESS
      : loadingTracker.current.next({ scene: sceneLoading, playerReady, revealing, travelling: travellingTo != null })
    : 100
  const loadingAdvances = loadingTracker.current.advances()

  const phase: SessionPhase = !submitted
    ? 'login'
    : welcome != null || welcomePending
      ? 'welcome'
      : !destinationPicked
      ? urlDestination.current != null
        ? 'entering'
        : lobby
          ? 'lobby'
          : 'picking'
      : loaderActive
        ? 'entering'
        : 'world'

  const verifying = phase === 'welcome' && welcome == null
  useEffect(() => {
    if (!verifying) return
    const wait = bridgeAnswered ? VERIFY_TIMEOUT_MS : VERIFY_BRIDGE_WAIT_MS
    const id = setTimeout(() => cancelSignIn(VERIFY_TIMED_OUT), wait)
    return () => clearTimeout(id)
  }, [verifying, bridgeAnswered, cancelSignIn])

  const connectivity = useConnectivity(driverRef.current, phase === 'world' || phase === 'entering')
  useEffect(() => {
    const pending = hudLoginPending.current
    if (pending == null || !pending.landed || pending.welcomeAwaited || phase === 'login' || phase === 'welcome' || welcomeSaving) return
    if (phase === 'lobby' && busy) return
    const destination = hudDestination.current
    const picked = destination != null && (phase === 'lobby' || phase === 'picking') && pickDestination(destination)
    settleHudLogin({ address: pending.login.address, guest: pending.login.guest === true, phase: picked ? 'entering' : phase })
  }, [phase, busy, welcomeSaving, hudLoginTick, pickDestination, settleHudLogin])

  useEffect(() => {
    if (fatalError == null) return
    if (fatalError.source === 'launch') restoreHudSignIn()
    settleHudLogin(new Error(fatalError.message))
  }, [fatalError, settleHudLogin, restoreHudSignIn])

  const askBeforeLeaving = useAskBeforeLeaving()
  const sessionLive = phase !== 'login' && askBeforeLeaving
  useEffect(() => {
    if (inShell) postToShell({ type: 'bevy-shell:session', live: sessionLive })
  }, [sessionLive])

  const prevPhase = useRef<SessionPhase | null>(null)
  useEffect(() => {
    const prev = prevPhase.current
    prevPhase.current = phase
    if (prev === phase) return
    if (phase === 'lobby') screenViewed('LOBBY')
    else if (phase === 'picking') screenViewed('PLACES_PICKER')
  }, [phase])
  const loginScreen = useRef<string | null>(null)
  useEffect(() => {
    const screen =
      phase !== 'login' || boot.current.hideHud
        ? null
        : status === 'sign-in-or-guest'
          ? 'ACCOUNT_HOME'
          : status === 'reuse-login-or-new' && error != null
            ? 'COMEBACK'
            : null
    if (screen != null && screen !== loginScreen.current) {
      screenViewed(screen)
      if (screen === 'ACCOUNT_HOME') trackPreAuth('entry_screen')
    }
    loginScreen.current = screen
  }, [phase, status, error])

  useEffect(() => {
    if (phase === 'welcome' || phase === 'lobby' || phase === 'entering' || phase === 'world') driverRef.current?.expectBridge?.()
  }, [phase])

  const popupOpen = useSyncExternalStore(subscribePopups, hasOpenPopup)
  const locked = useSyncExternalStore(subscribeInputLock, isInputLocked)
  const [textFocused, setTextFocused] = useState(false)
  useEffect(() => {
    const update = (): void => setTextFocused(isEditableTarget(document.activeElement))
    const onFocusOut = (): void => void setTimeout(update, 0) // activeElement settles next tick
    // The cancel key blurs a focused text field (fields are otherwise sticky: while one
    // holds focus no actions resolve, so cancel could never escape it). Bubble phase, so a
    // widget that owns the key — chat's layered Escape — can stopPropagation first. A focused
    // slider's cancel key also closes the top layer, once per press and only while the engine
    // reports the claim (the exception bindingLabels states).
    const onKey = (e: KeyboardEvent): void => {
      if (!isCancelKey(e) || !isEditableTarget(e.target)) return
      const field = e.target as HTMLElement
      field.blur()
      const engineHoldsKeys = (window as EngineFocusWindow).__engineTextFocus === true
      if (isSliderTarget(field) && engineHoldsKeys && !e.repeat) systemActionRef.current('Cancel', true, true)
    }
    document.addEventListener('focusin', update, true)
    document.addEventListener('focusout', onFocusOut, true)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('focusin', update, true)
      document.removeEventListener('focusout', onFocusOut, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [])
  // `scroll` focus: the cursor sits over a scrollable HUD element, so the SCROLL gesture
  // belongs to that panel — the engine reserves the Scroll actions (every input bound to
  // them stands down for world consumers: camera zoom on a shared wheel, movement on a
  // shared key) while their edges keep streaming for the driver below. Tracked on
  // pointer crossings (pointerover, and pointermove for shadow roots), walking up for scrollable overflow.
  const [scrollHover, setScrollHover] = useState(false)
  const scrollElRef = useRef<Element | null>(null)
  const lastWheelAtRef = useRef(0)
  useEffect(() => {
    const scrollable = (el: Element): boolean => {
      const s = getComputedStyle(el)
      return (
        (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight) ||
        (/(auto|scroll)/.test(s.overflowX) && el.scrollWidth > el.clientWidth)
      )
    }
    const findScrollable = (t: EventTarget | undefined): Element | null => {
      let el = t instanceof Element ? t : null
      while (el != null && el !== document.body) {
        if (scrollable(el)) return el
        const root = el.parentElement == null ? el.getRootNode() : null
        el = root instanceof ShadowRoot ? root.host : el.parentElement
      }
      return null
    }
    let over: EventTarget | undefined
    const onOver = (e: PointerEvent): void => {
      const t = e.composedPath()[0]
      if (t === over) return
      over = t
      scrollElRef.current = findScrollable(t)
      setScrollHover(scrollElRef.current != null)
    }
    // Every wheel event is stamped so the scroll driver can tell a wheel-sourced Scroll
    // edge (the DOM already scrolled natively — the wheel directions are FIXED Scroll
    // bindings, engine-enforced) from a key/gamepad one.
    const onWheel = (): void => {
      lastWheelAtRef.current = performance.now()
    }
    window.addEventListener('pointerover', onOver)
    window.addEventListener('pointermove', onOver)
    window.addEventListener('wheel', onWheel, true)
    return () => {
      window.removeEventListener('pointerover', onOver)
      window.removeEventListener('pointermove', onOver)
      window.removeEventListener('wheel', onWheel, true)
    }
  }, [])
  const scrollDirsRef = useRef(new Set<string>())
  const scrollAnimRef = useRef<number | null>(null)
  const scrollTickAtRef = useRef(0)
  const HUD_SCROLL_SPEED = 800
  const ensureScrollLoop = (): void => {
    if (scrollAnimRef.current != null || scrollDirsRef.current.size === 0) return
    scrollTickAtRef.current = performance.now()
    const tick = (): void => {
      const dirs = scrollDirsRef.current
      if (dirs.size === 0) {
        scrollAnimRef.current = null
        return
      }
      const now = performance.now()
      const d = (HUD_SCROLL_SPEED * (now - scrollTickAtRef.current)) / 1000
      scrollTickAtRef.current = now
      scrollElRef.current?.scrollBy({
        left: (dirs.has('Right') ? d : 0) - (dirs.has('Left') ? d : 0),
        top: (dirs.has('Down') ? d : 0) - (dirs.has('Up') ? d : 0)
      })
      scrollAnimRef.current = requestAnimationFrame(tick)
    }
    scrollAnimRef.current = requestAnimationFrame(tick)
  }
  useEffect(
    () => () => {
      if (scrollAnimRef.current != null) cancelAnimationFrame(scrollAnimRef.current)
    },
    []
  )
  const photoModeActive = photoMode?.active ?? false
  const uiFocus = anyPanelOpen || popupOpen || locked || photoModeActive
  useEffect(() => {
    if (popupOpen && photoModeActive) setPhotoModeEnabled(false, 'button')
  }, [popupOpen, photoModeActive, setPhotoModeEnabled])
  const covered = menuPageOpen || phase === 'welcome' || phase === 'lobby' || phase === 'entering'
  const menu = settingsOpen ? 'Settings'
    : backpackOpen ? 'Backpack'
    : communitiesOpen ? 'Communities'
    : mapOpen ? 'Map'
    : placesOpen ? 'Places'
    : galleryOpen ? 'Gallery'
    : eventsOpen ? 'Events'
    : shopOpen ? 'Shop'
    : null
  useEffect(() => {
    if (phase !== 'world' && phase !== 'entering' && phase !== 'lobby' && phase !== 'welcome') return
    const ui = uiFocus || phase === 'lobby' || phase === 'welcome'
    driverRef.current?.send({ kind: 'uiFocus', ui, text: textFocused, scroll: scrollHover, covered, menu })
  }, [phase, uiFocus, textFocused, scrollHover, covered, menu])

  // Pre-world the bridge stream doesn't exist, so popups opened during login/entering
  // (realm errors, world-visit prompts) need a DOM cancel fallback; in-world the engine's
  // 'Cancel' action owns closing (see the dispatcher below).
  useWindowKeyDown(
    (e) => {
      if (!isCancelKey(e) || isInputLocked() || !hasOpenPopup()) return
      e.preventDefault()
      e.stopPropagation()
      closeTopPopup()
    },
    { capture: true, enabled: phase !== 'world' && phase !== 'lobby' }
  )

  useLayoutEffect(() => {
    if (shopAsk == null) return
    setShopAsk(null)
    const refuse = (reason: ShopRefusal): void => {
      driverRef.current?.send({ kind: 'shopRequestRefused', id: shopAsk.id, reason })
    }
    if (!IN_WORLD_SHOP || (EDITOR_BUILD && !hudActsOn(editorMode, 'Shop'))) {
      refuse('unavailable')
      return
    }
    const typing = isEditableTarget(document.activeElement) || (window as EngineFocusWindow).__engineTextFocus === true
    if (phase !== 'world' || isInputLocked() || hasOpenPopup() || photoModeActiveRef.current || typing || anyPanelOpen) {
      refuse('busy')
      return
    }
    setShopRequest(shopAsk)
    showShop()
    setUiHidden('none')
    // Fires once per received request and decides on the render that holds it: the rest is read
    // from that render on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shopAsk])

  systemActionRef.current = (action, pressed, heldByHud = false) => {
    const scrollDir = /^Scroll(Up|Down|Left|Right)$/.exec(action)
    if (scrollDir != null) {
      if (pressed && performance.now() - lastWheelAtRef.current < 250) return
      if (pressed) scrollDirsRef.current.add(scrollDir[1])
      else scrollDirsRef.current.delete(scrollDir[1])
      ensureScrollLoop()
      return
    }
    if (!pressed || (phase !== 'world' && phase !== 'lobby') || isInputLocked()) return
    if (isEditableTarget(document.activeElement)) return
    // A key the HUD held from the engine itself never reached it: the claim this guard sees is
    // the slider's own, still being released (the engine reports every keyboard claim).
    if (!heldByHud && (window as EngineFocusWindow).__engineTextFocus) return
    if (EDITOR_BUILD && !hudActsOn(editorMode, action)) return
    if (action === 'Cancel') {
      if (dispatchCancelLayer(topPopupOrder())) return
      if (hasOpenPopup()) closeTopPopup()
      else if (anyPanelOpenExceptLobby) panelSetters.forEach((set) => set(false))
      else if (isDebugPanelOpen() && !lobbyOpen) closeDebugPanel()
      else setLobbyOpen(false)
      return
    }
    if (phase === 'lobby') return
    if (hasOpenPopup()) return
    if (photoModeActiveRef.current) {
      if (action === 'PhotoMode' || action === 'Gallery') setPhotoModeEnabled(false, 'shortcut')
      if (action === 'Gallery') toggleGallery()
      return
    }
    const quickEmote = /^QuickEmote(\d)$/.exec(action)
    if (quickEmote != null) {
      if (!emotesOpen) return
      const emote = emotes.find((em) => em.slot === Number(quickEmote[1]))
      if (emote) playEmote(emote.urn)
      return
    }
    if (action === 'HideUi') {
      setUiHidden(uiHiddenRef.current === 'none' ? 'explorer' : uiHiddenRef.current === 'explorer' ? 'all' : 'none')
      return
    }
    switch (action) {
      case 'Map': toggleMap(); break
      case 'Places': togglePlaces('shortcut'); break
      case 'Events': toggleEvents('shortcut'); break
      case 'Communities': toggleCommunities(); break
      case 'Backpack': toggleBackpack(); break
      case 'Gallery': toggleGallery(); break
      case 'PhotoMode': setPhotoModeEnabled(true, 'shortcut'); break
      case 'Settings': toggleSettings(); break
      case 'Friends': toggleFriends(); break
      case 'ChatPanel': toggleChat(); break
      case 'Emote': toggleEmotes(); break
      default: return
      // 'Microphone' is NOT handled here: MicUiPlugin isn't NativeUi-gated, so the engine
      // itself opens the mic on press and closes it on release (the mic relay updates the
      // HUD icon).
      // 'Chat' (Enter) is NOT handled here: the bridge's chat domain turns it into the
      // dedicated 'focusChat' message (releasing the engine pointer lock scene-side too).
    }
    setUiHidden('none')
  }

  const mapSlice = useMemo(() => {
    const pick = (dest: Destination): TravelOutcome | null => {
      if (!lobbyRef.current) return null
      if (!pickDestination(dest)) {
        showToast(SIGNING_IN_PICK)
        return 'refused'
      }
      closeAllPanels()
      return 'lobby'
    }
    return {
      x: mapParcel.x,
      y: mapParcel.y,
      open: mapOpen,
      toggle: toggleMap,
      teleport: (x: number, y: number): TravelOutcome => pick({ kind: 'parcel', x, y }) ?? (teleport(x, y), 'sent'),
      changeRealm: (realm: string): TravelOutcome => pick({ kind: 'world', realm }) ?? (changeRealm(realm), 'sent'),
      teleportToPlace: (x: number, y: number): TravelOutcome => pick({ kind: 'parcel', x, y }) ?? (teleportToPlace(x, y), 'sent'),
      home: homeScene(),
      canPinHome,
      setHome: setHomeScene,
      clearHome: clearHomeScene
    }
  }, [mapParcel, mapOpen, toggleMap, teleport, changeRealm, teleportToPlace, homeScene, canPinHome, setHomeScene, clearHomeScene, pickDestination, closeAllPanels])
  const minimapSlice = useMemo(
    () => ({
      pose: poseRef,
      satelliteView,
      sceneTitle,
      restrictions: mic.sceneBlocked ? [NEARBY_VOICE_RESTRICTION] : [],
      sceneBan,
      donatePlace: donatePlaceKey ? (JSON.parse(donatePlaceKey) as DonatePlace) : null,
      linkRealm,
      setConfig: setMinimapConfig,
      cameraReady: minimapCameraReady,
      reloadScene
    }),
    [satelliteView, sceneTitle, mic.sceneBlocked, sceneBan, donatePlaceKey, linkRealm, setMinimapConfig, minimapCameraReady, reloadScene]
  )

  return {
    phase,
    playSound: playUiSound,
    playerReady,
    lobbyStageReady,
    signinStageReady,
    turnLobbyAvatar,
    lobbyPage: { open: lobbyOpen, toggle: toggleLobby, travel: travelFromLobbyInWorld },
    lobbyData: { warm: warmLobby, communitiesLoaded, covered: anyPanelOpenExceptLobby },
    homeScene,
    avatarPreviewRect,
    avatarPreviewReady,
    passportPreview,
    pickDestination,
    welcome: {
      terms: welcome?.terms ?? false,
      newProfile: welcome?.newProfile ?? false,
      pending: welcome == null,
      saving: welcomeSaving,
      error: welcomeError,
      showLook,
      accept: acceptWelcome,
      email: signInEmail,
      openLegal
    },
    sceneLoading,
    connectivity,
    loadingProgress,
    loadingAdvances,
    travelError,
    dismissTravelError,
    platformBan: { notice: platformBan, travelRefused: banRefusedTravel, dismissTravelRefused: dismissBanRefusedTravel, confirmed: banConfirmed, recheck: recheckPlatformBan },
    travellingTo,
    loadingTips,
    fatalError,
    reload: () => location.reload(),
    dismissFatal: () => {
      driverRef.current?.rearmCrashWatchdog?.()
      driverRef.current?.clearEnginePanic?.()
      setFatalError(null)
    },
    hover,
    cursorLocked,
    proximity,
    chat: {
      messages: channelMessages,
      send: sendChat,
      playSound: playUiSound,
      react: reactInChat,
      sendReaction,
      onReaction,
      nearby: messages,
      bubbleText,
      channel,
      select: selectChannel,
      conversations,
      openConversation,
      closeConversation,
      deleteHistory,
      communities: communityConversations,
      openCommunity,
      closeCommunity,
      open: chatOpen,
      toggle: toggleChat,
      members,
      speaking,
      mention: mentionInChat,
      pendingMention,
      consumeMention,
      unread: chatUnread,
      setActive: setChatActive,
      nearbyUnread,
      focusTick: chatFocusTick,
      requestFocus: requestFocusChat
    },
    friends: {
      available: friendsData.available,
      list: friendsData.friends,
      received: friendsData.received,
      sent: friendsData.sent,
      blocked: friendsData.blocked,
      blockedUsers: friendsData.blockedUsers,
      blockedBy: friendsData.blockedBy,
      loading: friendsData.loading,
      open: friendsOpen,
      toggle: toggleFriends,
      close: closeFriends,
      act: friendAct,
      pending: friendPending,
      mutuals: mutualFriends,
      loadMutuals: loadMutualFriends
    },
    settings: { list: settings, open: settingsOpen, toggle: toggleSettings, set: settingSet, load: loadSettings, refresh: refreshSettings },
    bindings: { list: bindings, set: bindingsSet, reset: bindingsReset, capture: captureBinding },
    profile: {
      data: profile,
      open: profileOpen,
      toggle: toggleProfile,
      ownedNames,
      saving: profileSaving,
      saveError: profileSaveError,
      save: saveProfile,
      saveNameColor,
      requestOwnedNames,
      dismissSaveError: dismissProfileSaveError
    },
    runDebugCommand,
    skybox: {
      open: skyboxOpen,
      toggle: toggleSkybox,
      watch: watchSky,
      hours: skyboxHours,
      progressing: skyboxProgressing,
      sceneLocked: skyboxSceneLocked,
      setHours: setSkyboxHours,
      setProgressing: setSkyboxProgressing
    },
    notifications: {
      list: notifications,
      unread: notifications.reduce((n, x) => n + (x.read ? 0 : 1), 0),
      open: notificationsOpen,
      toggle: toggleNotifications,
      markAllRead: markNotificationsRead
    },
    emotes: { list: emotes, open: emotesOpen, toggle: toggleEmotes, play: playEmote, equip: equipEmote },
    queryGifting,
    backpack: {
      list: catalogItems, total: catalogTotal, loading: catalogLoading, failed: catalogFailed, query: queryCatalog, retry: retryCatalog,
      equipped: equippedWearables, open: backpackOpen, toggle: toggleBackpack, bodyShape, colors: avatarColors, setColor: setAvatarColor, equip: equipWearables, saveError, retrySave, revertSave, preview: previewWearables, focus: focusPreview, stage: stagePreview, nametag: nametagPreview, emote: emotePreview, rotate: rotatePreview, zoom: zoomPreview, scroll: scrollPreview, pan: panPreview, forceRender, setForceRender,
      outfits: outfits.outfits, outfitSlots: extraOutfitSlots ? 10 : 5, outfitsLoaded, outfitOperation, outfitEquipping, warnAboutClearingExtraOutfits,
      saveOutfit, deleteOutfit, outfitError, dismissOutfitError, equipOutfit, previewOutfit, restoreOutfitPreview, showOutfits,
      outfitHistory, randomizeOutfit, undoOutfit, redoOutfit
    },
    communities: { list: communities, browse: communityBrowse, loadBrowse: loadCommunityBrowse, loadMoreBrowse: loadMoreCommunityBrowse, open: communitiesOpen, toggle: toggleCommunities, create: createCommunity, update: updateCommunity, remove: deleteCommunity, deleted: deletedCommunity, save: communitySave, clearSave: clearCommunitySave, placeOptions: communityPlaceOptions, loadPlaceOptions: loadCommunityPlaceOptions, clearPlaceOptions: clearCommunityPlaceOptions, removePlace: removeCommunityPlace, memberAction: communityMemberAction, join: joinCommunity, requestToJoin: requestToJoinCommunity, cancelRequest: cancelJoinRequest, leave: leaveCommunity, error: communityError, detail: communityDetail, loadDetail: loadCommunityDetail, cards: communityCards, fetch: fetchCommunity, invites: communityInvites, loadInvites: loadCommunityInvites, pendingCount, loadInvitesCount: loadCommunityInvitesCount, manageRequest: manageCommunityRequest, memberSections, cardOpen: setOpenCard, loadMemberSection, invitable, loadInvitable, invite: inviteToCommunity, unban: unbanCommunityMember, posts: communityPosts, loadPosts: loadCommunityPosts, loadMorePosts: loadMoreCommunityPosts, createPost: createCommunityPost, deletePost: deleteCommunityPost, likePost: likeCommunityPost },
    map: mapSlice,
    minimap: minimapSlice,
    places: { open: placesOpen, toggle: togglePlaces, close: closePlaces, readSigned: readSignedPlace, worldAccess },
    events: { open: eventsOpen, toggle: toggleEvents, close: closeEvents, data: eventsData, memberOf: eventCommunities },
    shop: { open: shopOpen, toggle: toggleShop, request: shopRequest },
    create: { open: createOpen, toggle: toggleCreate, show: showCreate },
    photoMode: {
      snapshot: photoMode,
      active: photoMode?.active ?? false,
      capture: photoCapture,
      set: setPhotoModeEnabled,
      take: takePhoto
    },
    gallery: {
      open: galleryOpen,
      toggle: toggleGallery,
      fetchPage: fetchGalleryPage,
      metas: galleryMetas,
      loadPhoto: loadGalleryPhoto,
      loadWearables: loadGalleryWearables,
      setPublic: setGalleryPhotoPublic,
      remove: removeGalleryPhoto
    },
    permissions: {
      pending: permissionQueue,
      visit: visitAnswers.filter((e) => e.scene === sceneHash),
      triggered: triggeredPermissions,
      inForce: permissionsInForce.filter((e) => e.scene === sceneHash).map((e) => e.ty),
      scene: sceneHash,
      unseenDenied,
      markSeen: markPermissionsSeen,
      rules: permissionRules,
      loadRules: loadPermissionRules,
      setRule: setPermissionRule,
      clearRule: clearPermissionRule,
      resetDefaults: resetPermissions,
      resolve: resolvePermission
    },
    worldPassword: { pending: worldPassword, resolve: resolveWorldPassword },
    portables: { list: portables, stop: stopPortable, restart: restartSmartWearable },
    editor: { mode: editorMode, setMode: setEditorMode },
    mic: { enabled: mic.enabled, available: mic.available, sceneBlocked: mic.sceneBlocked, refusals: mic.refusals, keyHeld: mic.keyHeld, toggle: toggleMic },
    nearbyMutes: { muted: nearbyMuted, set: setNearbyMute },
    voiceChat: { state: voiceChatState, active: activeVoiceChats, activeLoaded: activeVoiceChatsLoaded, scene: sceneVoiceChat, guest: profile?.isGuest === true, act: voiceChatAct },
    nav,
    openExternalUrl,
    fetchSatelliteTile,
    setEngineViewport,
    lobbyStage: { preset: lobbyStagePresetState, offered: lobbyStageOffered, set: setLobbyStage },
    setInteractableArea,
    logout,
    menuOpen,
    hudHidden: uiHidden !== 'none',
    closeAllPanels,
    login: {
      status,
      account,
      authenticated,
      signedInAs,
      busy,
      error,
      engineReady,
      avatarLoaded,
      loadProgress,
      loadStep,
      startWithAccount,
      authPending: auth != null,
      held: MOCK_HOLD === 'returning',
      authCode: auth?.code ?? null,
      cancelLogin,
      cancelSignIn: () => cancelSignIn(),
      exploreAsGuest,
      acceptQueued: queuedGuest,
      emailAvailable: driverRef.current?.emailSendCode != null && driverRef.current.emailAvailable !== false,
      sendEmailCode,
      verifyEmailCode,
      emailQueued: queuedEmail != null,
    }
  }
}
