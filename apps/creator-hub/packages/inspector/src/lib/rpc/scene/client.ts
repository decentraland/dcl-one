import type { Transport } from '@dcl/mini-rpc';
import { RPC } from '@dcl/mini-rpc';
import type { NotificationRequest } from '../../../hooks/useSnackbar';
import type { SceneConsoleOutput } from '../../renderer/bevy/scene-console';
import type { RecordedEvent } from '../../recorder/types';

enum Method {
  OPEN_FILE = 'open_file',
  OPEN_PROJECT_FILE = 'open_project_file',
  RUN_AI_QUICK_ACTION = 'run_ai_quick_action',
  SAVE_PUBLISH_RULES = 'save_publish_rules',
  OPEN_DIRECTORY = 'open_directory',
  PUSH_NOTIFICATION = 'push_notification',
  BROADCAST_MOBILE_DEBUG_COMMAND = 'broadcast_mobile_debug_command',
  GET_FEATURE_FLAGS = 'get_feature_flags',
  UPDATE_SDK = 'update_sdk',
  GET_SDK_VERSION = 'get_sdk_version',
  SET_UI_DESIGNER_MODE = 'set_ui_designer_mode',
  OPTIMIZE_SCENE = 'optimize_scene',
  PROMPT_ASSISTANT = 'prompt_assistant',
  MENTION_ASSET = 'mention_asset',
  COPY_TO_CLIPBOARD = 'copy_to_clipboard',
  SET_CONSOLE_WINDOW_OPEN = 'set_console_window_open',
  PUSH_SCENE_CONSOLE = 'push_scene_console',
  NOTIFY_SCENE_METADATA = 'notify_scene_metadata',
  NOTIFY_READY = 'notify_ready',
  NOTIFY_SCENE_EDITED = 'notify_scene_edited',
  RECORD_EVENTS = 'record_events',
  GET_TEXTURE_TOOLS = 'get_texture_tools',
  RESIZE_TEXTURES = 'resize_textures',
  NOTIFY_SMART_ITEMS = 'notify_smart_items',
}

type Params = {
  [Method.OPEN_FILE]: { path: string };
  [Method.OPEN_PROJECT_FILE]: { path: string };
  [Method.RUN_AI_QUICK_ACTION]: { id: AiQuickAction };
  [Method.SAVE_PUBLISH_RULES]: { content: string };
  [Method.OPEN_DIRECTORY]: { path: string; createIfNotExists?: boolean };
  [Method.PUSH_NOTIFICATION]: { notification: NotificationRequest };
  [Method.BROADCAST_MOBILE_DEBUG_COMMAND]: { cmd: string; args: Record<string, unknown> };
  [Method.GET_FEATURE_FLAGS]: Record<string, never>;
  [Method.UPDATE_SDK]: Record<string, never>;
  [Method.GET_SDK_VERSION]: Record<string, never>;
  [Method.SET_UI_DESIGNER_MODE]: { open: boolean };
  [Method.OPTIMIZE_SCENE]: Record<string, never>;
  [Method.PROMPT_ASSISTANT]: { text: string };
  [Method.MENTION_ASSET]: AssetMention;
  [Method.COPY_TO_CLIPBOARD]: { text: string };
  [Method.SET_CONSOLE_WINDOW_OPEN]: { open: boolean };
  [Method.PUSH_SCENE_CONSOLE]: SceneConsoleOutput;
  [Method.NOTIFY_SCENE_METADATA]: SceneMetadataNotice;
  [Method.NOTIFY_READY]: Record<string, never>;
  [Method.NOTIFY_SCENE_EDITED]: Record<string, never>;
  [Method.RECORD_EVENTS]: { events: RecordedEvent[] };
  [Method.GET_TEXTURE_TOOLS]: Record<string, never>;
  [Method.RESIZE_TEXTURES]: { textures: TextureResizeRequest[] };
  [Method.NOTIFY_SMART_ITEMS]: SmartItemsNotice;
};

// What a texture's alpha channel is: how much of each pixel shows (`coverage`), or data the
// colour does not depend on (`data`). The host resizes the two differently.
export type TextureAlpha = 'coverage' | 'data';

// One texture for the host to resize to an exact size, in the format it has.
export type TextureResizeRequest = {
  data: Uint8Array;
  width: number;
  height: number;
  alpha: TextureAlpha;
};

// Whether the host has the toolchain that resizes textures, and the download it takes otherwise.
export type TextureTools = { installed: boolean; downloadSizeMb: number };

// The AI assistant's quick actions: write the game design document, or social media posts.
export type AiQuickAction = 'plan_game' | 'social_posts';

// A scene file (scene-relative path) or a built-in avatar animation, which has no file.
export type AssetMention = { path: string } | { builtInEmote: string };

export type SceneMetadataNotice = {
  title: string;
  scene: { base: string; parcels: string[] };
};

// The scene's smart items that are behind the catalog, and how updating them goes. `count` is of
// different items, not of their copies; `failed` is how many of them were left as they were.
// `half-updated` is a failure that left some files changed, unlike `failed`. `up-to-date` answers a
// creator who asks for an update when no item needs one anymore.
export type SmartItemsNotice = {
  status: 'outdated' | 'updating' | 'updated' | 'up-to-date' | 'failed' | 'half-updated';
  count: number;
  failed?: number;
};

type Result = {
  [Method.OPEN_FILE]: void;
  [Method.OPEN_PROJECT_FILE]: void;
  [Method.RUN_AI_QUICK_ACTION]: void;
  [Method.SAVE_PUBLISH_RULES]: void;
  [Method.OPEN_DIRECTORY]: void;
  [Method.PUSH_NOTIFICATION]: void;
  [Method.BROADCAST_MOBILE_DEBUG_COMMAND]: {
    ok: boolean;
    results: { sessionId: number; ok: boolean; data: unknown }[];
  };
  [Method.GET_FEATURE_FLAGS]: { flags: Record<string, boolean> };
  [Method.UPDATE_SDK]: { ok: boolean };
  [Method.GET_SDK_VERSION]: { version: string | null };
  [Method.SET_UI_DESIGNER_MODE]: void;
  [Method.OPTIMIZE_SCENE]: void;
  [Method.PROMPT_ASSISTANT]: void;
  [Method.MENTION_ASSET]: void;
  [Method.COPY_TO_CLIPBOARD]: void;
  [Method.SET_CONSOLE_WINDOW_OPEN]: void;
  [Method.PUSH_SCENE_CONSOLE]: void;
  [Method.NOTIFY_SCENE_METADATA]: void;
  [Method.NOTIFY_READY]: void;
  [Method.NOTIFY_SCENE_EDITED]: void;
  [Method.RECORD_EVENTS]: void;
  [Method.GET_TEXTURE_TOOLS]: TextureTools;
  [Method.RESIZE_TEXTURES]: { textures: Uint8Array[] };
  [Method.NOTIFY_SMART_ITEMS]: void;
};

export class SceneClient extends RPC<Method, Params, Result> {
  constructor(transport: Transport) {
    super('SceneRpcOutbound', transport);
  }

  openFile = (path: string) => {
    return this.request('open_file', { path });
  };

  // Opens a file of the scene (scene-relative path) the way the host opens it: a web page in the
  // browser, anything else in the creator's code editor.
  openProjectFile = (path: string) => {
    return this.request('open_project_file', { path });
  };

  // Opens the AI assistant with a quick action's prompt in its composer, not sent.
  runAiQuickAction = (id: AiQuickAction) => {
    return this.request('run_ai_quick_action', { id });
  };

  // Replaces the scene's `.dclignore`, the list of what a publish leaves out.
  savePublishRules = (content: string) => {
    return this.request('save_publish_rules', { content });
  };

  openDirectory = (path: string, createIfNotExists = false) => {
    return this.request('open_directory', { path, createIfNotExists });
  };

  pushNotification = (notification: NotificationRequest) => {
    return this.request('push_notification', { notification });
  };

  broadcastMobileDebugCommand = (cmd: string, args: Record<string, unknown> = {}) => {
    return this.request('broadcast_mobile_debug_command', { cmd, args });
  };

  /**
   * Pull the host's current feature flags. The host also PUSHES flags via
   * `set_feature_flags`, but that races a slow-to-boot inspector: building the
   * renderer is async, so the scene server can come up after the host's initial
   * push and the flags would be lost. Pulling on server-ready closes that race;
   * the push still covers flags that change afterwards.
   */
  getFeatureFlags = () => {
    return this.request('get_feature_flags', {});
  };

  updateSdk = () => {
    return this.request('update_sdk', {});
  };

  /**
   * The `@dcl/sdk` version installed in the scene, or null when the host can't read it. Asked
   * for on demand, not sent once as a config param, so it is still right after an SDK update.
   */
  getSdkVersion = () => {
    return this.request('get_sdk_version', {});
  };

  setUiDesignerMode = (open: boolean) => {
    return this.request('set_ui_designer_mode', { open });
  };

  optimizeScene = () => {
    return this.request('optimize_scene', {});
  };

  getTextureTools = () => {
    return this.request('get_texture_tools', {});
  };

  // The host resizes with its optimizer's toolchain, which it downloads first when it is missing.
  resizeTextures = (textures: TextureResizeRequest[]) => {
    return this.request('resize_textures', { textures });
  };

  // Ask the host to pop the debug console out into a separate window (#1272), or to close it
  // (dock it back into the inline tab).
  setConsoleWindowOpen = (open: boolean) => {
    return this.request('set_console_window_open', { open });
  };

  // What the scene played in the editor logs. The inspector's own console already has the lines;
  // the host opens the console and shows them in its separate window.
  pushSceneConsole = (output: SceneConsoleOutput) => {
    return this.request('push_scene_console', output);
  };

  notifySceneMetadata = (metadata: SceneMetadataNotice) => {
    return this.request('notify_scene_metadata', metadata);
  };

  // Tell the host the scene RPC server is up and can take its pushes. A host push sent before
  // this (e.g. right at the iframe's load event) times out on a slow-booting renderer, and the
  // host has no other way to learn that a reloaded iframe needs its state (debug console,
  // selected tabs) applied again.
  notifyReady = () => {
    return this.request('notify_ready', {});
  };

  // Tell the host the user changed the scene, so its title bar shows "Saving..." until the
  // data layer's write lands on disk.
  notifySceneEdited = () => {
    return this.request('notify_scene_edited', {});
  };

  // Open the AI assistant panel in the host and seed its composer with `text` (without
  // sending). Used by the Trigger Area inspector to hand a "when a player enters…" prompt
  // to the assistant.
  promptAssistant = (text: string) => {
    return this.request('prompt_assistant', { text });
  };

  // Mention a local asset in the AI assistant's next prompt. The host ignores it unless the
  // assistant is already open.
  mentionAsset = (mention: AssetMention) => {
    return this.request('mention_asset', mention);
  };

  // The browser clipboard API is denied inside the Electron host, so copies go through it.
  copyToClipboard = (text: string) => {
    return this.request('copy_to_clipboard', { text });
  };

  // The host shows the notice, and asks for the update with `update_smart_items`.
  notifySmartItems = (notice: SmartItemsNotice) => {
    return this.request('notify_smart_items', notice);
  };

  // A batch of what the user did while the host is recording a session (see lib/recorder).
  recordEvents = (events: RecordedEvent[]) => {
    return this.request('record_events', { events });
  };
}
