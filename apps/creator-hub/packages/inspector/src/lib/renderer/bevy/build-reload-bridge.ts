import { normalize } from '../../logic/own-writes';
import type { SceneBuildEvent } from '../../logic/scene-build-events';
import type { PendingEdits } from './pending-edits';

/**
 * Hot-reload the engine scene for code changes, and only for those.
 *
 * Every edit in the Bevy editor rebuilds the scene bundle: the data layer autosaves
 * `assets/scene/main.composite` (+ the generated `entity-names.ts`), and the realm's
 * `sdk-commands start` rebuilds `bin/index.js` from it. Those rebuilds must NOT reload
 * the scene — the edit is already live in the engine through the forward bridge, and a
 * reload mid-drag is what #1391 was about. A rebuild triggered by a file saved in an IDE
 * (anything else, typically under `src/`) MUST reload: the running instance predates
 * the code (#1419).
 *
 * The host relays the bundler's own per-cycle events (the trigger files, then "bundle
 * saved"), so the two cases are told apart by the files a cycle names, never by timing.
 * Edits that the forward bridge doesn't send (scripts, smart items, tags and so on, see
 * `watchUnforwardedEdits`) need a reload of their own: `noteEdit()` marks the bundle that
 * gets them as one to reload on. While the scene is frozen that reload is deferred — a paused
 * scene shows nothing such an edit does, so reloading it mid-edit only disrupts — and Play
 * consumes it (`takeDeferredReload`), the way the standalone bevy-editor reloads a stale scene on
 * Play. A Play pressed before that bundle is there waits for it (`awaitBuild`).
 *
 * The build events don't tell which bundle has an edit: the save of an edit can be reported
 * just before the edit or long after it, and a save made during a build gets a bundle of its
 * own, although the build under way takes its trigger line. So with every bundle the built scene
 * itself is asked (`PendingEdits`). An edit that it lacks waits for a later bundle (the second
 * save of the scene without it counts as one with it, or it could wait forever), and so does
 * a Play, `BUILD_WAIT_MS` at most: a save or a build that fails never keeps the scene from
 * running, and an edit that is built after that wait reloads the running scene.
 *
 * Same-origin writes the inspector makes itself (code mode splicing `src/ui/*.tsx`) are
 * excluded through `isOwnWrite`.
 *
 * Trigger files arrive scene-relative (the host strips the project root), so both
 * checks are exact matches — a nested look-alike path never passes as an output.
 */

/** Where the editor's autosave writes the scene. */
const COMPOSITE_FILE = 'assets/scene/main.composite';
/** Files the editor's autosave writes; a cycle triggered only by these is not a code change. */
const EDITOR_OUTPUT_FILES = [COMPOSITE_FILE, 'assets/scene/entity-names.ts'];

const isSceneSave = (file: string) => normalize(file) === COMPOSITE_FILE;

/** Bundle-saved events closer together than this are one reload (a burst of autosaves). */
const QUIET_MS = 300;

/** The longest a requested reload waits for the bundle of a rebuild under way. */
const BUILD_WAIT_MS = 5000;

export function isEditorOutput(file: string): boolean {
  return EDITOR_OUTPUT_FILES.includes(normalize(file));
}

/**
 * Version control, editor and agent folders, the same list `@dcl/sdk-commands` keeps out of
 * its bundle watcher. Other dot-named folders may hold code the scene imports.
 */
const TOOL_FOLDERS = new Set(['.git', '.claude', '.agents', '.editor']);

/**
 * Is this trigger under a tool folder (`.claude/`, `.agents/`, `.git/`, `.editor/`)? Nothing
 * there is part of the scene bundle; agent skills synced into those folders would otherwise
 * reload the scene. Only a scene-relative path is judged: an absolute one (the host could not
 * strip the scene root) may pass through one of those folders above the scene, and must
 * still reload.
 */
export function isOutsideSceneCode(file: string): boolean {
  const normalized = normalize(file);
  if (normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)) return false;
  return normalized.split('/').some(part => TOOL_FOLDERS.has(part));
}

export interface BuildReloadBridgeOptions {
  /** Subscribe to the relayed bundler events. Returns the unsubscribe. */
  subscribe: (listener: (event: SceneBuildEvent) => void) => () => void;
  /** Was this trigger file written by the inspector itself? */
  isOwnWrite: (file: string) => boolean;
  /** The edits that the forward bridge doesn't send and the built scene doesn't have yet. */
  edits: PendingEdits;
  /** Reload the engine scene (the Stop/reset path, preserving the run state). `reason`
   * names what made the bundle stale, for the console. */
  reload: (reason: string) => void;
  /** Is the scene running (unfrozen)? A reload for an edit alone waits for Play while frozen. */
  isRunning: () => boolean;
  /** Test seam. */
  quietMs?: number;
  /** Test seam. */
  buildWaitMs?: number;
}

export interface BuildReloadBridge {
  /** The scene was edited in a way that shows only once it is loaded from a bundle with the edit. */
  noteEdit: PendingEdits['add'];
  /**
   * Call on Play, before `takeDeferredReload`. True when an edit is in no bundle yet:
   * the caller must not run the scene, which reloads as `requestReload` says. True until that
   * reload, and then no more for the edit, so that a build that fails doesn't keep the scene
   * from running.
   */
  awaitBuild(): boolean;
  /**
   * Call on Play (and on Stop, which reloads anyway). True when an edit landed
   * in a bundle while the scene was frozen: the caller must reload before running,
   * or Play resumes an instance built before the edit. Clears the flag.
   */
  takeDeferredReload(): boolean;
  /**
   * Reload whether or not the scene runs, after the quiet window, on the bundle of a
   * rebuild under way or started within that window, waiting at most `BUILD_WAIT_MS`
   * for it. A reload already scheduled covers the request.
   */
  requestReload(reason: string): void;
  disconnect(): void;
}

export function createBuildReloadBridge(options: BuildReloadBridgeOptions): BuildReloadBridge {
  const { subscribe, isOwnWrite, edits, reload, isRunning } = options;
  const quietMs = options.quietMs ?? QUIET_MS;
  const buildWaitMs = options.buildWaitMs ?? BUILD_WAIT_MS;

  let triggers: string[] = [];
  // Whether a Play waits for the pending edits: only until one reload.
  let isEditAwaited = false;
  // A bundle built from a save lacks some of them, so another one is due.
  let isEditMissing = false;
  // Bundles whose scene is being read for the pending edits.
  let checks = 0;
  let isConnected = true;
  // A Play waits for the pending reload.
  let isPlayWaiting = false;
  // A reload was due but a new cycle started first: reload on THAT cycle's bundle instead,
  // so a burst never loads a bundle that is about to be superseded.
  let reloadCarried = false;
  let requestedReason: string | null = null;
  let buildWaitTimer: ReturnType<typeof setTimeout> | null = null;
  let deferredReload = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerRequest: string | null = null;
  // What the last bundle decided, so a bundle that follows it with no trigger of its
  // own can inherit the decision (see the empty-trigger branch below).
  let lastDecision: 'none' | 'reload' | 'deferred' = 'none';
  let lastEditOnly = false;

  const reloadNow = (reason: string) => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    timerRequest = null;
    deferredReload = false;
    if (isPlayWaiting) isEditAwaited = false;
    isPlayWaiting = false;
    reload(reason);
  };

  const scheduleReload = (reason: string, request: string | null) => {
    // An immediate reload also covers any reload that was waiting for Play.
    deferredReload = false;
    timerRequest = request;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => reloadNow(reason), quietMs);
  };

  const takeRequest = () => {
    const requested = requestedReason;
    requestedReason = null;
    if (buildWaitTimer !== null) clearTimeout(buildWaitTimer);
    buildWaitTimer = null;
    return requested;
  };

  const decide = (editOnly: boolean, reason: string) => {
    lastEditOnly = editOnly;
    if (editOnly && !isRunning()) {
      deferredReload = true;
      lastDecision = 'deferred';
      return;
    }
    lastDecision = 'reload';
    scheduleReload(reason, null);
  };

  const awaitBundle = (reason: string) => {
    takeRequest();
    requestedReason = reason;
    buildWaitTimer = setTimeout(() => {
      takeRequest();
      if (timer === null) scheduleReload(reason, reason);
    }, buildWaitMs);
  };

  /** A reload that is scheduled when a new cycle starts waits for the bundle of that cycle. */
  const carryReload = () => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
    if (timerRequest !== null) awaitBundle(timerRequest);
    else reloadCarried = true;
    timerRequest = null;
  };

  const requestReload = (reason: string) => {
    if (requestedReason !== null) return;
    const isBundleDue = triggers.length > 0 || checks > 0 || (isEditMissing && isEditAwaited);
    if (timer !== null) {
      timerRequest ??= reason;
      if (isBundleDue) carryReload();
    } else if (isBundleDue) awaitBundle(reason);
    else scheduleReload(reason, reason);
  };

  const decideOnBundle = (files: string[], hasEdit: boolean) => {
    const isFirstWithEdit = hasEdit && lastDecision !== 'reload';
    if (files.length === 0 && !reloadCarried && !isFirstWithEdit) {
      // A bundle with no trigger of its own is a rebuild that was already queued when
      // the previous bundle landed — the bundler serialises overlapping rebuilds, and
      // the previous bundle-saved took this cycle's trigger lines with it. Whatever
      // that bundle decided was really about THIS one, the first to embed those
      // triggers: repeat it, unless Play is still going to load the newest bundle.
      if (lastDecision === 'none' || (lastDecision === 'deferred' && deferredReload)) return;
      decide(lastEditOnly, 'a rebuild queued behind the previous bundle finished');
      return;
    }
    const changedSources = files.filter(
      file => !isEditorOutput(file) && !isOutsideSceneCode(file) && !isOwnWrite(file),
    );
    const codeChanged = changedSources.length > 0;
    if (!codeChanged && !hasEdit && !reloadCarried) {
      lastDecision = 'none';
      return;
    }
    const editOnly = !codeChanged && !reloadCarried;
    const reason = codeChanged
      ? `source changed: ${changedSources.join(', ')}`
      : reloadCarried
        ? 'carried over from an interrupted reload'
        : 'an edit that is not sent live';
    reloadCarried = false;
    decide(editOnly, reason);
  };

  /** `files` started the build of the bundle, and `hasEdit` tells if it brings a pending edit. */
  const onBundleSaved = (files: string[], hasEdit: boolean) => {
    isEditMissing = edits.size > 0 && (isEditMissing || files.some(isSceneSave));
    if (edits.size === 0) isEditAwaited = false;
    if (isEditMissing && isEditAwaited && requestedReason !== null) {
      // The reload waits on, and covers whatever else this bundle brought.
      reloadCarried = false;
      lastDecision = 'reload';
      lastEditOnly = true;
      return;
    }
    const requested = takeRequest();
    decideOnBundle(files, hasEdit);
    if (requested !== null) {
      if (timer === null) scheduleReload(requested, requested);
      else timerRequest = requested;
    }
    // A cycle that started while the built scene was read.
    if (triggers.length > 0) carryReload();
  };

  const unsubscribe = subscribe(event => {
    if (event.kind === 'rebuild') {
      triggers.push(event.file);
      carryReload();
      return;
    }
    const files = triggers;
    triggers = [];
    if (edits.size === 0) {
      onBundleSaved(files, false);
      return;
    }
    checks++;
    void edits.takeBuilt(files.some(isSceneSave)).then(hasEdit => {
      checks--;
      if (isConnected) onBundleSaved(files, hasEdit);
    });
  });

  return {
    noteEdit: (entity, component) => {
      edits.add(entity, component);
      isEditAwaited = true;
    },
    awaitBuild: () => {
      const isBuilding = deferredReload && triggers.length > 0;
      if (!isEditAwaited && !isPlayWaiting && !isBuilding) return false;
      isPlayWaiting = true;
      // untranslated: a log
      requestReload('Play waited for the last edit');
      return true;
    },
    takeDeferredReload: () => {
      const due = deferredReload;
      deferredReload = false;
      return due;
    },
    requestReload,
    disconnect: () => {
      isConnected = false;
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
      timer = null;
      takeRequest();
    },
  };
}
