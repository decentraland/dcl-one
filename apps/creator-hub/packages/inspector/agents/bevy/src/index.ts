import { engine } from '@dcl/sdk/ecs';
import { getPlayer } from '@dcl/sdk/players';
import { isFrozenSceneStatus } from '@dcl/inspector-bevy-protocol';

import { setActivityReporting, setActivitySceneFrozen, setupActivityReporting } from './activity';
import { bus } from './bus';
import { getBevyApi } from './bevy-api';
import { setAvatarVisible } from './avatar-visibility';
import {
  frameTarget,
  resetCamera,
  setCameraMode,
  setCameraSceneOffset,
  setFlyInput,
  setupCamera,
  flyTo,
  zoomCamera,
} from './camera';
import {
  getGroundPointAtPointer,
  getPointerRayAtPointer,
  getSceneOffset,
  setGizmoGround,
  setSpawnGizmo,
  setupGizmo,
  setSelectedEntity,
  setSceneOffset,
  setEditingEnabled,
} from './gizmo';
import { getDefaultSpawnWorld, redrawSpawnAreas, setSpawnAreas } from './spawn-areas';
import { redrawBrokenAssets, setBrokenAssets } from './broken-assets';
import { redrawAvatarHitboxes, setAvatarHitboxes } from './avatar-hitboxes';
import { setBackdrop, setupBackdrop } from './backdrop';
import { answerWhenDrawn, setupDrawn } from './drawn';
import { setFloorShown, setupFloor } from './floor';
import { landAfterReload, placeOnSpawn } from './reload-landing';
import { nextSceneOffset } from './scene-origin';
import type { ParcelCoords } from './scene-origin';
import { createSceneUiVisibility, freezeEvent, sceneUiVisibleAfter } from './scene-ui-visibility';
import { cleanErrorMessage, isDevWarning } from './scene-errors';
import {
  isEngineFailure,
  isSceneBroken,
  NOT_RESPONDING,
  readSceneLogs,
  toConsoleEntry,
} from './scene-logs';
import { pinScene, repinScene } from './scene-pin';
import { setCameraLockAllowed, setToolOverlay, setToolPointer, setupToolSurface } from './tool';

/**
 * Super-user editor agent for the inspector's Bevy renderer.
 *
 * The stock engine exposes no console command to learn what's under a viewport
 * click, so — like bevy-editor — picking + gizmo dragging are done scene-side
 * from a privileged (portableExperiences: enabled) scene that can Raycast
 * against and edit the inspected scene. Results are posted to the inspector host
 * over a same-origin BroadcastChannel; the inspector turns them into
 * `events.emit('pick' | 'gizmoCommit' | 'gizmoCommitEnd', …)`.
 *
 * Loaded into the engine via `?systemScene=` (a portable experience). Boot order
 * matters: log in first (identity, else the engine hangs), then pin the
 * inspected scene (so the super-user raycast is routed to it). Selection comes
 * from the inspector over the bus (`set-selection`).
 *
 * Scope: pick (click → select) + minimal translate gizmo. No rotate/scale, no
 * TextureCamera composite. The gizmo module owns pointer-down (one raycast for
 * both grab and pick), so index.ts only wires selection + boot.
 */

/** The pinned inspected scene's content hash (set by pinInspectedScene). Used to
 * scope `reload <hash>` for Stop/reset so only the inspected scene restarts, not
 * the editor-agent portable. */
let pinnedSceneHash: string | null = null;

/** The pinned scene's parcels, as the engine lists them (set by pinInspectedScene). */
let inspectedParcels: ParcelCoords[] = [];

/** The inspected scene's base parcel, as the inspector sends it (`set-scene-base`).
 * Null until it arrives. */
let inspectedBase: ParcelCoords | null = null;

/**
 * Point the scene-local → engine-world offset at the inspected scene's origin
 * parcel (see scene-origin.ts) and redraw the markers placed with the previous
 * one. The base and the parcels arrive separately and in either order.
 */
function applySceneOrigin(): void {
  const next = nextSceneOffset(inspectedParcels, inspectedBase, getSceneOffset());
  if (!next) return;
  setSceneOffset(next.offset);
  setCameraSceneOffset(next.offset);
  if (!next.changed) return;
  redrawSpawnAreas();
  redrawBrokenAssets();
  redrawAvatarHitboxes();
}

/** The inspected scene's UI: hidden while stopped, shown from Play on (a Pause
 * keeps it). Needs no pinned hash, so it can be applied before the scene is even
 * loaded. */
const sceneUi = createSceneUiVisibility({
  getRunner: () => {
    const api = getBevyApi();
    return api ? (command, args) => api.consoleCommand(command, args) : null;
  },
  onError: e => console.error('[bevy-agent] show_ui failed:', e),
});

/**
 * The engine auto-freezes an editor scene after main() runs once (bevy-explorer
 * #1015 — `refreeze_at_tick`), gated on the `editor: true` boot flag we pass in
 * host-boot.js. So the agent must NOT force-freeze on boot/reset: the engine owns
 * freezing, and an agent freeze would race it (Stop lands on frame 0 instead of
 * the deterministic "main ran once").
 *
 * TRUE since the engine pin was bumped to a build that includes #1015
 * (packages/inspector/package.json). The engine owns freezing, but hiding the
 * scene's UI while stopped is still ours (`sceneUi`). The play/stop toggle still
 * rides /freeze_scene · /unfreeze_scene.
 */
const ENGINE_AUTO_FREEZES_EDITOR_SCENE = true;

export function main(): void {
  // Inspector → agent messages.
  bus.onSceneMessage(msg => {
    // Track the current selection + its world position so the gizmo attaches to
    // it (the agent can't read the inspected scene's Transform).
    if (msg.kind === 'set-selection') {
      setSelectedEntity(msg.entities, msg.mode, msg.alignToWorld, msg.snap);
      // Outline the selected entities in the viewport (render-only, never saved —
      // see the engine's /highlight). Empty selection clears it. Use the dedicated
      // `highlight` list (includes LOCKED entities, which have no gizmo but still
      // outline — #1444); fall back to the gizmo `entities` for older callers.
      highlightEntities(msg.highlight ?? msg.entities.map(e => e.entity));
      return;
    }
    // Drag-drop placement: raycast the ground under the pointer and reply with
    // the scene-local point (null if the ray misses). The inspector awaits the
    // matching `id`, falling back to a default if we can't answer.
    if (msg.kind === 'query-drop-point') {
      bus.postToPage({
        kind: 'drop-point',
        id: msg.id,
        position: getGroundPointAtPointer(msg.ndc),
        ray: getPointerRayAtPointer(msg.ndc),
      });
      return;
    }
    // Toggle the editor camera (native avatar ⇄ editor fly-camera).
    if (msg.kind === 'set-camera') {
      setCameraMode(msg.mode);
      return;
    }
    // Frame an entity with the editor camera (world position supplied by the
    // inspector, which owns the Transform).
    if (msg.kind === 'focus-camera') {
      frameTarget(msg.position);
      return;
    }
    // Reset the editor camera to a default framing of the scene.
    if (msg.kind === 'reset-camera') {
      resetCamera(msg.position);
      return;
    }
    // Move the editor camera to a pose, eased or at once.
    if (msg.kind === 'fly-camera') {
      flyTo(msg.position, msg.target, msg.seconds);
      return;
    }
    // Dolly the editor fly-camera in/out (toolbar zoom buttons + scroll).
    if (msg.kind === 'zoom-camera') {
      zoomCamera(msg.delta);
      return;
    }
    // Show/hide the spawn-point move-handle at a scene-local position.
    if (msg.kind === 'gizmo-ground') {
      setGizmoGround(msg.lift);
      return;
    }
    if (msg.kind === 'set-spawn-gizmo') {
      setSpawnGizmo(msg.position);
      return;
    }
    // The inspected scene's base parcel: the origin of every scene-local position.
    if (msg.kind === 'set-scene-base') {
      inspectedBase = { x: msg.base.x, y: msg.base.y };
      applySceneOrigin();
      return;
    }
    if (msg.kind === 'set-stage') {
      setFloorShown(msg.shown && !msg.backdrop);
      setBackdrop(msg.backdrop ?? null);
      return;
    }
    if (msg.kind === 'query-drawn') {
      answerWhenDrawn(msg.id);
      return;
    }
    // Draw the scene's spawn areas (translucent boxes; #1374).
    if (msg.kind === 'set-spawn-areas') {
      setSpawnAreas(msg.areas, msg.shown);
      return;
    }
    if (msg.kind === 'set-broken-assets') {
      setBrokenAssets(msg.assets);
      return;
    }
    if (msg.kind === 'set-avatar-hitboxes') {
      setAvatarHitboxes(msg.hitboxes);
      return;
    }
    // Freeze (static) or run the inspected scene (the toolbar's run/freeze toggle).
    if (msg.kind === 'set-scene-frozen') {
      setActivitySceneFrozen(msg.frozen);
      void setSceneFrozen(msg.frozen, msg.stopped);
      return;
    }
    // Stop/reset: restart the inspected scene to its initial state (toolbar Stop).
    if (msg.kind === 'reset-scene' || msg.kind === 'reload-scene') {
      void resetScene(msg.kind, msg.id, msg.paused === true);
      return;
    }
    if (msg.kind === 'repin-scene') {
      void repinLostScene();
      return;
    }
    // Fly-camera keys held on the host, which swallows them on the engine window
    // while the free camera is active so they can't also walk the avatar.
    if (msg.kind === 'set-fly-input') {
      setFlyInput(msg);
      return;
    }
    // Show/hide the player's avatar (hidden while editing a frozen scene with the
    // free camera; shown on Play or in the player camera).
    if (msg.kind === 'set-avatar-visible') {
      setAvatarVisible(msg.visible);
      return;
    }
    // Enable/disable viewport editing (click-to-pick + gizmo grab). Disabled lets
    // clicks reach the running scene so the user can test mechanics (#1458).
    if (msg.kind === 'set-tool-pointer') {
      setToolPointer(msg.capture, msg.stream);
      return;
    }
    if (msg.kind === 'set-camera-lock-allowed') {
      setCameraLockAllowed(msg.allowed);
      return;
    }
    if (msg.kind === 'set-tool-overlay') {
      setToolOverlay(msg.id, msg.lines);
      return;
    }
    if (msg.kind === 'set-editing-enabled') {
      setEditingEnabled(msg.enabled);
      return;
    }
    // Session recorder: report pointer target / scene clicks / player moves.
    if (msg.kind === 'set-activity-reporting') {
      setActivityReporting(msg.enabled);
      return;
    }
  });

  // setupGizmo installs the pointer-down handler (grab-or-pick) + drag system.
  setupGizmo();
  setupToolSurface();
  // setupCamera installs the (initially inactive) editor fly-camera.
  setupCamera();
  setupFloor();
  setupBackdrop();
  setupDrawn();
  // setupActivityReporting installs the player-move sampler (idle until reporting).
  setupActivityReporting(getSceneOffset);
  // Follow the inspected scene's log: its console output goes to the editor's console, and
  // a runtime error (#1448) also stops the scene. The SDK wraps main() (and each system) in
  // a try/catch that `console.error(e)`s the throw, so an uncaught scene error surfaces as a
  // SceneError log entry (prefixed "ERROR ") — NOT a SystemError, which the engine only
  // records for its own runtime failures. Throttled — the agent (a super scene) keeps
  // ticking even while the inspected scene is frozen.
  setupSceneLogWatch();

  void boot();
}

// --- Scene log watch: console output and runtime errors (#1448) ---

const LOG_CHECK_INTERVAL = 0.5; // seconds
/** What the engine keeps of a scene's log, so the first read misses none of it. */
const LOG_BACKLOG = '1000';
/** Lines per read of an engine without the log cursor, which repeats them every time. */
const LOG_WINDOW = '100';

let sinceLogCheck = 0;
/** The engine's log cursor after the last read: the next one returns only newer lines. */
let logCursor: string | undefined;
/** Entries already reported, for an engine without the cursor. Cleared on Stop/reset
 * (the reloaded scene starts a fresh log). */
const reportedLogs = new Set<string>();
/** The scene instance being read (`scene-logs`). Starts at the clock so an agent restarted
 * by an engine reboot does not repeat an earlier one. */
let sceneInstance = Date.now();
let logRead: Promise<void> | null = null;
/** While the scene reloads, a line can't be told to be the old instance's or the new one's. */
let logsPaused = false;
/** Whether the editor knows the engine stopped this instance: a hung scene stops with
 * nothing in its log. */
let stopReported = false;
/** Whether the last read held a failure the engine logged. It may have stopped the scene just
 * after that read asked for its state. */
let failedInLastRead = false;

/** Report the scene's new log entries. One read at a time: two would share a cursor. */
function reportSceneLogs(): Promise<void> {
  logRead ??= readNewSceneLogs().finally(() => {
    logRead = null;
  });
  return logRead;
}

async function readNewSceneLogs(): Promise<void> {
  const api = getBevyApi();
  if (!api) return;
  const isFirstRead = logCursor === undefined && reportedLogs.size === 0;
  let reply: string;
  let isStopped: boolean;
  try {
    // Before the log: the engine logs a failure as it stops the scene, so a log read after
    // the scene is seen stopped holds it. An engine without the command still has the log.
    const stats = stopReported ? '' : await api.consoleCommand('scene_stats', []).catch(() => '');
    isStopped = isSceneBroken(stats);
    reply = await api.consoleCommand(
      'scene_logs',
      logCursor !== undefined ? ['--since', logCursor] : [isFirstRead ? LOG_BACKLOG : LOG_WINDOW],
    );
  } catch {
    return; // no pinned scene yet / command failed — nothing to report
  }
  const { latestSeq, lines } = readSceneLogs(reply);
  logCursor = latestSeq ?? logCursor;
  const fresh = lines.filter(line => !reportedLogs.has(line.key));
  if (latestSeq === undefined) for (const line of fresh) reportedLogs.add(line.key);
  const hasFailure = fresh.some(isEngineFailure);
  if (isStopped && !hasFailure && !failedInLastRead) fresh.push(NOT_RESPONDING);
  stopReported ||= isStopped;
  failedInLastRead = hasFailure;
  if (fresh.length === 0) return;
  // The log goes first, so the console already holds the error when the host stops the scene.
  bus.postToPage({
    kind: 'scene-logs',
    instance: sceneInstance,
    entries: fresh.map(toConsoleEntry),
  });
  // A scene-side throw the SDK caught and console.error'd (prefixed "ERROR ") and an
  // engine-level failure both mean the scene is broken.
  for (const { isError, message } of fresh) {
    // A framework development warning is not fatal: the scene keeps running.
    if (!isError || isDevWarning(message)) continue;
    bus.postToPage({ kind: 'scene-error', message: cleanErrorMessage(message) });
  }
}

/** Install the throttled scene-log poll. */
function setupSceneLogWatch(): void {
  engine.addSystem((dt: number) => {
    sinceLogCheck += dt;
    if (sinceLogCheck < LOG_CHECK_INTERVAL || logsPaused) return;
    sinceLogCheck = 0;
    void reportSceneLogs();
  });
}

async function boot(): Promise<void> {
  // Hide the inspected scene's UI before it exists: the engine applies the hidden
  // default to the UI root it creates once the player settles into the scene, so
  // the UI never shows in the initial stopped state. Not awaited, so login never
  // waits on the console; sent again after the pin below in case this first send
  // failed.
  void sceneUi.reassert();
  await autoLogin();
  await pinInspectedScene();
  // Freeze the day/night clock at noon so the skybox doesn't drift into night
  // while the scene sits open (the day/night clock advances with the wall clock
  // even while the scene is frozen — freezing the SCENE doesn't freeze TIME).
  // Before `editor-ready`: the host answers that with the clock a running scene
  // needs (syncSceneClock in forward-edits.ts), which this pin must not undo.
  await pinSkyboxTime();
  // Announce we're listening + the scene offset is known, so the host (re)sends
  // one-shot pushed state — the spawn areas especially. This MUST come AFTER
  // pinInspectedScene: it sets the scene→world offset the agent adds when placing
  // the spawn markers; firing before it would place them at the origin parcel
  // (invisible in the real scene) — the bug where areas only appeared after a
  // move re-posted them post-boot. Fires again after an engine reboot (which
  // restarts the agent and re-runs boot).
  bus.postToPage({ kind: 'editor-ready' });
  // Editor default: AVATAR camera (do NOT force free on boot). Forcing free here
  // (`ec468098`) disabled the player's input before it ever became the engine's
  // active movement controller, and toggling back to avatar then never restored
  // walking — the WASD-walk regression. Booting in avatar (as before `ec468098`,
  // and as bevy-editor does) keeps the avatar walkable; a free⇄avatar toggle from
  // there round-trips cleanly (verified). The user toggles to the fly camera when
  // they want it. NOTE: the inspector's editorCamera state also defaults to
  // avatar to match this without a round-trip (see register.ts / EditorPage).
  // Deliberately NOT calling resetCamera() on boot: it forces free mode (which
  // re-triggers the input-disable regression). In avatar mode the native camera
  // follows the player, so no framing is needed; resetCamera is used by the F /
  // toolbar "reset view" action once the user is in the fly camera.
  // Editor default: the inspected scene is FROZEN (static — no SDK7 systems /
  // timers / onUpdate run), so it's a stable subject to edit. The engine's editor
  // auto-freeze (#1015) owns this now, so the agent stays out of its way and only
  // restates the scene UI state (setSceneFrozen's other half). It restates what
  // is WANTED rather than forcing hidden: a Play pressed while boot was still
  // logging in has already asked for the UI to show. See
  // ENGINE_AUTO_FREEZES_EDITOR_SCENE. The toolbar toggle still unfreezes to run
  // live; the agent itself keeps ticking (super scene, exempt); freeze does NOT
  // block avatar walking (bevy-editor walks while frozen).
  if (!ENGINE_AUTO_FREEZES_EDITOR_SCENE) await setSceneFrozen(true);
  else await sceneUi.reassert();
}

/**
 * Outline the selected entities in the engine viewport via the `/highlight`
 * console command — a render-only editor selection outline (never written to the
 * scene's components / snapshot / save). Called on every selection change; an
 * empty list clears the outline. The ROOT entity (0) isn't a real target, so
 * it's dropped (matching the gizmo's selection filter).
 */
function highlightEntities(entities: number[]): void {
  const api = getBevyApi();
  if (!api) return;
  const ids = entities.filter(e => e !== 0).map(String);
  // `/highlight` with no ids clears; otherwise replaces the previous set.
  void api.consoleCommand('highlight', ids).catch(e => {
    console.error('[bevy-agent] highlight failed:', e);
  });
}

/**
 * Freeze (static) or run the pinned inspection scene, and keep its UI in step.
 *
 * A scene's react-ecs UI is created by its first render pass, before the engine's
 * auto-freeze lands, and freezing stops the SDK7 tick, not entities that already
 * exist. So without the boot and Stop hide the authored UI would sit full-screen
 * over the editor viewport (above picking) while you edit. Play shows it; a Pause
 * keeps the scene as it was, UI included (see sceneUiVisibleAfter).
 */
async function setSceneFrozen(frozen: boolean, stopped = false): Promise<void> {
  const api = getBevyApi();
  if (!api) return;
  // First, in the order the messages came: a freeze can retry for seconds, and a stop that
  // hid the UI only then could hide it under a later Play.
  const uiSent = sceneUi.set(
    sceneUiVisibleAfter(sceneUi.isVisible(), freezeEvent({ frozen, stopped })),
  );
  await applyFreeze(frozen);
  await uiSent;
}

/**
 * The `/freeze_scene` / `/unfreeze_scene` half. Retries a few times when freezing
 * right after boot: the scene entity can take a moment to be resolvable even once
 * `/set_scene` has recorded it as the active inspection target.
 */
async function applyFreeze(frozen: boolean): Promise<void> {
  const api = getBevyApi();
  if (!api) return;
  const command = frozen ? 'freeze_scene' : 'unfreeze_scene';
  const attempts = frozen ? 6 : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const reply = await api.consoleCommand(command, []);
      // The engine replies "frozen at tick N" / "unfrozen …" on success, and
      // "scene is already frozen/not frozen" if it's a no-op — both are fine.
      if (!/could not find|player is not in any scene/i.test(reply)) return;
    } catch (e) {
      // The engine THROWS "scene is already frozen/not frozen" for a no-op — that's
      // the desired state already, so treat it as success (don't log/retry). Only a
      // real failure (scene not resolvable yet) should keep retrying.
      const msg = e instanceof Error ? e.message : String(e);
      if (/already (frozen|not frozen|running)/i.test(msg)) return;
      console.error(`[bevy-agent] ${command} attempt failed:`, e);
    }
    await new Promise<void>(resolve => setTimeout(() => resolve(), 500));
  }
}

/**
 * Pin the skybox to a fixed daytime and STOP the day/night clock. The engine's
 * TimeKeeper advances the time of day with the wall clock, so a scene left open
 * for a while drifts into dusk/night — distracting while editing. The `/time`
 * console command sets the running clock (`time` in hours) and its `speed`
 * (real-seconds → in-world advance); `speed 0` freezes it. Noon (12h) gives even,
 * neutral lighting. This targets the shared global TimeKeeper, so it affects the
 * whole editor view. `--force` makes this time beat a scene's SkyboxTime and
 * scene.json fixed time; the host's forward bridge runs the clock again on Play,
 * or when this boot finds the scene already running, and pins it on Stop/Pause
 * (applySceneLighting and syncSceneClock in forward-edits.ts). Best-effort:
 * a failure just leaves the clock running.
 */
async function pinSkyboxTime(): Promise<void> {
  const api = getBevyApi();
  if (!api) return;
  try {
    await api.consoleCommand('time', ['12', '0', '--force']);
  } catch (e) {
    console.error('[bevy-agent] pin skybox time failed:', e);
  }
}

/**
 * Stop/reset (#1376): restart the inspected scene to its authored initial state.
 * Uses the engine's `reload <hash>` console command scoped to the pinned scene —
 * fast (no engine/iframe reboot), leaves the editor-agent portable running, and
 * re-runs the scene's SDK7 code from scratch so anything that moved (a walking
 * NPC) returns to start.
 *
 * `reload` drops the scene by hash; the engine re-loads it as a NEW instance
 * (same content hash, new scene Entity). That INVALIDATES the ActiveInspectionScene
 * pin set by `/set_scene` — so we must re-pin the scene after it respawns, or
 * freeze/pause (which target the pinned scene) silently no-op afterwards (the bug:
 * "hit stop → play/pause dead"). And a freshly reloaded scene starts RUNNING, so
 * we must re-freeze to land paused (the editor default). Re-pin + re-freeze here,
 * with retries since the new scene entity takes a beat to resolve after reload.
 */
async function resetScene(
  kind: 'reset-scene' | 'reload-scene',
  id: number | undefined,
  paused: boolean,
): Promise<void> {
  const api = getBevyApi();
  if (!api || !pinnedSceneHash) {
    bus.postToPage({ kind: 'reset-complete', ok: false, id, reloaded: false });
    return;
  }
  const hash = pinnedSceneHash;
  pinRun++;
  // Stop lands stopped: hide the UI before the reload, so the fresh instance's UI
  // root is created hidden instead of showing until the re-pin below.
  await sceneUi.set(sceneUiVisibleAfter(sceneUi.isVisible(), paused ? 'pause' : 'stop'));
  // The reload drops the scene's log: read what it wrote since the last poll first.
  logsPaused = true;
  await logRead;
  await reportSceneLogs();
  try {
    await api.consoleCommand('reload', [hash]);
    startSceneInstanceLog();
  } catch (e) {
    console.error('[bevy-agent] reset (reload) failed:', e);
    bus.postToPage({ kind: 'reset-complete', ok: false, id, reloaded: false });
    return;
  } finally {
    logsPaused = false;
  }
  // Return the player to the scene's spawn point (#1423). On a reload the ground/
  // colliders briefly disappear, so the avatar can fall through the floor and end
  // up stuck inside terrain — from which "play as player" is unusable. Teleport it
  // back to the default spawn (world coords) so Stop always lands the player at a
  // valid start. Best-effort: no spawn known / command fails → just skip.
  if (kind === 'reset-scene') await teleportPlayerToSpawn();
  // Re-pin the reloaded scene (its ActiveInspectionScene Entity was invalidated by
  // the reload), retrying until the new instance resolves. With the engine's editor
  // auto-freeze (#1015) the reloaded instance freezes itself the same way the initial
  // load does, so the agent leaves it alone (force-freezing would win the race and
  // land Stop on frame 0 instead of the deterministic "main ran once"). Until #1015
  // ships the agent re-freezes here, else the reloaded scene runs free after Stop —
  // see ENGINE_AUTO_FREEZES_EDITOR_SCENE. Post `reset-complete` once re-pinned so the
  // host can re-enable Play (#1420) and replay the editor overrides + animation pause
  // (#1421) — not on a blind timeout.
  for (let attempt = 0; attempt < 10; attempt++) {
    await new Promise<void>(resolve => setTimeout(() => resolve(), 500));
    try {
      if (await pinScene((cmd, args) => api.consoleCommand(cmd, args), hash)) {
        // A reloaded scene is a fresh instance that ran main() again. Its UI root
        // is created hidden (sceneUi above); restate the wanted state anyway (the
        // `else` for the same reason as on boot — setSceneFrozen owns both halves,
        // auto-freeze owns only one).
        if (!ENGINE_AUTO_FREEZES_EDITOR_SCENE) {
          await setSceneFrozen(true);
        } else {
          // `reset-complete` promises a re-FROZEN scene, and the host acts on it at
          // once — a hot-reload of a running scene re-requests Play right here. The
          // engine's auto-freeze only lands once the reloaded main() has run, which
          // on a large bundle is well after the re-pin; an unfreeze sent before it
          // gets overridden and the scene comes back paused. So wait for it.
          await waitForEngineAutoFreeze();
          await sceneUi.reassert();
        }
        bus.postToPage({ kind: 'reset-complete', ok: true, id, reloaded: true });
        // The teleport above lands before the new instance's models, so the player may
        // have fallen through the ground meanwhile; put them back once it is there.
        const spawn = getDefaultSpawnWorld();
        if (spawn) {
          void landAfterReload((cmd, args) => api.consoleCommand(cmd, args), spawn).catch(e =>
            console.error('[bevy-agent] landing after reload failed:', e),
          );
        }
        return;
      }
    } catch (e) {
      console.error('[bevy-agent] reset re-pin attempt failed:', e);
    }
  }
  // Gave up re-pinning — still signal completion (ok:false) so the host doesn't
  // block Play forever. Play may not work until the next reset, but a stuck
  // disabled button is worse.
  bus.postToPage({ kind: 'reset-complete', ok: false, id, reloaded: true });
}

/** A fresh instance has a fresh log, and an error it throws again surfaces again (#1448). */
function startSceneInstanceLog(): void {
  reportedLogs.clear();
  stopReported = false;
  failedInLastRead = false;
  sceneInstance += 1;
  bus.postToPage({ kind: 'scene-logs', instance: sceneInstance, entries: [] });
}

/** Raised by whatever pins the scene next, so an older re-pin still trying stops. */
let pinRun = 0;

/**
 * The engine replaced the pinned instance without a `resetScene`: pin the live one. The host
 * replays the edits, and Play when the scene was running, once this answers.
 */
async function repinLostScene(): Promise<void> {
  const api = getBevyApi();
  if (!api || !pinnedSceneHash) {
    bus.postToPage({ kind: 'scene-repinned', ok: false });
    return;
  }
  const run = ++pinRun;
  const result = await repinScene({
    command: (cmd, args) => api.consoleCommand(cmd, args),
    hash: pinnedSceneHash,
    isCurrent: () => run === pinRun,
    sleep: ms => new Promise<void>(resolve => setTimeout(() => resolve(), ms)),
  });
  if (result === 'superseded') return;
  if (result === 'pinned') {
    startSceneInstanceLog();
    // The new instance freezes itself after main(); a Play sent before that would be undone.
    await waitForEngineAutoFreeze();
    if (run !== pinRun) return;
    await sceneUi.reassert();
  }
  bus.postToPage({ kind: 'scene-repinned', ok: result === 'pinned' });
}

const AUTO_FREEZE_POLL_MS = 250;
const AUTO_FREEZE_POLL_ATTEMPTS = 20;

/**
 * Block until the engine's editor auto-freeze (#1015) has landed on the pinned
 * scene, bounded so a scene whose main() never finishes can't wedge Stop. An engine
 * without `/scene_stats` returns at once — the host then races as before, no worse.
 */
async function waitForEngineAutoFreeze(): Promise<void> {
  const api = getBevyApi();
  if (!api) return;
  for (let attempt = 0; attempt < AUTO_FREEZE_POLL_ATTEMPTS; attempt++) {
    try {
      const stats = await api.consoleCommand('scene_stats', []);
      if (/unknown command/i.test(stats)) return;
      if (isFrozenSceneStatus(stats)) return;
    } catch (e) {
      // The scene may still be resolving right after the re-pin — keep polling.
      console.log('[bevy-agent] scene_stats failed while waiting for auto-freeze:', e);
    }
    await new Promise<void>(resolve => setTimeout(() => resolve(), AUTO_FREEZE_POLL_MS));
  }
  console.log('[bevy-agent] reloaded scene did not report frozen in time; continuing');
}

/**
 * Teleport the player to the scene's default spawn point (#1423), so a Stop/reset
 * never leaves the avatar fallen through the floor / stuck in terrain. Uses the
 * engine's `/move_player_to <x> <y> <z>` (instant, DCL world-space) with the world
 * position the spawn-areas bridge cached (scene-local spawn center + scene offset
 * = DCL world — the same value the spawn marker is drawn at). No-op when no spawn
 * is known (a scene with no spawn points) or the command fails.
 */
async function teleportPlayerToSpawn(): Promise<void> {
  const api = getBevyApi();
  const spawn = getDefaultSpawnWorld();
  if (!api || !spawn) return;
  try {
    await placeOnSpawn((cmd, args) => api.consoleCommand(cmd, args), spawn);
  } catch (e) {
    console.error('[bevy-agent] teleport to spawn failed:', e);
  }
}

/** Resolve once the player entity has actually spawned, or false after `ms`. */
async function playerWithin(ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (getPlayer() !== null) return true;
    await new Promise<void>(resolve => setTimeout(() => resolve(), 200));
  }
  return getPlayer() !== null;
}

/**
 * Log in as a fresh GUEST and wait for the player to actually spawn.
 *
 * We deliberately do NOT reuse the previous login (the user's real wallet). The
 * Unity/Bevy PREVIEW logs in with that same stored wallet, so if the editor did
 * too, both clients would share one address — and comms treats same-address
 * clients as a single player, so neither renders the other's avatar (#1424:
 * "Bevy avatar not visible in preview"). A fresh guest gives the editor a
 * DISTINCT address, so editor + preview see each other as separate players. The
 * tradeoff is the editor avatar is a generic guest, not the user's real avatar —
 * acceptable, since the editor mostly uses the fly camera and the win is that
 * multiplayer testing across the two clients now works.
 *
 * The player-spawn wait is load-bearing, not just anti-hang: the engine only
 * takes the player OUT of its `OutOfWorld` state (which disables avatar WALKING
 * while leaving the camera working) once the player exists AND settles into the
 * loaded scene. If boot proceeds (pin scene, freeze) before the player spawns,
 * the player can stay OutOfWorld and WASD does nothing. So block here until the
 * player is present. Bounded — worst case we continue anyway (the fly camera
 * doesn't need the avatar).
 */
async function autoLogin(): Promise<void> {
  const api = getBevyApi();
  if (!api) {
    console.error('[bevy-agent] BevyExplorerApi not found — cannot log in');
    return;
  }
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        api.loginGuest();
      } catch (e) {
        console.error('[bevy-agent] loginGuest threw:', e);
      }
      if (await playerWithin(8000)) return;
      console.log(`[bevy-agent] guest login attempt ${attempt + 1}: no player yet, retrying…`);
    }
    console.error('[bevy-agent] autoLogin: player never appeared after retries — continuing');
  } catch (e) {
    console.error('[bevy-agent] login failed:', e);
  }
}

/**
 * Pin the inspected scene as the engine's active inspection target
 * (`set_scene`). A super-user scene's plain raycast is routed by the engine to
 * whatever scene is pinned — WITHOUT this the ray hits nothing. Picks the
 * non-portable, non-super scene (the project scene; the agent itself is the
 * super/portable one). Retries: liveSceneInfo can be empty right after boot.
 */
async function pinInspectedScene(): Promise<void> {
  const api = getBevyApi();
  if (!api) return;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const scenes = (await api.liveSceneInfo()) ?? [];
      const target = scenes.find(s => !s.isPortable && !s.isSuper);
      if (target) {
        pinnedSceneHash = target.hash;
        await api.consoleCommand('set_scene', [target.hash]);
        // The parcels drive the scene-local → engine-world offset that the gizmo,
        // the focus camera and the markers need to place things where the scene
        // actually is (until the inspector's `set-scene-base` names the base).
        const ps = target.parcels ?? [];
        if (ps.length > 0) {
          inspectedParcels = ps.map(p => ({ x: p.x, y: p.y }));
          applySceneOrigin();
        }
        return;
      }
    } catch (e) {
      console.error('[bevy-agent] pin attempt failed:', e);
    }
    await new Promise<void>(resolve => setTimeout(() => resolve(), 500));
  }
  console.error('[bevy-agent] no inspectable scene found to pin — picking will not work');
}
