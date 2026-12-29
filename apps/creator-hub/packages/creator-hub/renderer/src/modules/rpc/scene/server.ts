import type { Transport } from '@dcl/mini-rpc';
import { RPC } from '@dcl/mini-rpc';

import type { TextureResizeRequest, TextureTools } from '/shared/types/optimizer';
import { ai, fs, editor, consoleWindow, misc, optimizer, pkg } from '#preload';

import { type Project } from '/shared/types/projects';
import type { AiAssetMention } from '/shared/types/ai';
import type { RecordedEvent } from '/shared/types/recording';
import { PACKAGES } from '/shared/types/pkg';
import { getPath, getWritablePath } from '../';
import type { Severity, SmartItemsNotice } from '../../store/snackbar/types';
import { store } from '../../store';
import { getOpenProject } from '/@/lib/open-project';
import { actions as aiActions } from '../../store/ai';
import { actions as snackbarActions } from '../../store/snackbar';
import { createGenericNotification } from '../../store/snackbar/utils';
import { t } from '../../store/translation/utils';
import { actions as workspaceActions } from '../../store/workspace';
import { actions as optimizerActions } from '../../store/optimizer';
import { forwardRecordedEvents } from '../../recording/session';

type NotificationRequest = {
  severity: Severity;
  message: string;
  // 0 = persistent + closeable; omit for the default auto-hide.
  duration?: number;
  // Secondary detail; a notification with a description renders closeable.
  description?: string;
};

export enum Method {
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

export type Params = {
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
  [Method.MENTION_ASSET]: AiAssetMention;
  [Method.COPY_TO_CLIPBOARD]: { text: string };
  [Method.SET_CONSOLE_WINDOW_OPEN]: { open: boolean };
  [Method.PUSH_SCENE_CONSOLE]: SceneConsoleOutput;
  [Method.NOTIFY_SCENE_METADATA]: { title: string; scene?: Project['scene'] };
  [Method.NOTIFY_READY]: Record<string, never>;
  [Method.NOTIFY_SCENE_EDITED]: Record<string, never>;
  [Method.RECORD_EVENTS]: { events: RecordedEvent[] };
  [Method.GET_TEXTURE_TOOLS]: Record<string, never>;
  [Method.RESIZE_TEXTURES]: { textures: TextureResizeRequest[] };
  [Method.NOTIFY_SMART_ITEMS]: SmartItemsNotice;
};

export type Result = {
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

// The AI assistant's quick actions (its "Plan Game" and "Promote Game" buttons).
type AiQuickAction = 'plan_game' | 'social_posts';
const isAiQuickAction = (id: unknown): id is AiQuickAction =>
  id === 'plan_game' || id === 'social_posts';

const DCL_IGNORE_FILE = '.dclignore';
// A publish list is a few dozen lines; anything near this is not one the editor wrote.
const MAX_PUBLISH_RULES_LENGTH = 64 * 1024;

/** What the scene played inside the editor logged (the inspector's `push_scene_console`). */
export type SceneConsoleOutput = {
  logs: string[];
  // The lines start a new run: they replace those of the last one.
  newRun: boolean;
  // The user pressed Play for this run: bring the console into view.
  open: boolean;
};

export type SceneRpcServerCallbacks = {
  // The inspector's scene RPC server is up and can take pushes (fires again for every
  // reloaded iframe).
  onReady?: () => void;
  // The user changed the scene; the data layer is writing it to disk.
  onSceneEdited?: () => void;
  // The scene played inside the editor logged something, or a run of it started.
  onSceneConsole?: (output: SceneConsoleOutput) => void;
};

/** Whether an entry of an inspector `record_events` batch is shaped like an event at all. */
function isRecordedEvent(event: unknown): event is RecordedEvent {
  return typeof event === 'object' && event !== null && !Array.isArray(event);
}

/** Identifies a layout regardless of the order its parcels are listed in. */

const layoutKey = (scene: { base: string; parcels: string[] } | undefined) =>
  scene ? `${scene.base}|${[...scene.parcels].sort().join(';')}` : undefined;

export class SceneRpcServer extends RPC<Method, Params, Result> {
  constructor(transport: Transport, project: Project, callbacks: SceneRpcServerCallbacks = {}) {
    super('SceneRpcOutbound', transport);

    this.handle('notify_ready', async () => {
      callbacks.onReady?.();
    });

    this.handle('notify_scene_edited', async () => {
      callbacks.onSceneEdited?.();
    });

    this.handle('record_events', async ({ events }) => {
      if (Array.isArray(events)) forwardRecordedEvents(events.filter(isRecordedEvent));
    });

    // The layout the editor reported last, seeded with the one it opened with. A notice
    // repeats it whenever only the title changed, and taking it again would undo parcels
    // picked meanwhile in the publish dialog (an editor that could not take them still
    // holds its old layout).
    let lastEditorLayout = layoutKey(project.scene);
    this.handle('notify_scene_metadata', async ({ title, scene }) => {
      const current = getOpenProject(store.getState()) ?? project;
      const layout = scene && layoutKey(scene);
      const layoutChanged = !!layout && layout !== lastEditorLayout;
      if (layout) lastEditorLayout = layout;
      store.dispatch(
        workspaceActions.updateProject({
          ...current,
          title: title || current.title,
          scene: layoutChanged ? scene : current.scene,
        }),
      );
    });

    this.handle('open_file', async ({ path }) => {
      const resolvedPath = await getPath(path, project);
      await editor.openCode(resolvedPath);
    });

    // A Local Assets file with nothing to preview: a web page opens in the browser, anything else
    // in the code editor. Main resolves the path inside the scene the editor has open.
    this.handle('open_project_file', async ({ path }) => {
      if (typeof path !== 'string' || path.trim() === '') return;
      await ai.openProjectFile(path);
    });

    // The Local Assets "design document" and "social media posts" buttons, before their file
    // exists: they do what the assistant's quick action buttons do.
    this.handle('run_ai_quick_action', async ({ id }) => {
      if (!isAiQuickAction(id)) return;
      if (store.getState().workspace.settings?.aiAssistant !== true) {
        store.dispatch(
          snackbarActions.pushSnackbar(
            createGenericNotification('info', t('editor.ai.quick_actions.turn_on')),
          ),
        );
        return;
      }
      store.dispatch(
        aiActions.setDraftPrompt({
          text: t(`editor.ai.quick_actions.${id}.prompt`),
          mode: 'quick_action',
        }),
      );
    });

    // The Local Assets "leave out / include when publishing" actions. The editor may not write dot
    // files, so this one is written here: always the `.dclignore` at the scene root, never another.
    this.handle('save_publish_rules', async ({ content }) => {
      if (
        typeof content !== 'string' ||
        content.length > MAX_PUBLISH_RULES_LENGTH ||
        content.includes('\0')
      ) {
        throw new Error('Invalid publish rules');
      }
      const resolvedPath = await fs.resolveWithin(project.path, DCL_IGNORE_FILE);
      await fs.writeFile(resolvedPath, content);
    });

    this.handle('open_directory', async ({ path, createIfNotExists }) => {
      const resolvedPath = createIfNotExists
        ? await getWritablePath(path, project)
        : await getPath(path, project);
      const isDir = await fs.isDirectory(resolvedPath);

      if (!isDir) {
        if (createIfNotExists) {
          console.info(`Path "${resolvedPath}" does not exist, creating...`);
          await fs.mkdir(resolvedPath);
        } else {
          console.error(`Path "${resolvedPath}" is not a directory`);
          return;
        }
      }

      await fs.showItemInFolder(resolvedPath);
    });

    this.handle('push_notification', async ({ notification }) => {
      store.dispatch(
        snackbarActions.pushSnackbar(
          createGenericNotification(notification.severity, notification.message, {
            duration: notification.duration,
            description: notification.description,
            scene: project.path,
          }),
        ),
      );
    });

    this.handle('notify_smart_items', async notice => {
      store.dispatch(snackbarActions.setSmartItemsNotice({ path: project.path, notice }));
    });

    this.handle('broadcast_mobile_debug_command', async ({ cmd, args }) => {
      return editor.broadcastMobileDebugCommand(cmd, args);
    });

    // The inspector pulls flags once its scene server is ready — the initial push
    // (setFeatureFlags) can land before a slow-booting renderer's server exists.
    this.handle('get_feature_flags', async () => {
      return { flags: store.getState().featureFlags.flags };
    });

    this.handle('update_sdk', async () => {
      const state = store.getState();
      if (state.editor.isInstallingProject) {
        return { ok: false };
      }
      const currentProject = state.editor.project ?? project;
      try {
        await store.dispatch(workspaceActions.updatePackages(currentProject)).unwrap();
        await store
          .dispatch(workspaceActions.fetchSdkCommandsVersion(currentProject.path))
          .unwrap();
        return { ok: true };
      } catch (error) {
        console.error('[SceneRpc] Failed to update the scene SDK', error);
        return { ok: false };
      }
    });

    // Read from disk on every call: the version changes under an open editor whenever the
    // scene's packages are updated.
    this.handle('get_sdk_version', async () => {
      const currentProject = store.getState().editor.project ?? project;
      try {
        const version = await pkg.getPackageVersion(currentProject.path, PACKAGES.SDK_PACKAGE);
        return { version: version ?? null };
      } catch (error) {
        console.error('[SceneRpc] Failed to read the scene SDK version', error);
        return { version: null };
      }
    });

    this.handle('optimize_scene', async () => {
      store.dispatch(optimizerActions.open());
    });

    // The import dialog resizes a model's textures that break the size constraints with the
    // optimizer's toolchain. It asks first whether the toolchain is here, to say so when the
    // import will download it.
    this.handle('get_texture_tools', async () => {
      const { status, downloadSizeMb } = await optimizer.tools();
      return { installed: status === 'ready', downloadSizeMb };
    });

    this.handle('resize_textures', async ({ textures }) => {
      return { textures: await optimizer.resizeTextures(textures) };
    });

    this.handle('prompt_assistant', async ({ text }) => {
      if (typeof text !== 'string' || text.trim() === '') return;
      if (store.getState().workspace.settings?.aiAssistant !== true) {
        store.dispatch(
          snackbarActions.pushSnackbar(
            createGenericNotification(
              'info',
              'Turn on the AI assistant in Settings → AI to describe what a Trigger Area does.',
            ),
          ),
        );
        return;
      }
      store.dispatch(aiActions.setDraftPrompt({ text, mode: 'replace' }));
    });

    // A double-click on a Local Assets entry. Only lands while the chat is visible (the reducer
    // gates on it), so it never opens the assistant on its own.
    this.handle('mention_asset', async mention => {
      const isText = (value: unknown) => typeof value === 'string' && value.trim() !== '';
      if ('path' in mention && isText(mention.path)) {
        store.dispatch(aiActions.addAssetMention({ path: mention.path }));
      } else if ('builtInEmote' in mention && isText(mention.builtInEmote)) {
        store.dispatch(aiActions.addAssetMention({ builtInEmote: mention.builtInEmote }));
      }
    });

    // Electron denies navigator.clipboard to the inspector iframe, so it copies through here.
    this.handle('copy_to_clipboard', async ({ text }) => {
      if (typeof text !== 'string') return;
      await misc.copyToClipboard(text);
    });

    // The console's pop-out / dock-back controls live inside the inspector iframe (#1272).
    // Opening the detached console window is a host concern, so the inspector asks for it here.
    this.handle('set_console_window_open', async ({ open }) => {
      if (typeof open !== 'boolean') return;
      try {
        if (open) {
          const locale = store.getState().translation.locale;
          await consoleWindow.openConsoleWindow(project.path, locale);
        } else {
          await consoleWindow.closeConsoleWindow();
        }
      } catch (error) {
        console.error('[SceneRpc] Failed to toggle the detached console window', error);
      }
    });

    this.handle('push_scene_console', async ({ logs, newRun, open }) => {
      if (!Array.isArray(logs) || !logs.every(line => typeof line === 'string')) return;
      callbacks.onSceneConsole?.({ logs, newRun: newRun === true, open: open === true });
    });

    this.handle('set_ui_designer_mode', async ({ open }) => {
      if (typeof open !== 'boolean') return;
      try {
        await store.dispatch(
          workspaceActions.updateProjectInfo({
            path: project.path,
            info: { uiDesignerOpen: open },
          }),
        );
      } catch (error) {
        console.error('[SceneRpc] Failed to persist the UI designer mode', error);
      }
    });
  }
}
