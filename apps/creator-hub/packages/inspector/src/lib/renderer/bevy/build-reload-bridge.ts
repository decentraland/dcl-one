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
 * Edits of scripts and smart items are the ones that need a reload of their own: the
 * forward bridge can't send them, so `noteEdit()` marks the bundle that gets them as one
 * to reload on. While the scene is frozen that reload is deferred — a paused scene shows
 * nothing such an edit does, so reloading it mid-edit only disrupts — and Play consumes it
 * (`takeDeferredReload`), the way the standalone bevy-editor reloads a stale scene on
 * Play. A Play pressed before that bundle is there waits for it (`awaitBuild`).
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

/** Bundle-saved events closer together than this are one reload (a burst of autosaves). */
const QUIET_MS = 300;

/** The longest a requested reload waits for the bundle of a rebuild under way. */
const BUILD_WAIT_MS = 5000;

const normalize = (file: string) => file.replace(/\\/g, '/').replace(/^\.\//, '');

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
   * the caller must not run the scene, which reloads as `requestReload` says. True once per
   * edit, so that a build that fails doesn't keep the scene from running.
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
  // An edit that no bundle has yet, and whether a Play has waited for it.
  let edit: 'none' | 'new' | 'awaited' = 'none';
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

  const scheduleReload = (reason: string, request: string | null) => {
    // An immediate reload also covers any reload that was waiting for Play.
    deferredReload = false;
    timerRequest = request;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      timerRequest = null;
      reload(reason);
    }, quietMs);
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
    requestedReason = reason;
    if (buildWaitTimer !== null) clearTimeout(buildWaitTimer);
    buildWaitTimer = setTimeout(() => {
      buildWaitTimer = null;
      requestedReason = null;
      if (timer === null) scheduleReload(reason, reason);
    }, buildWaitMs);
  };

  const requestReload = (reason: string) => {
    if (timer !== null || requestedReason !== null) return;
    if (triggers.length > 0) awaitBundle(reason);
    else scheduleReload(reason, reason);
  };

  const onBundleSaved = () => {
    // The save that triggered this cycle can be the one before the edit's: the two reach us in
    // any order. The edit's own then starts another cycle, on whose bundle the reload lands.
    const hasEdit = edit !== 'none' && triggers.some($ => normalize($) === COMPOSITE_FILE);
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
        : 'a script or smart item was edited';
    if (hasEdit) edit = 'none';
    reloadCarried = false;
    decide(editOnly, reason);
  };

  const unsubscribe = subscribe(event => {
    if (event.kind === 'rebuild') {
      triggers.push(event.file);
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
        if (timerRequest !== null) awaitBundle(timerRequest);
        else reloadCarried = true;
        timerRequest = null;
      }
      return;
    }
    const requested = requestedReason;
    requestedReason = null;
    if (buildWaitTimer !== null) clearTimeout(buildWaitTimer);
    buildWaitTimer = null;
    onBundleSaved();
    if (requested !== null && timer === null) scheduleReload(requested, requested);
  });

  return {
    noteEdit: () => {
      edit = 'new';
    },
    awaitBuild: () => {
      if (edit !== 'new' && !(deferredReload && triggers.length > 0)) return false;
      if (edit === 'new') edit = 'awaited';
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
      if (buildWaitTimer !== null) clearTimeout(buildWaitTimer);
      buildWaitTimer = null;
    },
  };
}
