import { normalize } from '../../logic/own-writes';
import type { SceneBuildEvent } from '../../logic/scene-build-events';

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
 * Elapsed time decides only whether a bundle has the last edit, when their order can't tell
 * (`settle`, below).
 * Edits that the forward bridge doesn't send (scripts, smart items, tags and so on, see
 * `watchUnforwardedEdits`) need a reload of their own: `noteEdit()` marks the bundle that
 * gets them as one to reload on. While the scene is frozen that reload is deferred — a paused scene shows
 * nothing such an edit does, so reloading it mid-edit only disrupts — and Play consumes it
 * (`takeDeferredReload`), the way the standalone bevy-editor reloads a stale scene on
 * Play. A Play pressed before that bundle is there waits for it (`awaitBuild`).
 *
 * A save made during a build gets a bundle of its own, yet the build under way takes its
 * trigger line. And the line of an edit's save can come just before the edit does, so a
 * bundle built from an earlier save can look like the one with the edit. Such an edit stays
 * pending until the next bundle, or until none is expected any more (`settle`): `QUIET_MS`
 * after the bundle, longer by one build if a save came during that build, and not before
 * `SAVE_MS` after the edit if its save was reported neither since nor just before. A Play
 * waits that long too, `BUILD_WAIT_MS` at most, so a save or a build that fails never keeps the
 * scene from running. An edit whose save is reported later than that shows on the next reload.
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

/** How long a build is taken to last, from its trigger, until one is measured. */
const BUILD_MS = 1000;

/**
 * How long after an edit its save can still be reported. Measured: up to 210 ms for a scene of
 * 4000 items on a fast computer.
 */
const SAVE_MS = 2000;

/** A save reported this shortly before an edit is likely the edit's own. Measured: 1 ms. */
const SAVE_LEAD_MS = 50;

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
  noteEdit(): void;
  /**
   * Call on Play, before `takeDeferredReload`. True when an edit may be in no bundle yet:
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
  const { subscribe, isOwnWrite, reload, isRunning } = options;
  const quietMs = options.quietMs ?? QUIET_MS;
  const buildWaitMs = options.buildWaitMs ?? BUILD_WAIT_MS;

  let triggers: string[] = [];
  // An edit that no bundle surely has yet: a Play waits for it, but only until one reload.
  let edit: 'none' | 'new' | 'awaited' = 'none';
  // Whether a save was reported since the edit, and how many bundles can come before its own.
  let isEditSaved = false;
  let bundlesBeforeEdit = 0;
  // Until when the save of the edit is expected to be reported, if it wasn't just before the edit.
  let saveDueUntil = 0;
  // The last bundle has the edit, or is the last one without it.
  let isEditUnsure = false;
  // Bundles that can still come: at most one for each trigger. The two files of an autosave
  // are written together, so they count as one.
  let bundlesDue = 0;
  let lastTriggerAt = -Infinity;
  // When the build under way was triggered: before the last trigger, if that one came during it.
  let buildTriggeredAt = 0;
  let buildMs = BUILD_MS;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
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
    if ((isPlayWaiting || isEditUnsure) && edit === 'new') edit = 'awaited';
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

  /** After `delayMs` with no build event, no bundle is due any more. */
  const settle = (delayMs: number) => {
    if (settleTimer !== null) clearTimeout(settleTimer);
    settleTimer = setTimeout(
      () => {
        settleTimer = null;
        bundlesDue = 0;
        if (!isEditUnsure) return;
        isEditUnsure = false;
        edit = 'none';
        const requested = takeRequest();
        if (requested !== null) reloadNow(requested);
      },
      Math.min(delayMs, buildWaitMs),
    );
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

  const requestReload = (reason: string) => {
    if (requestedReason !== null) return;
    if (timer !== null) timerRequest ??= reason;
    else if (triggers.length > 0 || isEditUnsure) awaitBundle(reason);
    else scheduleReload(reason, reason);
  };

  /** Whether the bundle that landed can have the edit, which then stays pending if it is unsure. */
  const takeEdit = (): boolean => {
    if (edit === 'none' || !(isEditSaved || triggers.some(isSceneSave))) return false;
    isEditUnsure = !isEditSaved || bundlesBeforeEdit > 0;
    if (isEditUnsure) bundlesBeforeEdit--;
    else edit = 'none';
    return true;
  };

  const onBundleSaved = (hasEdit: boolean) => {
    if (triggers.length === 0 && !reloadCarried) {
      // A bundle with no trigger of its own is a rebuild that was already queued when
      // the previous bundle landed — the bundler serialises overlapping rebuilds, and
      // the previous bundle-saved took this cycle's trigger lines with it. Whatever
      // that bundle decided was really about THIS one, the first to embed those
      // triggers: repeat it, unless Play is still going to load the newest bundle.
      if (lastDecision === 'none' || (lastDecision === 'deferred' && deferredReload)) return;
      decide(lastEditOnly, 'a rebuild queued behind the previous bundle finished');
      return;
    }
    const changedSources = triggers.filter(
      file => !isEditorOutput(file) && !isOutsideSceneCode(file) && !isOwnWrite(file),
    );
    const codeChanged = changedSources.length > 0;
    triggers = [];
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

  const unsubscribe = subscribe(event => {
    if (event.kind === 'rebuild') {
      if (isSceneSave(event.file)) {
        if (!isEditSaved) bundlesBeforeEdit = bundlesDue;
        isEditSaved = true;
        isEditUnsure = false;
        saveDueUntil = 0;
      }
      if (isSceneSave(event.file) || !isEditorOutput(event.file)) {
        const now = performance.now();
        buildTriggeredAt = bundlesDue > 0 ? lastTriggerAt : now;
        lastTriggerAt = now;
        bundlesDue++;
      }
      triggers.push(event.file);
      settle(buildWaitMs);
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
        if (timerRequest !== null) awaitBundle(timerRequest);
        else reloadCarried = true;
        timerRequest = null;
      }
      return;
    }
    bundlesDue = Math.max(0, bundlesDue - 1);
    if (triggers.length > 0) {
      const tookMs = performance.now() - buildTriggeredAt;
      // Of three triggers or more, the build can be that of an earlier one, and longer.
      buildMs = triggers.length < 3 ? tookMs : Math.max(buildMs, tookMs);
    }
    const bundleDueMs = bundlesDue > 0 ? buildMs + quietMs : quietMs;
    settle(Math.max(bundleDueMs, saveDueUntil - performance.now()));
    const hasEdit = takeEdit();
    if (isEditUnsure && requestedReason !== null) {
      // The reload waits on, and covers whatever else this bundle brought.
      triggers = [];
      reloadCarried = false;
      lastDecision = 'reload';
      lastEditOnly = true;
      return;
    }
    const requested = takeRequest();
    onBundleSaved(hasEdit);
    if (requested === null) return;
    if (timer === null) scheduleReload(requested, requested);
    else timerRequest = requested;
  });

  return {
    noteEdit: () => {
      edit = 'new';
      isEditSaved = false;
      isEditUnsure = false;
      const now = performance.now();
      saveDueUntil = now - lastTriggerAt > SAVE_LEAD_MS ? now + SAVE_MS : 0;
      if (triggers.length > 0) return;
      // With no build under way, a reload that waits is due unless one starts now.
      const requested = takeRequest();
      if (requested !== null) scheduleReload(requested, requested);
    },
    awaitBuild: () => {
      const isBuilding = deferredReload && triggers.length > 0;
      if (edit !== 'new' && !isPlayWaiting && !isBuilding) return false;
      isPlayWaiting = true;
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
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (settleTimer !== null) clearTimeout(settleTimer);
      settleTimer = null;
      takeRequest();
    },
  };
}
