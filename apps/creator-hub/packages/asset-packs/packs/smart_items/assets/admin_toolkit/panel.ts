import type { Entity } from '@dcl/sdk/ecs';
import type { ASK } from './cast';
import type { SceneAdmin } from './moderation';
import type { Speaker, Track } from './video';

// What the panel shows on this admin's own screen: the open tab, what is picked in it, the open
// dialogs. None of it is shared. Drawing code reads `state` and changes it through the functions
// below.

export enum TabType {
  NONE = 'None',
  VIDEO_CONTROL = 'VideoControl',
  SMART_ITEMS_CONTROL = 'SmartItemsControl',
  TEXT_ANNOUNCEMENT_CONTROL = 'TextAnnouncementControl',
  MODERATION_CONTROL = 'ModerationControl',
}

type VideoTab = 'video-url' | 'live' | 'dcl-cast';

type ShowcaseHandlers = {
  onSelectTrack: (track: Track) => void;
  onSetDefault: () => void;
  onClose: () => void;
};

type State = {
  panelOpen: boolean;
  activeTab: TabType;
  videoControl: {
    selectedVideoPlayer: number | undefined;
    selectedTab: VideoTab | undefined;
    /** The confirmation that is open. */
    ask: keyof typeof ASK | undefined;
    /** The stream key that is in clear until `until` (ms), bound to its exact value. */
    keyShown: { key: string; until: number } | undefined;
    /** The URL field holds text that this admin typed and did not send. */
    urlEdited: boolean;
    participants: Speaker[];
    /** The speakers dialog, while it is open. */
    showcase: ShowcaseHandlers | undefined;
    /** The presentation dialog, while it is open. */
    sharePresentation: { onClose: () => void } | undefined;
  };
  smartItemsControl: {
    selectedSmartItem: number | undefined;
    /** The action picked for each smart item. */
    pickedActions: Map<Entity, string>;
  };
  textAnnouncementControl: { text: string };
  moderationControl: {
    showModalAdminList: boolean;
    adminToRemove: SceneAdmin | undefined;
    showModalBanList: boolean;
    unbanMessage: string | undefined;
  };
};

export const state: State = {
  panelOpen: false,
  activeTab: TabType.NONE,
  videoControl: {
    selectedVideoPlayer: undefined,
    selectedTab: undefined,
    ask: undefined,
    keyShown: undefined,
    urlEdited: false,
    participants: [],
    showcase: undefined,
    sharePresentation: undefined,
  },
  smartItemsControl: { selectedSmartItem: undefined, pickedActions: new Map() },
  textAnnouncementControl: { text: '' },
  moderationControl: {
    showModalAdminList: false,
    adminToRemove: undefined,
    showModalBanList: false,
    unbanMessage: undefined,
  },
};

// ── The panel and its tabs ─────────────────────────────────────────────────────

export function togglePanel() {
  state.panelOpen = !state.panelOpen;
}

/** Opens a tab. The one that is open closes. */
export function setActiveTab(tab: TabType) {
  state.activeTab = state.activeTab === tab ? TabType.NONE : tab;
}

// ── Video ──────────────────────────────────────────────────────────────────────

export function selectVideoSubTab(tab: VideoTab) {
  if (state.videoControl.selectedTab === tab) return;
  state.videoControl.selectedTab = tab;
  state.videoControl.ask = undefined;
}

/**
 * Goes to a section for a change that this admin did not make: another admin's source, or a
 * presentation that starts. It does not move under a press that this admin is about to make: an open
 * confirmation and a typed URL stay, with their controls. Returns false when it held back.
 */
export function followVideoSubTab(tab: VideoTab): boolean {
  const { ask: asking, urlEdited } = state.videoControl;
  const inUse = state.panelOpen && state.activeTab === TabType.VIDEO_CONTROL;
  if (inUse && (asking || urlEdited)) return false;
  selectVideoSubTab(tab);
  return true;
}

export function setUrlEdited(edited: boolean) {
  state.videoControl.urlEdited = edited;
}

/** Opens a confirmation, or closes it. */
export function ask(what: State['videoControl']['ask']) {
  state.videoControl.ask = what;
}

/** Shows the stream key in clear for 30 seconds, or hides it. */
export function showKey(key: string | undefined) {
  state.videoControl.keyShown = key ? { key, until: Date.now() + 30_000 } : undefined;
}

export function selectVideoPlayer(index: number) {
  state.videoControl.selectedVideoPlayer = index;
}

/**
 * Opens the panel on the DCL Cast section when a presentation starts, on `screen` if one already
 * shows the Cast. It never puts the Cast on a screen.
 */
export function showPresentation(screen?: number) {
  if (!followVideoSubTab('dcl-cast')) return;
  state.panelOpen = true;
  state.activeTab = TabType.VIDEO_CONTROL;
  if (screen !== undefined) selectVideoPlayer(screen);
}

export function setParticipants(participants: Speaker[]) {
  state.videoControl.participants = participants;
}

export function openShowcase(handlers: ShowcaseHandlers) {
  state.videoControl.showcase = handlers;
}

export function closeShowcase() {
  state.videoControl.showcase = undefined;
}

export function openSharePresentation(onClose: () => void) {
  state.videoControl.sharePresentation = { onClose };
}

export function closeSharePresentation() {
  state.videoControl.sharePresentation = undefined;
}

// ── Smart items ────────────────────────────────────────────────────────────────

export function selectSmartItem(index: number) {
  state.smartItemsControl.selectedSmartItem = index;
}

export function pickAction(entity: Entity, action: string) {
  state.smartItemsControl.pickedActions.set(entity, action);
}

// ── Announcements ──────────────────────────────────────────────────────────────

export function setAnnouncementText(text: string) {
  state.textAnnouncementControl.text = text;
}

// ── Moderation ─────────────────────────────────────────────────────────────────

export function openAdminList() {
  state.moderationControl.showModalAdminList = true;
}

export function closeAdminList() {
  state.moderationControl.showModalAdminList = false;
}

export function openBanList() {
  state.moderationControl.showModalBanList = true;
}

export function closeBanList() {
  state.moderationControl.showModalBanList = false;
}

export function confirmRemoveAdmin(admin: SceneAdmin) {
  state.moderationControl.adminToRemove = admin;
}

export function cancelRemoveAdmin() {
  state.moderationControl.adminToRemove = undefined;
}

export function setUnbanMessage(message: string | undefined) {
  state.moderationControl.unbanMessage = message;
}
