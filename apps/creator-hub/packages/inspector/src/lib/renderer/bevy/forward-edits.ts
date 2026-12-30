import { isPinnedSceneGone } from '@dcl/inspector-bevy-protocol';
import type { ComponentDefinition, Entity } from '@dcl/ecs';
import { CrdtMessageType } from '@dcl/ecs';
import { ReadWriteByteBuffer } from '@dcl/ecs/dist/serialization/ByteBuffer';

import type { EngineWindow } from './console';
import { consoleCommand } from './console';
import type { BevySceneContext } from './BevySceneContext';
import { isStaged, PARKED } from '../../sdk/stage';
import { createBatch } from '../../utils/batch';
import { createLimit } from '../../utils/limit';
import type { EngineSceneState } from './engine-scene-state';
import type { SceneFiles } from './scene-files';
import { createSceneFiles } from './scene-files';
import {
  SCENE_LIGHTING_COMPONENTS,
  emptyEngineSceneState,
  findPlayerAttachments,
  isSceneSettled,
  parseEngineSceneState,
} from './engine-scene-state';

/**
 * Forward edit bridge: inspector ECS changes → engine console commands.
 *
 * The bevy engine renders a scene it loaded from the realm; that scene is static
 * once loaded, with **no live CRDT channel back in**. The only way to mutate the
 * running scene is the engine's console (`set_component` / `delete_component` /
 * `delete_entity`) — exactly how bevy-editor edits (see its `writeComponent`).
 *
 * So we translate the inspector's authoritative ECS changes into those commands:
 * subscribe to the context's change stream and, for each supported component,
 * push a `set_component`. This is the forward half of editing; the reverse
 * channel (viewport pick / gizmo → inspector) is a separate slice.
 *
 * Scope (first slice): **engine-managed components addressed by short name**,
 * starting with Transform — the one moving/rotating/scaling produces, enough to
 * prove edits show live in Bevy. Custom/schema components (`core-schema::Name`,
 * `asset-packs::…`) need `set_component_raw` by numeric id and are deferred; we
 * skip anything not in the engine-name map rather than mis-send it as
 * `set_component` (which the engine would reject).
 */

/**
 * Map from an `@dcl/ecs` `componentName` to the engine's console component name.
 * `@dcl/ecs` reports engine-managed components as `core::Transform`; the engine's
 * `set_component` addresses them by the bare `Transform` (its ComponentNameRegistry
 * registers each proto component by that PascalCase name). Only components listed
 * here are forwarded; anything else (asset-packs::, core-schema:: like Name, and
 * other custom/schema components) is skipped rather than mis-sent as `set_component`
 * (the engine would reject an unknown name).
 *
 * These are the CORE VISUAL components — enough for a dropped/added model to appear
 * live in the engine (writing GltfContainer to a fresh entity id creates the entity
 * in the CRDT store and the engine's gltf loader renders it) without a full reload.
 * `Name` is intentionally omitted: it's `core-schema::Name` (a schema component the
 * registry doesn't expose by name), and it's only the tree label — the model renders
 * without it.
 */
const ENGINE_COMPONENT_NAMES: Record<string, string> = {
  'core::Transform': 'Transform',
  'core::GltfContainer': 'GltfContainer',
  'core::MeshRenderer': 'MeshRenderer',
  'core::MeshCollider': 'MeshCollider',
  'core::Material': 'Material',
  'core::VisibilityComponent': 'VisibilityComponent',
  'core::Billboard': 'Billboard',
  'core::TextShape': 'TextShape',
  'core::Animator': 'Animator',
  'core::VideoPlayer': 'VideoPlayer',
  'core::ParticleSystem': 'ParticleSystem',
  'core::LightSource': 'LightSource',
  'core::NftShape': 'NftShape',
  'core::GltfNodeModifiers': 'GltfNodeModifiers',
  'core::AvatarAttach': 'AvatarAttach',
  'core::AvatarShape': 'AvatarShape',
  'core::AvatarLocomotionSettings': 'AvatarLocomotionSettings',
  'core::InputModifier': 'InputModifier',
  'core::AvatarModifierArea': 'AvatarModifierArea',
  'core::CameraModeArea': 'CameraModeArea',
  'core::VirtualCamera': 'VirtualCamera',
  'core::AudioSource': 'AudioSource',
  'core::AudioStream': 'AudioStream',
};

/** Whether the loaded scene gets each edit of this component at once. */
export const isForwarded = (componentName: string): boolean =>
  componentName in ENGINE_COMPONENT_NAMES;

// PBParticleSystem.PlaybackState: PS_PLAYING=0, PS_PAUSED=1 ("simulation frozen; no
// new particles emitted"), PS_STOPPED=2. Used to freeze emission on scene pause.
const PARTICLE_PLAYBACK_PAUSED = 1;

// Pointer-collision layer bit (ColliderLayer.CL_POINTER). The editor forces it on so
// every visible mesh is clickable in the viewport (matching Babylon).
const CL_POINTER = 1;

/**
 * Convert an `@dcl/ecs` component value to the JSON shape the engine's
 * `set_component` accepts (#1466). The engine parses the value as serde-proto,
 * where a protobuf `oneof` is an externally-tagged enum — the variant name is the
 * single key, e.g. `{ mesh: { box: {...} } }`. `@dcl/ecs` (ts-proto) instead
 * tags oneofs with a `$case` discriminator: `{ mesh: { $case: 'box', box: {...} } }`.
 * serde rejects that extra key, so a MeshRenderer/Material/MeshCollider edit never
 * applied live (only after a reload, which loads from the composite, not
 * set_component). Recursively collapse each `{$case, [case]}` to `{ [case]: ... }`;
 * a value with no oneof passes through unchanged.
 */
function toEngineJson(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (value && typeof value === 'object') {
    // Cycle guard: schema-decoded component values are trees today, but a back-
    // reference would otherwise recurse forever. Track the current path (add on
    // descent, remove on unwind) so a repeated sibling in a DAG isn't mistaken for a
    // cycle; drop a true back-reference rather than loop.
    if (seen.has(value)) return undefined;
    seen.add(value);
    let result: unknown;
    if (Array.isArray(value)) {
      result = value.map(v => toEngineJson(v, seen));
    } else {
      const obj = value as Record<string, unknown>;
      if (typeof obj.$case === 'string') {
        result = { [obj.$case]: toEngineJson(obj[obj.$case], seen) };
      } else {
        const out: Record<string, unknown> = {};
        for (const [key, v] of Object.entries(obj)) out[key] = toEngineJson(v, seen);
        result = out;
      }
    }
    seen.delete(value);
    return result;
  }
  return value;
}

export interface ForwardEditBridgeOptions {
  /**
   * The renderer's scene context — the source of ECS changes to forward, plus the
   * `Name` component (to instantiate a new entity via `/new_entity`; see below).
   */
  context: Pick<
    BevySceneContext,
    'onChange' | 'Name' | 'Transform' | 'getForwardableComponent' | 'editorComponents' | 'engine'
  >;
  /** The live engine window to send console commands to. */
  engineWindow: EngineWindow;
  /**
   * Test seam: send a console command. Defaults to the real `consoleCommand`
   * against `engineWindow`. Tests inject a recorder.
   */
  send?: (cmd: string, args: string[]) => Promise<string>;
  /** Test seam: how a failed forward command is reported. */
  onError?: (context: string, error: unknown) => void;
  /**
   * Gate: forward a change only when this returns true. Defaults to a delay from
   * bridge start (see {@link ARM_DELAY_MS}). Tests pass `() => true` to skip it.
   */
  shouldForward?: () => boolean;
  /**
   * Test seam: every command is held, in order, until this resolves. Asked once, at
   * the first command. Defaults to polling the engine until its scene has settled
   * (see {@link SCENE_SETTLED_POLL_MS}).
   */
  waitForScene?: (isReleased: () => boolean) => Promise<void>;
  /**
   * Whether the scene is currently frozen (paused). Read when forwarding arms so
   * animations that loaded playing are paused to match the editor's default-frozen
   * state (#1382). Defaults to frozen (the editor boots static).
   */
  isFrozen?: () => boolean;
  /**
   * Whether the scene is frozen at its initial state: since it loaded or was
   * stopped, before any Play. While stopped the viewport keeps the editor's
   * lighting (see applySceneLighting) and shows editor Placeholders; a Pause is
   * frozen but not stopped, so it keeps what Play showed. Defaults to `isFrozen`.
   */
  isStopped?: () => boolean;
  /**
   * Whether entities attached to the local player or its camera should be hidden
   * (see `findPlayerAttachments`: a Transform parent chain reaching
   * `engine.CameraEntity` or `engine.PlayerEntity`, or an AvatarAttach on the
   * local player, and their descendants). While you edit with the free camera,
   * the engine's camera entity IS the editor's fly-camera, so anything the scene
   * parents to it would hang in front of the editor's view, and the player's
   * avatar is hidden, so what rides on it would float at the spawn point. Hiding
   * also switches off a LightSource on them: the engine lights only entities that
   * are visible. Defaults to never.
   */
  hideCameraAttachments?: () => boolean;
  /** Reload the scene from its bundle, keeping the run state. Called when an entity
   * this bridge deleted in the engine is restored at the same id. */
  requestReload?: (reason: string) => void;
  /** A command was refused because the engine replaced the pinned scene instance. It and
   * every later command are held until a settled scene is pinned again, then sent. */
  onSceneLost?: (command: string) => void;
}

/**
 * The engine loads the whole scene from the realm on boot, so the inspector's
 * initial CRDT sync is a large burst of PUT_COMPONENTs the engine ALREADY has —
 * replaying them as `set_component` is redundant, floods the console, and (with
 * no scene pinned yet) every one is rejected "player is not in any scene",
 * wedging boot. bevy-editor avoids this by only forwarding explicit *user* edits,
 * never the initial snapshot. We have no per-change "user vs load" signal, so we
 * arm forwarding only after this delay from bridge start — the initial load
 * arrives immediately on connect; genuine user edits come much later.
 */
const ARM_DELAY_MS = 3000;

/**
 * How often to ask whether the engine's scene has settled. Arming says nothing about
 * the engine: login and the realm load often outlast {@link ARM_DELAY_MS}, and until
 * the scene exists every command is rejected "player is not in any scene". The
 * overrides replayed on arm go out only once, so a model shown only by one (authored
 * invisible, or drawn by its Placeholder) would stay missing until a scene reload.
 * Commands are therefore held, in order, until the scene has settled.
 */
const SCENE_SETTLED_POLL_MS = 250;

/**
 * How long a scene may take to load, and then to start, before it is reported. A
 * scene that is still starting by then gets the held commands anyway, since the
 * engine accepts them; this is a backstop, as the engine marks a scene whose main()
 * blocks as broken well before. With no scene they stay held: the engine would
 * reject every one, and a realm that loads late still needs them.
 */
const SCENE_SETTLED_LIMIT_MS = 60_000;

/** How often one command is sent again after losing its scene, before it is reported. */
const LOST_SCENE_RETRIES = 3;

/** How long a level may take to be drawn whole before it is on screen without the rest. */
const STAGE_LIMIT_MS = 5000;
/** How long the engine may take to answer. It says itself when the models took too long. */
const STAGE_ANSWER_LIMIT_MS = STAGE_LIMIT_MS + 2000;
/**
 * New entities the engine is told about at once. Its scene has room for 1000 answers of any kind
 * and drops the others, and what waits for one that was dropped would never go on.
 */
const NEW_ENTITIES_AT_ONCE = 250;

/** What the editor puts on an entity that has none of its own: see where each is forwarded. */
const EDITOR_ADDED_COMPONENTS = ['MeshCollider', 'VisibilityComponent'];

/** How `ensureInstantiated` found or made an entity in the engine. */
type Instantiation = 'known' | 'created' | 'collided' | 'failed';

/**
 * Wire the inspector's ECS changes to engine console writes. Returns a
 * disconnect fn.
 *
 * Engine writes are fire-and-forget async; a failed command is logged (via
 * `onError`) but never throws into the ECS change loop — a dropped edit must not
 * wedge the inspector.
 */
export interface ForwardEditBridge {
  /** Tear down the change subscription + arm timer. */
  disconnect(): void;
  /** Apply the scene run/freeze toggle to what the engine renders: pause
   * (frozen=true) or resume (false) time-based playback by forwarding each
   * Animator/video/audio/particle component with its paused override or the
   * authored value (#1382). Play also swaps editor Placeholders for what the scene
   * has, so it shows the scene as players will see it, and a Pause keeps that. */
  setSceneFrozen(frozen: boolean): void;
  /** Run the day clock again when the scene is running. Call once the editor agent
   * is ready: its boot pins the clock at noon, also under a scene that is playing
   * (an engine reboot while playing, or a Play pressed while the agent logged in). */
  syncSceneClock(): void;
  /** Re-evaluate which camera-attached entities are hidden (see
   * `hideCameraAttachments`). Call when its inputs change: the camera mode or the
   * run state. */
  refreshCameraAttachments(): void;
  /**
   * Shows what is under this entity of the stage and nothing else, or the scene for null. Rejects
   * when the engine refuses or does not answer.
   */
  showStage(root: Entity | null): Promise<void>;
  /**
   * True when the engine's scene can have parts of levels, none of them on screen, and is to be
   * loaded again before it runs. No more of them are sent until a level is shown again.
   */
  takeStage(): boolean;
  /** Re-read the engine's copy of the scene (entities its code created, its root
   * lighting) while it is stopped. Call when the engine's entity set changes, e.g.
   * once the scene's `main()` has run after load. */
  refreshEngineScene(): void;
  /** A scene reload (Stop, or a reload before Play) was just requested. Edits made
   * from here until `reconcileAfterReload` are not in the bundle it reloads. `id`
   * identifies the reload in `reconcileAfterReload` and `noteReloadAborted`. */
  noteReloadStarted(id: number): void;
  /** The reload `id` ended without reloading the scene. */
  noteReloadAborted(id?: number): void;
  /** Re-establish editor overrides after a scene reload (Stop/#1376), which
   * re-creates the engine entities: marks existing entities instantiated (no
   * re-`new_entity` → no id collision) and replays placeholder/visibility/pickable/
   * animation overrides so they survive the reload. `id`: the reload that landed;
   * without one, the oldest reload still running. */
  reconcileAfterReload(id?: number): void;
  /** The same replay after the engine replaced the scene on its own (`onSceneLost`). No
   * reload was asked for, so nothing tells which edits the new instance started from: a
   * deleted entity still needs a reload to come back, and an edited root lighting
   * component still shows the editor's value on Play. */
  reconcileAfterReplacement(): void;
  /** Send the edits held since the scene was lost: a live one is pinned and has started.
   * One that was playing resumes at once, so waiting to see it frozen could miss that. */
  releaseHeldEdits(): void;
  /** Draw an entity with another model file, or with null its own again, without
   * touching the scene: an editor tool's live preview. */
  setGltfOverride(entity: Entity, src: string | null): void;
  /** Hide entities for an editor tool, on top of the editor's own visibility rules. */
  setToolHidden(entities: Entity[], hidden: boolean): void;
  /** Load an entity's model `src` again from its file: takes it off and sets it again. Nothing
   * when the entity has another model by then. */
  reloadModel(entity: Entity, src: string): void;
}

export function createForwardEditBridge(options: ForwardEditBridgeOptions): ForwardEditBridge {
  const { context, engineWindow } = options;
  // Default frozen — the editor boots static (see setSceneFrozen / #1382).
  const isFrozen = options.isFrozen ?? (() => true);
  const isStopped = options.isStopped ?? isFrozen;
  const hideCameraAttachments = options.hideCameraAttachments ?? (() => false);
  // Guard every send behind a disposed flag: once the bridge is disconnected (a
  // Bevy iframe reboot swaps `engineWindow`, or the renderer unmounts), queued
  // tasks that are still draining must NOT keep posting to the now-stale window.
  let disposed = false;
  const baseSend =
    options.send ?? ((cmd: string, args: string[]) => consoleCommand(engineWindow, cmd, args));
  const waitForSettledScene = async (isReleased: () => boolean): Promise<void> => {
    const askedAt = Date.now();
    let startingSince: number | null = null;
    let failed = false;
    let reported = false;
    while (!disposed && !isReleased()) {
      let problem: unknown;
      try {
        const stats = await baseSend('scene_stats', []);
        if (isSceneSettled(stats)) return;
        startingSince ??= Date.now();
        problem = new Error(`the scene has not finished starting (${stats})`);
      } catch (error) {
        startingSince = null;
        problem = error;
        if (!failed) console.debug('[bevy] holding edits until the scene loads:', error);
        failed = true;
      }
      if (disposed || isReleased()) return;
      if (Date.now() - (startingSince ?? askedAt) >= SCENE_SETTLED_LIMIT_MS) {
        if (!reported) onError('scene_stats', problem);
        reported = true;
        if (startingSince !== null) return;
      }
      await new Promise(resolve => setTimeout(resolve, SCENE_SETTLED_POLL_MS));
    }
  };
  const waitForScene = options.waitForScene ?? waitForSettledScene;
  let sceneSettled: Promise<void> | null = null;
  let releaseHeld = () => {};
  const holdUntilSettled = (): Promise<void> => {
    let released = false;
    const release = new Promise<void>(resolve => {
      releaseHeld = () => {
        released = true;
        resolve();
      };
    });
    return Promise.race([waitForScene(() => released), release]);
  };
  const sendUnlessDisposed = (cmd: string, args: string[]): Promise<string> =>
    disposed ? Promise.resolve('') : baseSend(cmd, args);
  const send = async (
    cmd: string,
    args: string[],
    retries = LOST_SCENE_RETRIES,
  ): Promise<string> => {
    const settled = (sceneSettled ??= holdUntilSettled());
    await settled;
    try {
      return await sendUnlessDisposed(cmd, args);
    } catch (error) {
      if (disposed || retries === 0 || !isPinnedSceneGone(error)) throw error;
      // The first command refused starts a new hold; the others join it.
      if (sceneSettled === settled) sceneSettled = null;
      options.onSceneLost?.(cmd);
      return send(cmd, args, retries - 1);
    }
  };
  const onError =
    options.onError ??
    ((ctx: string, error: unknown) => {
      console.warn(`[bevy] forward edit failed (${ctx}):`, error);
    });

  /** The value that the scene has for a component of the entity, or null. */
  const read = (entity: Entity, ecsName: string): unknown => {
    const component = context.getForwardableComponent(ecsName) as {
      getOrNull?: (e: Entity) => unknown;
    } | null;
    return component?.getOrNull?.(entity) ?? null;
  };

  // The load burst is suppressed (shouldForward === false), so the editor's
  // component-derived overrides never reach the engine on load. Once forwarding
  // arms, replay them for every entity whose engine render must differ from what
  // it loaded:
  //  - editor `Hide` set  → force invisible (else it'd load visible)
  //  - authored VisibilityComponent{visible:false} → force VISIBLE in the editor
  //    (#1377; else it'd load invisible and be unselectable)
  //  - editor `Placeholder` → render its GLTF (#1372; a model-less item like a
  //    Trigger Area is otherwise invisible in the editor)
  // The forward* helpers compute the right value for each; we just touch every
  // candidate entity once.
  const reconcileEditorOverridesOnArm = () => {
    const Hide = context.editorComponents.Hide;
    const seen = new Set<Entity>();
    for (const [entity, hide] of context.engine.getEntitiesWith(Hide)) {
      if ((hide as { value?: boolean } | undefined)?.value && !seen.has(entity)) {
        seen.add(entity);
        forwardEditorVisibility(entity);
      }
    }
    const visComp = context.getForwardableComponent('core::VisibilityComponent');
    if (visComp) {
      for (const [entity, v] of context.engine.getEntitiesWith(visComp)) {
        if ((v as { visible?: boolean } | undefined)?.visible === false && !seen.has(entity)) {
          seen.add(entity);
          forwardEditorVisibility(entity);
        }
      }
    }
    // A reloaded or rebooted engine has no placeholder GLTFs, so a scene that is
    // running or paused needs nothing removed.
    placeholdersShown = false;
    if (isStopped()) {
      for (const [entity] of context.engine.getEntitiesWith(context.editorComponents.Placeholder)) {
        forwardPlaceholder(entity, false);
      }
    }
    // The reload also dropped the forwarded visibility of camera attachments.
    refreshCameraAttachments(true);
    // #1373: re-forward each loaded GltfContainer so forwardSet re-applies the
    // editor's pointer-pickable mask — a model saved without a pointer collider is
    // otherwise unclickable after a reload (the load burst that carried its
    // authored mask was suppressed).
    const gltf = context.getForwardableComponent(GLTF_CONTAINER);
    if (gltf) {
      for (const [entity, current] of context.engine.getEntitiesWith(gltf)) {
        // The placeholder forwarded above stands in for this model while frozen.
        if (shownPlaceholderSrc(entity) != null) continue;
        forwardComponent(entity, 'GltfContainer', current);
      }
    }
    // Re-forward each MeshRenderer primitive + its editor pointer collider so it
    // stays clickable after a reload (the load burst that would carry it was
    // suppressed) — the MeshRenderer counterpart of the GltfContainer replay above.
    const meshRenderer = context.getForwardableComponent('core::MeshRenderer');
    if (meshRenderer) {
      for (const [entity, current] of context.engine.getEntitiesWith(meshRenderer)) {
        forwardComponent(entity, 'MeshRenderer', current);
        forwardMeshPickCollider(entity);
      }
    }
    // #1382: the editor boots frozen, but a scene loads with its Animator clips
    // playing — pause them to match the frozen state (setPlaybackFrozen forwards
    // playing:false; the toolbar toggle later resumes/re-pauses).
    if (isFrozen()) setPlaybackFrozen(true);
    // The scene's code ran again from the saved composite: from here on, a parent
    // or AvatarAttach that differs from these is an edit made in the inspector.
    captureLoadedAttachments();
    // What the scene's code made in main() (camera attachments, root lighting) is
    // only in the engine. The first load and a Stop both land here, so both keep
    // the editor's lighting and hide the attachments the same way.
    void scanEngineScene();
    // A Play pressed before forwarding armed never reached the clock.
    syncSceneClock();
  };

  // Arm after a delay so the initial CRDT load burst is not forwarded (see
  // ARM_DELAY_MS). Overridable for tests.
  let armed = false;
  const armTimer = options.shouldForward
    ? null
    : setTimeout(() => {
        armed = true;
        // Everything the load burst brought in exists in the engine already (it
        // loaded the same composite), so the arm replays must not `/new_entity` it —
        // that collides ("id N already live"), same as after a reload. A level that is
        // open by then is in no composite, so the engine still has to get it.
        for (const [entity] of context.engine.getEntitiesWith(context.Name)) {
          if (isStaged(entity)) forwardNewEntity(entity);
          else instantiated.add(entity);
        }
        redrawStage();
        reconcileEditorOverridesOnArm();
      }, ARM_DELAY_MS);
  const shouldForward = options.shouldForward ?? (() => armed);

  const fire = (label: string, cmd: string, args: string[]) => {
    void send(cmd, args).catch(error => onError(label, error));
  };

  // Entities we've instantiated in the engine scene (via `/new_entity`). A NEW
  // entity (e.g. a dropped asset) doesn't exist in the engine's scene, so writing
  // its engine components (Transform/GltfContainer) is rejected as "missing
  // entity" — the model never appears. So whatever is first sent about an entity
  // with a `Name` instantiates it and sends all it has (see bringIn). A per-entity
  // serial chain keeps operations ordered (instantiate → set_component → …).
  const instantiated = new Set<Entity>();
  const queues = new Map<Entity, Promise<unknown>>();
  const enqueue = (entity: Entity, task: () => Promise<void>) => {
    const prev = queues.get(entity) ?? Promise.resolve();
    const run = async () => {
      if (!isLeftOut(entity)) await task();
    };
    const next: Promise<unknown> = prev.then(run).catch(() => {});
    // Prune the entry once this chain settles IF it's still the tail — otherwise
    // `queues` grows one (resolved-Promise) entry per entity ever touched and is
    // never reclaimed over a long editing session.
    void next.then(() => {
      if (queues.get(entity) !== next) return;
      queues.delete(entity);
      removedAt.delete(entity);
    });
    queues.set(entity, next);
  };

  const NAME_COMPONENT = context.Name.componentName; // 'core-schema::Name'

  // What visibility the ENGINE should render for an entity in the editor, which
  // is NOT the entity's authored VisibilityComponent. Two editor rules override
  // the scene's runtime visibility, both mirroring the Babylon editor:
  //
  //  1. Editor `Hide` (the tree eye-icon) — an inspector-only component with no
  //     engine counterpart. When Hide is true the entity is invisible in the
  //     viewport (Babylon: setEnabled(false)).
  //  2. Authored `VisibilityComponent{visible:false}` (#1377) — a runtime concern
  //     the editor IGNORES so the entity stays visible/selectable while editing
  //     (Babylon has no VisibilityComponent handler at all, so it never hides).
  //     Preview/live still hide it: the CRDT keeps the authored value; we only
  //     override what the ENGINE renders.
  //
  // A third rule hides camera attachments while editing with the free camera (see
  // refreshCameraAttachments). So the effective editor visibility is: visible
  // unless Hide is set or it is a hidden camera attachment. Forward that as the
  // engine's VisibilityComponent. Existing scene entities
  // already live in the engine, so we never `/new_entity` here — ensureInstantiated
  // only matters for a NEW entity edited before its model instantiates (a no-op
  // for entities the engine already loaded).
  // Decided inside the queued task, after any runtime-visibility capture queued
  // ahead of it has landed (see captureRuntimeVisibility).
  const forwardEditorVisibility = (entity: Entity) =>
    forwardUnlessBroughtIn(entity, askedAt => sendEditorVisibility(entity, askedAt));
  const sendEditorVisibility = async (entity: Entity, askedAt: number) => {
    attachmentChanges.settle();
    const hideValue = context.editorComponents.Hide.getOrNull(entity) as
      | { value?: boolean }
      | null
      | undefined;
    const hidden =
      !!hideValue?.value || hiddenCameraAttachments.has(entity) || toolHidden.has(entity);
    const runtime = runtimeVisibility.get(entity);
    if (!hidden) runtimeVisibility.delete(entity);
    const value = { visible: !hidden && (runtime ?? true) };
    await forwardSet(entity, 'VisibilityComponent', value, askedAt);
  };

  // Editor `Placeholder` (#1372) — an inspector-only component `{ src }` holding a
  // GLTF that stands in for an otherwise-invisible item (e.g. a Trigger Area) so
  // it can be seen/selected in the editor but NOT in preview. The engine has no
  // Placeholder component, so translate it to a `GltfContainer` pointed at the
  // placeholder src. Editor-only: the CRDT keeps just the Placeholder component,
  // so preview (which ignores editor components) never shows it — and neither
  // does Play or a Pause, which keeps what Play showed: the placeholder shows only
  // while the scene is stopped.
  //
  // An entity can also carry an AUTHORED GltfContainer: the invisible smart items
  // pair a collider-only model (nothing to see, so nothing to click) with a
  // Placeholder. The engine holds one GltfContainer per entity, so while stopped
  // the placeholder replaces the authored model, and Play forwards the authored
  // model back, colliders included. A Pause changes nothing: the invisible wall
  // stays invisible and keeps blocking the player.
  const GLTF_CONTAINER = 'core::GltfContainer';
  // An editor tool's preview model per entity (setGltfOverride), and entities it hides.
  const gltfOverrides = new Map<Entity, string>();
  const toolHidden = new Set<Entity>();
  const forwardGltf = (entity: Entity) => {
    const current = read(entity, GLTF_CONTAINER);
    if (current == null && !gltfOverrides.has(entity)) return;
    forwardComponent(entity, 'GltfContainer', current ?? {});
  };
  // Whether the engine may hold placeholder GLTFs that the next Play must swap out.
  let placeholdersShown = false;
  const shownPlaceholderSrc = (entity: Entity, stopped = isStopped()): string | null => {
    if (!stopped) return null;
    const placeholder = context.editorComponents.Placeholder.getOrNull(entity) as {
      src?: string;
    } | null;
    return placeholder?.src || null;
  };
  const forwardPlaceholder = (entity: Entity, deleted: boolean, stopped = isStopped()) => {
    const src = deleted ? null : shownPlaceholderSrc(entity, stopped);
    if (src) placeholdersShown = true;
    forwardUnlessBroughtIn(entity, async askedAt => {
      const authored = read(entity, GLTF_CONTAINER);
      if (src) {
        await forwardSet(entity, 'GltfContainer', { src }, askedAt);
      } else if (authored != null) {
        await forwardSet(entity, 'GltfContainer', authored, askedAt);
      } else {
        fire(`delete_component ${entity} GltfContainer`, 'delete_component', [
          String(entity),
          'GltfContainer',
        ]);
      }
    });
  };

  // Camera attachments: entities that follow the local player or its camera (see
  // findPlayerAttachments). While hidden (hideCameraAttachments), each one is
  // forwarded invisible through forwardEditorVisibility, which also switches off
  // its LightSource. Hiding, rather than dropping the attachment, never leaves a
  // light or model behind at the entity's own Transform. Every entity in the chain
  // gets its own value because the engine only inherits a parent's visibility
  // when that parent opts in with propagate_to_children.
  //
  // The editor's ECS only holds the authored composite; entities the scene's code
  // creates (a flashlight parented to the camera in main()) exist only in the
  // engine, so their parents and attachments come from its snapshot
  // (engineScene, refreshed by scanEngineScene). The scene's code can also attach
  // an authored entity (main() parents a torch from the composite to the camera),
  // so where both know an entity the engine's data is used, unless the entity's
  // parent or AvatarAttach was edited in the inspector since the scene loaded:
  // the frozen snapshot does not show that edit yet (loadedAttachments).
  let hiddenCameraAttachments = new Set<Entity>();
  // Each entity's Transform parent as of the last scan, so a Transform write that
  // keeps its parent (a move) skips the rescan. Empty while not hiding.
  let knownParents = new Map<Entity, Entity | undefined>();
  let engineScene: EngineSceneState = emptyEngineSceneState();
  const AVATAR_ATTACH = 'core::AvatarAttach';
  const isEditorEntity = (entity: Entity) =>
    context.Name.getOrNull(entity) != null || context.Transform.getOrNull(entity) != null;
  const editorLocalAvatarAttached = (): Set<Entity> => {
    const attached = new Set<Entity>();
    const avatarAttach = context.getForwardableComponent(AVATAR_ATTACH);
    if (!avatarAttach) return attached;
    for (const [entity, value] of context.engine.getEntitiesWith(avatarAttach)) {
      if ((value as { avatarId?: string } | null)?.avatarId == null) attached.add(entity);
    }
    return attached;
  };
  // The editor's parents and local AvatarAttach entities as of the last scene load.
  let loadedAttachments = {
    parents: new Map<Entity, Entity | undefined>(),
    localAvatarAttached: new Set<Entity>(),
  };
  const captureLoadedAttachments = () => {
    const parents = new Map<Entity, Entity | undefined>();
    for (const [entity, transform] of context.engine.getEntitiesWith(context.Transform)) {
      parents.set(entity, transform.parent);
    }
    loadedAttachments = { parents, localAvatarAttached: editorLocalAvatarAttached() };
  };
  const findCameraAttachments = (): Set<Entity> => {
    const parents = new Map<Entity, Entity | undefined>();
    knownParents = parents;
    if (!hideCameraAttachments()) return new Set();
    for (const [entity, parent] of engineScene.parents) parents.set(entity, parent);
    for (const [entity, transform] of context.engine.getEntitiesWith(context.Transform)) {
      const edited =
        !loadedAttachments.parents.has(entity) ||
        loadedAttachments.parents.get(entity) !== transform.parent;
      if (edited || !engineScene.parents.has(entity)) parents.set(entity, transform.parent);
    }
    const editorAttached = editorLocalAvatarAttached();
    const localAvatarAttached = new Set<Entity>(editorAttached);
    for (const entity of engineScene.localAvatarAttached) {
      const edited =
        loadedAttachments.localAvatarAttached.has(entity) !== editorAttached.has(entity);
      if (!isEditorEntity(entity) || !edited) localAvatarAttached.add(entity);
    }
    return findPlayerAttachments(
      parents,
      localAvatarAttached,
      new Set([context.engine.CameraEntity, context.engine.PlayerEntity]),
    );
  };
  // Forward visibility for every entity whose camera-attachment state changed, or
  // for every current attachment when `all` is set (after a reload).
  function refreshCameraAttachments(all = false): void {
    if (disposed) return;
    const previous = hiddenCameraAttachments;
    hiddenCameraAttachments = findCameraAttachments();
    for (const entity of hiddenCameraAttachments) {
      if (all || !previous.has(entity)) {
        if (!previous.has(entity)) captureRuntimeVisibility(entity);
        forwardEditorVisibility(entity);
      }
    }
    for (const entity of previous) {
      if (!hiddenCameraAttachments.has(entity)) forwardEditorVisibility(entity);
    }
  }
  // Looking for them takes a walk over the whole scene, so changes that come together are looked
  // at once. What decides whether an entity is visible settles it first, so none is shown
  // that should be hidden by then.
  const attachmentChanges = createBatch(() => refreshCameraAttachments());
  const parentChanged = (entity: Entity, op: CrdtMessageType, value: unknown): boolean => {
    if (op === CrdtMessageType.DELETE_COMPONENT || !knownParents.has(entity)) return true;
    const transform = (value ?? context.Transform.getOrNull(entity)) as {
      parent?: Entity;
    } | null;
    return knownParents.get(entity) !== transform?.parent;
  };

  // Attachments are hidden only while the scene is stopped, and its main() may have
  // given them a visibility: the snapshot that found them holds that value, so Play
  // restores it instead of forcing the entity visible. An entity only the engine
  // knows was made by the scene's code, so its snapshot value is the scene's. For
  // an authored entity the snapshot value counts only when it differs from the
  // composite's: main() changed it (a flashlight that starts off). When they match,
  // the editor's rule stands (#1377: visible while editing).
  const runtimeVisibility = new Map<Entity, boolean>();
  const authoredVisibility = (entity: Entity): boolean => {
    const component = context.getForwardableComponent('core::VisibilityComponent') as {
      getOrNull?: (e: Entity) => unknown;
    } | null;
    const value = component?.getOrNull?.(entity) as { visible?: boolean } | null | undefined;
    return value?.visible !== false;
  };
  const captureRuntimeVisibility = (entity: Entity) => {
    const visible = engineScene.visibility.get(entity) ?? true;
    if (isEditorEntity(entity)) {
      if (visible !== authoredVisibility(entity)) runtimeVisibility.set(entity, visible);
      return;
    }
    if (engineScene.visibility.has(entity)) runtimeVisibility.set(entity, visible);
  };

  // The stage (see lib/sdk/stage.ts): an open level is drawn by the engine that runs the
  // scene, where its copy is, and `/editor_isolate` shows it alone. The other open levels go
  // under one entity that is far below and has no size, which also takes their lights and
  // colliders along, and come back without loading anything.
  type Placed = { parent?: unknown };
  let stageRoot: Entity | null = null;
  // The scene's code sees whatever is in the engine, and what was once there leaves it only when the
  // scene is loaded again. So nothing of the stage goes there until a level is shown, nor
  // after the scene was loaded to run.
  let hasStage = false;
  const isLeftOut = (entity: Entity) => isStaged(entity) && !hasStage;
  const fillStage = () => {
    if (hasStage) return;
    hasStage = true;
    for (const [entity] of context.engine.getEntitiesWith(context.Name)) {
      if (isStaged(entity)) forwardNewEntity(entity);
    }
  };
  let isSentDuringReload = false;
  /** None of the stage is in a scene that was loaded, save what was sent while it loaded. */
  const refillStage = () => {
    for (const entity of instantiated) if (isStaged(entity)) instantiated.delete(entity);
    parkingSpot = null;
    hasStage = false;
    if (stageRoot !== null || isSentDuringReload) fillStage();
    isSentDuringReload = false;
  };
  const takeStage = (): boolean => {
    // Loading the scene again would bring in what is on screen again.
    if (!hasStage || stageRoot !== null) return false;
    hasStage = false;
    return true;
  };
  let parkingSpot: Promise<void> | null = null;
  const isOutOfView = (entity: Entity, transform: Placed): boolean =>
    !transform.parent && isStaged(entity) && entity !== stageRoot;
  const placeInView = (entity: Entity, transform: Placed): Placed =>
    isOutOfView(entity, transform) ? { ...transform, parent: PARKED } : transform;
  const makeParkingSpot = async () => {
    const transform = {
      position: { x: 0, y: -500, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 },
      scale: { x: 0, y: 0, z: 0 },
      parent: 0,
    };
    try {
      // Not in turn with the others, which wait for it.
      // untranslated: an entity name the engine keeps
      await send('new_entity', newEntityArgs(PARKED, { value: 'Out of view' }));
    } catch (error) {
      if (!isIdCollision(error)) onError(`new_entity ${PARKED}`, error);
    }
    try {
      await send('set_component', [String(PARKED), 'Transform', JSON.stringify(transform)]);
    } catch (error) {
      onError(`set_component ${PARKED} Transform`, error);
    }
  };
  const ensureParkingSpot = () => (parkingSpot ??= makeParkingSpot());
  const forwardTop = async (entity: Entity) => {
    const transform = context.Transform.getOrNull(entity);
    if (!transform) return;
    forwardComponent(entity, 'Transform', transform);
    await queues.get(entity);
  };
  const getRoot = (entity: Entity): Entity => {
    const parent = context.Transform.getOrNull(entity)?.parent;
    return parent ? getRoot(parent) : entity;
  };

  /** How often the scene was loaded again, each of which empties the stage and fills it anew. */
  let reloads = 0;

  /** Shows a level alone. Resolves once the engine shows its models, or takes too long. */
  const drawStage = async (root: Entity) => {
    const deadline = Date.now() + STAGE_LIMIT_MS;
    const reloadsBefore = reloads;
    await forwardTop(root);
    // The engine waits for the models it knows of.
    const parts = [...queues].filter(([entity]) => isStaged(entity) && getRoot(entity) === root);
    await Promise.all(parts.map(([, done]) => done));
    if (disposed || stageRoot !== root) return;
    try {
      const left = Math.max(deadline - Date.now(), 0);
      await send('editor_isolate', [String(root), String(left)]);
    } catch (error) {
      // The scene went away under it, and it is shown again once that is back.
      const isReloaded = reloadDeleteSerials.size > 0 || reloads !== reloadsBefore;
      if (stageRoot === root && !isReloaded) throw error;
    }
  };
  const redrawStage = () => {
    const root = stageRoot;
    if (root === null) return;
    drawStage(root).catch(error => onError(`editor_isolate ${root}`, error));
  };

  const swapStage = async (before: Entity | null, root: Entity | null) => {
    try {
      if (root !== null) await drawStage(root);
    } finally {
      // Out of the scene's way before the scene is in view, and after another one is.
      if (before !== null) await forwardTop(before);
    }
    if (root !== null || stageRoot !== null) return;
    // Answered once the scene is on screen again.
    await send('editor_isolate', ['off']);
  };
  const showStage = async (root: Entity | null) => {
    if (root === stageRoot) return;
    const before = stageRoot;
    stageRoot = root;
    if (root !== null) fillStage();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<never>((_, reject) => {
      const error = new Error(
        'The 3D engine did not answer. Try again once the scene is on screen',
      );
      timer = setTimeout(reject, STAGE_ANSWER_LIMIT_MS, error);
    });
    try {
      await Promise.race([swapStage(before, root), limit]);
    } finally {
      clearTimeout(timer);
    }
  };

  const forgetEntity = (entity: Entity) => {
    dropGltf(entity);
    noteRemoval(entity);
    instantiated.delete(entity);
    broughtInAt.delete(entity);
    hiddenCameraAttachments.delete(entity);
    runtimeVisibility.delete(entity);
    missingFromBundle.delete(entity);
    reportedInstantiationFailures.delete(entity);
  };

  const deletedInEngine = new Map<Entity, number>();
  const awaitingReload = new Map<Entity, number>();
  let engineDeleteSerial = 0;
  const reloadDeleteSerials = new Map<number, number>();
  const missingFromBundle = new Set<Entity>();
  const reportedInstantiationFailures = new Set<Entity>();

  // Scene lighting (SCENE_LIGHTING_COMPONENTS on the root entity): while the scene
  // is stopped the viewport keeps the editor's lighting, so a night scene stays
  // editable; Play shows the scene's own, and a Pause keeps it. Stopped: remove
  // each from the engine's copy and pin the editor clock at noon. Play: put back
  // exactly what the scene has (a configured value, a disabled LightSource as
  // disabled, and nothing for a component it never set) and run the clock again,
  // which hands the time of day back to the scene's SkyboxTime or scene.json fixed
  // time. A scene's time beats the engine's clock unless `/time` is given `--force`,
  // so the pin passes it; any later `/time` that sets a time or a speed ends it.
  // Pause holds the clock at the time the sky shows (see holdSceneClock) and leaves
  // the scene's lighting in place.
  //
  // The scene's values come from the engine snapshot (scene code writes most of
  // them in main()). A root lighting component edited in the inspector since load
  // uses the editor's value, or stays unset if it was removed: such an edit is
  // saved at once, but while stopped it only reaches the viewport on Play.
  const ROOT_ENTITY = 0 as Entity;
  const EDITOR_CLOCK = ['12', '0', '--force'];
  // Each edited component with the serial of its last edit. A reload clears the
  // marks of edits made before it started: they were saved by then, so the
  // reloaded scene starts from them and its code may set its own on top. An edit
  // made while the reload runs is not in the bundle it reloads, so it keeps its mark.
  const editedRootLighting = new Map<string, number>();
  let lightingEditSerial = 0;
  let reloadStartSerial: number | null = null;
  const isRootLighting = (entity: Entity, engineName: string) =>
    entity === ROOT_ENTITY && SCENE_LIGHTING_COMPONENTS.includes(engineName);
  const sceneLightingValue = (engineName: string): unknown => {
    if (editedRootLighting.has(engineName)) {
      const component = context.getForwardableComponent(`core::${engineName}`) as {
        getOrNull?: (e: Entity) => unknown;
      } | null;
      return component?.getOrNull?.(ROOT_ENTITY) ?? null;
    }
    return engineScene.rootLighting.get(engineName) ?? null;
  };
  let editorLightingShown = false;
  const applySceneLighting = (frozen: boolean) => {
    editorLightingShown = frozen;
    enqueue(ROOT_ENTITY, async () => {
      for (const engineName of SCENE_LIGHTING_COMPONENTS) {
        const value = sceneLightingValue(engineName);
        if (frozen) {
          if (value == null && !engineScene.rootLighting.has(engineName)) continue;
          try {
            await send('delete_component', [String(ROOT_ENTITY), engineName]);
          } catch (error) {
            onError(`delete_component ${ROOT_ENTITY} ${engineName}`, error);
          }
        } else if (value != null) {
          await forwardSet(ROOT_ENTITY, engineName, value, askSerial);
        }
      }
      try {
        await send('time', frozen ? EDITOR_CLOCK : ['--resume']);
      } catch (error) {
        onError('time', error);
      }
    });
  };

  // Play from a Pause: the scene's lighting is still in place (the running scene
  // may have changed it since the last scan, so re-forwarding the scanned values
  // would undo that); only the clock runs again.
  const resumeSceneClock = () => {
    enqueue(ROOT_ENTITY, async () => {
      try {
        await send('time', ['--resume']);
      } catch (error) {
        onError('time', error);
      }
    });
  };
  // The agent's boot pins the clock at noon (pinSkyboxTime). When that lands under
  // a scene that is already running, nothing else would start the clock again.
  const syncSceneClock = () => {
    if (isStopped() || isFrozen()) return;
    editorLightingShown = false;
    resumeSceneClock();
  };
  // Pause: stop the day cycle where the sky is. `/time` with no arguments replies
  // with the current time in seconds (`elapsed: <s>`), and speed 0 holds it there.
  // A scene's own fixed time keeps the sky, at that same value, unless the player's "Allow
  // overriding scene controls" setting is on: the stopped clock then holds it, at that value too.
  const holdSceneClock = () => {
    enqueue(ROOT_ENTITY, async () => {
      try {
        const reply = await send('time', []);
        const seconds = Number(/elapsed: (-?[\d.]+)/.exec(reply)?.[1]);
        if (!Number.isFinite(seconds)) return;
        await send('time', [String(seconds / 3600), '0']);
      } catch (error) {
        onError('time', error);
      }
    });
  };

  // Re-read the engine's copy of the scene while it is stopped: the entities its
  // code made that follow the player or camera, and its root lighting. A frozen
  // scene's snapshot is its last tick, never the editor overrides queued since,
  // so it always holds the scene's own values. Only the latest scan applies, and
  // only while still stopped (a Play can land while the read is in flight).
  let scanSerial = 0;
  const scanEngineScene = async (): Promise<void> => {
    if (!isStopped()) return;
    const serial = ++scanSerial;
    let scanned: EngineSceneState | null = null;
    try {
      scanned = parseEngineSceneState(await send('crdt_snapshot', []));
    } catch {
      // No scene pinned yet: keep what was known, a later scan fills it in.
    }
    if (disposed || serial !== scanSerial || !isStopped()) return;
    if (scanned) engineScene = scanned;
    refreshCameraAttachments();
    applySceneLighting(true);
  };

  // Make a MeshRenderer PRIMITIVE pointer-pickable in the editor. Unlike a GLTF
  // (whose visibleMeshesCollisionMask carries pointer collision, #1373), a bare
  // MeshRenderer has no collider, so a viewport click can't hit it — it's only
  // selectable from the tree. Forward an editor-only MeshCollider of the SAME shape
  // with CL_POINTER so it's clickable, matching Babylon (every visible mesh is
  // pickable). Skip when the entity has its OWN MeshCollider — forwardSet already
  // ORs CL_POINTER into that. Editor-only: the CRDT keeps just the MeshRenderer, so
  // preview/live collision is unchanged. The MeshCollider mesh oneof mirrors the
  // renderer's (extra fields like `uvs` are ignored by the collider schema).
  const getPickCollider = (entity: Entity): unknown => {
    const { mesh } = (read(entity, 'core::MeshRenderer') ?? {}) as { mesh?: unknown };
    if (mesh == null || read(entity, 'core::MeshCollider') != null) return null;
    return { collisionMask: CL_POINTER, mesh };
  };
  const forwardMeshPickCollider = (entity: Entity) => {
    const collider = getPickCollider(entity);
    if (collider != null) forwardComponent(entity, 'MeshCollider', collider);
  };

  /** Base64 of the entity's Name serialized with its SDK schema (for `/new_entity`). */
  const encodeName = (v: unknown): string => {
    const buf = new ReadWriteByteBuffer();
    context.Name.schema.serialize(v as never, buf);
    let binary = '';
    for (const byte of buf.toBinary()) binary += String.fromCharCode(byte);
    return btoa(binary);
  };

  // The engine answers `new_entity --ids` with `Collision` when it refuses the id:
  // the id is live at that generation, or has aged past it. The reply does not say
  // which, so it does not prove the engine holds the entity.
  const isIdCollision = (error: unknown): boolean =>
    /\bCollision\b/.test(error instanceof Error ? error.message : String(error));

  const createInEngine = createLimit(NEW_ENTITIES_AT_ONCE);
  const newEntityArgs = (entity: Entity, name: unknown): string[] => [
    String(context.Name.componentId),
    encodeName(name),
    '0',
    '--ids',
    String(entity),
  ];

  /** Instantiate a new entity in the engine scene at its exact id, anchored by its
   * Name (a custom component — `/new_entity` requires one; engine components flow
   * one-way and can't create an entity). No-op if already instantiated. A
   * `Collision` reply (the id is live or aged in the engine) counts as instantiated
   * and is not reported; any other failure is reported once until the entity is
   * instantiated. */
  const ensureInstantiated = async (entity: Entity): Promise<Instantiation> => {
    if (instantiated.has(entity)) return 'known';
    if (!context.Name.has(entity)) return 'failed'; // can't anchor yet; a later Name PUT will
    instantiated.add(entity);
    try {
      const isCreated = await createInEngine(async () => {
        const name = context.Name.getOrNull(entity);
        // Deleted while it waited for its turn, or the scene is about to run.
        if (name == null || isLeftOut(entity)) return false;
        if (isStaged(entity) && reloadDeleteSerials.size > 0) isSentDuringReload = true;
        await send('new_entity', newEntityArgs(entity, name));
        return true;
      });
      if (!isCreated) {
        instantiated.delete(entity);
        return 'failed';
      }
      reportedInstantiationFailures.delete(entity);
      return 'created';
    } catch (error) {
      if (isIdCollision(error)) {
        reportedInstantiationFailures.delete(entity);
        return 'collided';
      }
      instantiated.delete(entity); // let a retry re-attempt
      if (!reportedInstantiationFailures.has(entity)) {
        reportedInstantiationFailures.add(entity);
        onError(`new_entity ${entity}`, error);
      }
      return 'failed';
    }
  };

  // An entity that is new to the engine gets everything it has, once: its components arrive one
  // by one, before or after its Name, and each asks for it. What was asked for before it was
  // brought in is part of what it got, so that is not sent again.
  let askSerial = 0;
  const broughtInAt = new Map<Entity, number>();
  // A removal reaches the engine at once, while a set can wait a while for its file or for the
  // entity. So a set that was asked for before the removal must not put the component back.
  // Kept only while the entity has something waiting.
  const removedAt = new Map<Entity, Map<string, number>>();
  const WHOLE_ENTITY = '';
  const noteRemoval = (entity: Entity, engineName = WHOLE_ENTITY) => {
    if (!queues.has(entity)) return;
    const removals = removedAt.get(entity) ?? new Map<string, number>();
    removedAt.set(entity, removals.set(engineName, ++askSerial));
  };
  const isRemovedSince = (entity: Entity, engineName: string, askedAt: number) => {
    const removals = removedAt.get(entity);
    return [engineName, WHOLE_ENTITY].some(name => askedAt < (removals?.get(name) ?? 0));
  };

  /** What the engine is to have of a component of the entity, or null for nothing. */
  const getValueInView = (entity: Entity, ecsName: string, engineName: string): unknown => {
    const value = read(entity, ecsName);
    if (engineName === 'GltfContainer') {
      const src = shownPlaceholderSrc(entity);
      return src != null ? { src } : (value ?? (gltfOverrides.has(entity) ? {} : null));
    }
    if (engineName === 'MeshCollider') return value ?? getPickCollider(entity);
    // Stopped, the viewport keeps the editor's lighting (applySceneLighting).
    if (isStopped() && isRootLighting(entity, engineName)) return null;
    return isFrozen() ? getFrozen(engineName, value) : value;
  };

  /** Instantiates the entity if the engine doesn't have it, and then sends all it has. */
  const bringIn = async (entity: Entity): Promise<Instantiation> => {
    if (isStaged(entity) && !instantiated.has(entity)) void ensureParkingSpot();
    const startedAt = askSerial;
    const result = await ensureInstantiated(entity);
    if (result === 'known' || result === 'failed') return result;
    if (isRemovedSince(entity, WHOLE_ENTITY, startedAt)) return 'failed';
    broughtInAt.set(entity, askSerial);
    // First, so that what is hidden is never drawn.
    await sendEditorVisibility(entity, askSerial);
    for (const [ecsName, engineName] of Object.entries(ENGINE_COMPONENT_NAMES)) {
      // Decided by the editor, not by the authored value: sent above.
      if (engineName === 'VisibilityComponent') continue;
      const value = getValueInView(entity, ecsName, engineName);
      if (value != null) await forwardSet(entity, engineName, value, askSerial);
    }
    return result;
  };

  /** Queues what sends a part of the entity, for when bringing it in did not send that. */
  const forwardUnlessBroughtIn = (entity: Entity, sendPart: (askedAt: number) => Promise<void>) => {
    const askedAt = ++askSerial;
    enqueue(entity, async () => {
      await bringIn(entity);
      if (askedAt > (broughtInAt.get(entity) ?? 0)) await sendPart(askedAt);
    });
  };
  const forwardComponent = (entity: Entity, engineName: string, value: unknown) =>
    forwardUnlessBroughtIn(entity, askedAt => forwardSet(entity, engineName, value, askedAt));

  const forwardNewEntity = (entity: Entity, onInstantiated?: (result: Instantiation) => void) => {
    enqueue(entity, async () => {
      const result = await bringIn(entity);
      onInstantiated?.(result);
    });
    // For one that the engine still had: always assert the editor's effective visibility
    // (visible unless Hidden) — overriding any authored VisibilityComponent{false}.
    forwardEditorVisibility(entity);
    // One that carries a Placeholder — render its placeholder GLTF (a
    // dropped Trigger Area, an invisible wall etc.) while stopped.
    if (isStopped() && context.editorComponents.Placeholder.getOrNull(entity) != null) {
      forwardPlaceholder(entity, false);
    }
  };

  const off = context.onChange(
    (
      entity: Entity,
      op: CrdtMessageType,
      component?: ComponentDefinition<unknown>,
      value?: unknown,
    ) => {
      // Suppress the initial load burst; forward only once armed.
      if (!shouldForward()) return;
      if (isLeftOut(entity)) {
        if (op === CrdtMessageType.DELETE_ENTITY) forgetEntity(entity);
        return;
      }
      if (deletedInEngine.has(entity) || awaitingReload.has(entity)) {
        const deletedAt = deletedInEngine.get(entity);
        if (
          deletedAt !== undefined &&
          op === CrdtMessageType.PUT_COMPONENT &&
          component?.componentName === NAME_COMPONENT
        ) {
          deletedInEngine.delete(entity);
          awaitingReload.set(entity, deletedAt);
          options.requestReload?.(
            // untranslated: a log
            `entity ${entity} was restored after being deleted`,
          );
        }
        return;
      }
      if (op === CrdtMessageType.DELETE_ENTITY) {
        forgetEntity(entity);
        fire(`delete_entity ${entity}`, 'delete_entity', [String(entity)]);
        return;
      }
      if (!component) return;

      if (op === CrdtMessageType.PUT_COMPONENT && component.componentName === NAME_COMPONENT) {
        forwardNewEntity(entity);
        return;
      }

      const isEntityTeardown =
        op === CrdtMessageType.DELETE_COMPONENT && component.componentName === NAME_COMPONENT;
      if (isEntityTeardown && isStaged(entity)) {
        // An undo brings it back with the same number, which the engine takes only once unless
        // the scene is loaded again. So it stays there, with nothing on it, until its tab closes.
        dropGltf(entity);
        for (const engineName of EDITOR_ADDED_COMPONENTS) {
          noteRemoval(entity, engineName);
          fire(`delete_component ${entity} ${engineName}`, 'delete_component', [
            String(entity),
            engineName,
          ]);
        }
        return;
      }
      if (isEntityTeardown) {
        forgetEntity(entity);
        deletedInEngine.set(entity, ++engineDeleteSerial);
        fire(`delete_entity ${entity}`, 'delete_entity', [String(entity)]);
        return;
      }

      // Editor `Hide` OR authored `VisibilityComponent` → the editor's effective
      // visibility (see forwardEditorVisibility). Both are re-derived there, so a
      // change to either just re-asserts the computed value.
      if (
        component.componentName === context.editorComponents.Hide.componentName ||
        component.componentName === 'core::VisibilityComponent'
      ) {
        forwardEditorVisibility(entity);
        return;
      }

      // Editor `Placeholder` → engine GltfContainer (see forwardPlaceholder): shows
      // the placeholder GLTF in the editor for model-less items (Trigger Area etc).
      if (component.componentName === context.editorComponents.Placeholder.componentName) {
        forwardPlaceholder(entity, op === CrdtMessageType.DELETE_COMPONENT);
        return;
      }

      const engineName = ENGINE_COMPONENT_NAMES[component.componentName];
      // Deferred (custom/schema) components: skip rather than mis-address them.
      if (!engineName) return;

      // While stopped a placeholder stands in for the authored model; Play forwards
      // the authored value as it is then (see forwardPlaceholder).
      if (engineName === 'GltfContainer' && shownPlaceholderSrc(entity) != null) return;

      // Root lighting: saved as always, but while stopped the viewport keeps the
      // editor's lighting and Play applies the edit (see applySceneLighting).
      if (isRootLighting(entity, engineName)) {
        editedRootLighting.set(engineName, ++lightingEditSerial);
        if (isStopped()) return;
      }

      // A reparent, or an AvatarAttach added or removed, can move a subtree onto or
      // off the player or its camera.
      const hiding = hiddenCameraAttachments.size > 0 || hideCameraAttachments();
      if (
        hiding &&
        ((component.componentName === context.Transform.componentName &&
          parentChanged(entity, op, value)) ||
          component.componentName === AVATAR_ATTACH)
      ) {
        attachmentChanges.ask();
      }

      if (op === CrdtMessageType.DELETE_COMPONENT) {
        noteRemoval(entity, engineName);
        if (engineName === 'GltfContainer') dropGltf(entity);
        fire(`delete_component ${entity} ${engineName}`, 'delete_component', [
          String(entity),
          engineName,
        ]);
        return;
      }

      // PUT_COMPONENT (and its NETWORK variant): write the current value as JSON.
      // Prefer the onChange value; fall back to a live read if absent.
      const readable = component as { getOrNull?: (e: Entity) => unknown };
      const current = value ?? readable.getOrNull?.(entity);
      if (current == null) return;
      // A time-based component PUT that arrives WHILE THE SCENE IS FROZEN must be
      // forced to its paused override, not forwarded as-is. After a Stop/reload the
      // scene's GLTFs re-load and re-PUT their authored Animator (playing:true) —
      // which would resume playback a beat after the freeze (#1421: "animations run
      // for a couple frames after stop"); likewise a VideoPlayer (#1469) or
      // ParticleSystem (#1467) added/loaded while paused must not start playing.
      const shown = isFrozen() ? getFrozen(engineName, current) : current;
      if (shown == null) return;
      // Queued, so a component arriving before its entity's Name PUT still lands: that
      // brings in all the entity has. An entity without a Name gets it as it is.
      forwardComponent(entity, engineName, shown);
      // A MeshRenderer primitive has no collider — add an editor-only pointer one so
      // it's selectable in the viewport, not just the tree. Re-derived on every
      // MeshRenderer PUT so a shape change updates the collider too.
      if (engineName === 'MeshRenderer') forwardMeshPickCollider(entity);
    },
  );

  /** Send one engine component, refreshing the content map first for GltfContainer
   * (its `src` points at a project file the engine must be able to resolve). */
  async function forwardSet(
    entity: Entity,
    engineName: string,
    current: unknown,
    askedAt: number,
  ): Promise<void> {
    if (isRemovedSince(entity, engineName, askedAt)) return;
    let payload = current;
    let servable = true;
    let gltfSrc: string | undefined;
    if (engineName === 'GltfContainer') {
      // #1373: in the EDITOR, force all visible meshes to be pointer-pickable so a
      // model without an authored pointer collider can still be clicked to select
      // it (matching Babylon, where every visible mesh is pickable). CL_POINTER is
      // bit 1; OR it into visibleMeshesCollisionMask. Editor-only — the CRDT keeps
      // the authored mask, so preview/live collision is unchanged.
      const authored = (current ?? {}) as { visibleMeshesCollisionMask?: number; src?: string };
      const override = gltfOverrides.get(entity);
      const g = override === undefined ? authored : { ...authored, src: override };
      payload = {
        ...g,
        visibleMeshesCollisionMask: (g.visibleMeshesCollisionMask ?? 0) | CL_POINTER,
      };
      servable = await refreshContentForGltf(entity, g.src);
      gltfSrc = g.src;
    } else if (engineName === 'MeshCollider') {
      // Same idea for an authored MeshCollider: OR CL_POINTER into its mask so the
      // primitive is clickable in the editor even if it was authored without pointer
      // collision. Editor-only — the CRDT keeps the authored mask.
      const m = (current ?? {}) as { collisionMask?: number };
      payload = { ...m, collisionMask: (m.collisionMask ?? 0) | CL_POINTER };
    } else if (engineName === 'AvatarShape') {
      // The engine's PbAvatarShape has a `forceRender` list that the inspector's @dcl/ecs
      // predates, and `set_component` rejects JSON that lacks a repeated field ("missing
      // field"), so every live wearable edit was dropped until a reload.
      payload = { id: '', wearables: [], emotes: [], forceRender: [], ...(current ?? {}) };
    } else if (engineName === 'Transform') {
      payload = placeInView(entity, current as Placed);
      if (payload !== current) await ensureParkingSpot();
    }
    // Removed in the meantime, as by an undo of the edit that set it: too late now.
    if (isRemovedSince(entity, engineName, askedAt)) return;
    const setArgs = [String(entity), engineName, JSON.stringify(toEngineJson(payload))];
    if (engineName === 'GltfContainer') sentGltf.set(entity, setArgs);
    try {
      await send('set_component', setArgs);
    } catch (error) {
      onError(`set_component ${entity} ${engineName}`, error);
    }
    if (!servable && gltfSrc) reloadWhenServable(entity, gltfSrc, setArgs);
  }

  /** The last GltfContainer set sent per entity, so a late reload re-sends only what is current. */
  const sentGltf = new Map<Entity, string[]>();
  const sentSrc = (setArgs: string[]): string | undefined => {
    try {
      return (JSON.parse(setArgs[2]) as { src?: string }).src;
    } catch {
      return undefined;
    }
  };
  function dropGltf(entity: Entity): void {
    sentGltf.delete(entity);
    noteRemoval(entity, 'GltfContainer');
  }
  const getSceneFiles = createSceneFiles(send);
  const LATE_FILE_POLL_MS = 500;
  const LATE_FILE_GIVE_UP_MS = 30_000;
  /** Long enough for the engine to drop its handle on the failed load before the set. */
  const RELOAD_GAP_MS = 150;

  /**
   * Take the model `setArgs` set off the entity, then set it again, which loads its file afresh;
   * nothing when another model was set since. The gap lets the engine drop its handle first.
   */
  function resetGltf(entity: Entity, setArgs: string[]): void {
    enqueue(entity, async () => {
      if (sentGltf.get(entity) !== setArgs) return;
      try {
        await send('delete_component', [String(entity), 'GltfContainer']);
        await new Promise(resolve => setTimeout(resolve, RELOAD_GAP_MS));
        if (disposed || sentGltf.get(entity) !== setArgs) return;
        await send('set_component', setArgs);
      } catch (error) {
        onError(`set_component ${entity} GltfContainer (reload)`, error);
      }
    });
  }

  /**
   * A model set before the dev server listed its file fails in the engine, which keeps that
   * failure for the path: setting the same src again changes nothing. So keep watching the
   * content map, and once the file is there, take the model off the entity and set it again,
   * which loads the path afresh. Editor tools write files and set models in quick succession,
   * and an undo writes a file back together with the model that names it.
   */
  function reloadWhenServable(entity: Entity, src: string, setArgs: string[]): void {
    const started = Date.now();
    const target = src.toLowerCase();
    const poll = async () => {
      if (disposed || sentGltf.get(entity) !== setArgs) return;
      const files = await getSceneFiles().catch(() => null);
      if (disposed || sentGltf.get(entity) !== setArgs) return;
      const listed = files?.has(target);
      if (!listed) {
        if (Date.now() - started < LATE_FILE_GIVE_UP_MS) setTimeout(poll, LATE_FILE_POLL_MS);
        return;
      }
      resetGltf(entity, setArgs);
    };
    setTimeout(poll, LATE_FILE_POLL_MS);
  }

  /**
   * Refresh the engine's content map before a GltfContainer set — and, if the src
   * file isn't in it yet, retry until it appears (#1459). `/scene_content` re-fetches
   * the dev server's content map (which globs the whole project), so a freshly
   * dropped asset's file lands there once its write propagates. On Windows that
   * write lags the CRDT edit, so the first refresh misses it, the engine can't
   * resolve the src, and the model never renders until a preview forces a full
   * reload. Waiting for the src to appear closes that race; on a fast FS (Mac) it's
   * already present on the first pass, so this returns immediately. Bounded — a src
   * that's genuinely absent (or unparseable reply) falls through and sets anyway.
   * Resolves false only when the src never showed up in the content map.
   */
  async function refreshContentForGltf(entity: Entity, src?: string): Promise<boolean> {
    const target = src?.toLowerCase();
    const MAX_ATTEMPTS = 25;
    const RETRY_DELAY_MS = 120;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let files: SceneFiles;
      try {
        files = await getSceneFiles();
      } catch (error) {
        onError(`scene_content (before ${entity} GltfContainer)`, error);
        return true;
      }
      // No src to resolve, or the reply isn't the expected file list → the
      // refresh alone is all we can do; proceed to set_component.
      if (!target || !files || files.has(target)) return true;
      if (attempt < MAX_ATTEMPTS - 1) {
        await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
        if (disposed) return true;
      }
    }
    // Timed out waiting for the file: set anyway, and reload once it is listed.
    return false;
  }

  // Freeze/resume time-based playback with the scene freeze. Freezing stops the SDK7
  // tick but the engine keeps advancing each of these on its own, so while FROZEN we
  // forward a paused override; on UNFREEZE we forward the AUTHORED value so it resumes
  // as the scene intends. The CRDT always keeps the authored value — this only changes
  // what the engine plays. Each entry maps the engine component to its paused override
  // (returns null to skip a missing value):
  //  - Animator (#1382/#1421): AnimationPlayers advance clips from states[].playing —
  //    force every state playing:false (a null Animator still pauses as {states:[]}).
  //  - VideoPlayer (#1469): a loaded video keeps playing — force playing:false.
  //  - ParticleSystem (#1467): emission/simulation keeps running — force PS_PAUSED.
  //  - AudioSource / AudioStream: sound keeps playing — force playing:false.
  const pausePlaying = (raw: unknown) =>
    raw == null ? null : { ...(raw as Record<string, unknown>), playing: false };
  const FROZEN_OVERRIDES = new Map<string, (raw: unknown) => unknown>([
    [
      'Animator',
      raw => {
        const a = raw as { states?: Array<Record<string, unknown>> } | null | undefined;
        return { states: (a?.states ?? []).map(s => ({ ...s, playing: false })) };
      },
    ],
    ['VideoPlayer', pausePlaying],
    ['AudioSource', pausePlaying],
    ['AudioStream', pausePlaying],
    [
      'ParticleSystem',
      raw =>
        raw == null
          ? null
          : { ...(raw as Record<string, unknown>), playbackState: PARTICLE_PLAYBACK_PAUSED },
    ],
  ]);

  /** The value a component has while the scene is frozen: its own, unless that plays. */
  const getFrozen = (engineName: string, value: unknown): unknown => {
    const override = FROZEN_OVERRIDES.get(engineName);
    return override && value != null ? override(value) : value;
  };

  // Forward one time-based component honoring the freeze state: paused override while
  // FROZEN, authored value while running. A null value (missing, or an override that
  // opted out) is skipped. (The editor's mute is NOT applied here: it lives on the
  // engine page's master mute, see engine-audio.ts.)
  const forwardFrozenOverride = (
    entity: Entity,
    engineName: string,
    raw: unknown,
    frozen: boolean,
  ) => {
    const value = frozen ? getFrozen(engineName, raw) : raw;
    if (value != null) forwardComponent(entity, engineName, value);
  };

  // Freeze/resume all time-based playback (GLTF animation clips #1382, video #1469,
  // particle systems #1467) with the scene run state. Called on arm (boot frozen)
  // and by the run/freeze toggle.
  const setPlaybackFrozen = (frozen: boolean) => {
    for (const engineName of FROZEN_OVERRIDES.keys()) {
      const component = context.getForwardableComponent(`core::${engineName}`);
      if (!component) continue;
      for (const [entity, value] of context.engine.getEntitiesWith(component)) {
        forwardFrozenOverride(entity, engineName, value, frozen);
      }
    }
  };

  const setSceneFrozen = (frozen: boolean) => {
    setPlaybackFrozen(frozen);
    // Play swaps the placeholders a stopped scene showed for what the scene has. A
    // Pause, and a Play that follows one, leave the models as they are.
    if (frozen ? isStopped() : placeholdersShown) {
      for (const [entity] of context.engine.getEntitiesWith(context.editorComponents.Placeholder)) {
        forwardPlaceholder(entity, false, frozen);
      }
      if (!frozen) placeholdersShown = false;
    }
    if (!shouldForward()) return;
    if (!frozen) {
      if (editorLightingShown) applySceneLighting(false);
      else resumeSceneClock();
    } else if (isStopped()) {
      void scanEngineScene();
    } else {
      holdSceneClock();
    }
  };

  const takeOldestReload = (): number | undefined => {
    const [oldest] = reloadDeleteSerials;
    if (!oldest) return undefined;
    reloadDeleteSerials.delete(oldest[0]);
    return oldest[1];
  };

  const takeReloadDeleteSerial = (id: number | undefined): number => {
    if (id === undefined) return takeOldestReload() ?? engineDeleteSerial;
    const serial = reloadDeleteSerials.get(id) ?? 0;
    for (const started of reloadDeleteSerials.keys()) {
      if (started <= id) reloadDeleteSerials.delete(started);
    }
    return serial;
  };

  // Re-establish the editor overrides after a scene `reload` (Stop/#1376). The
  // reload RE-CREATES the scene's engine entities at their original ids, so:
  //  - every Name-bearing entity already exists in the engine again — mark them
  //    instantiated so the re-forward doesn't `/new_entity` them (which collides:
  //    "id 512 already live") and drop the placeholder/visibility override (the
  //    bug where a Trigger Area's placeholder vanished after Stop and never came
  //    back), and
  //  - the fresh entities lost the forwarded overrides (placeholder GLTF, editor
  //    visibility, pointer-pickable mask, animation pause) — replay them.
  const reconcileAfterReload = (id?: number) => {
    const lightingUpTo = reloadStartSerial ?? lightingEditSerial;
    reloadStartSerial = null;
    reconcile(takeReloadDeleteSerial(id), lightingUpTo);
  };

  // `deletedUpTo` and `lightingUpTo`: the last delete and the last root lighting edit
  // made before the reload started. Serials start at 1, so 0 keeps every mark.
  const reconcile = (deletedUpTo: number, lightingUpTo: number) => {
    reloads++;
    runtimeVisibility.clear();
    // The reload re-ran the scene's code: what it made before is gone, and what
    // it makes now is found by the scan at the end of the reconcile.
    engineScene = emptyEngineSceneState();
    // Root lighting edits made before the reload started were saved, so the
    // reloaded scene starts from them and its code may set its own on top: the
    // next scan holds the scene's values. Later edits keep their marks.
    for (const [name, serial] of editedRootLighting) {
      if (serial <= lightingUpTo) editedRootLighting.delete(name);
    }
    for (const entity of hiddenCameraAttachments) {
      if (!isEditorEntity(entity)) hiddenCameraAttachments.delete(entity);
    }
    for (const [entity, serial] of deletedInEngine) {
      if (serial <= deletedUpTo) deletedInEngine.delete(entity);
    }
    const restore = new Set(missingFromBundle);
    for (const [entity, serial] of awaitingReload) {
      if (serial > deletedUpTo) continue;
      awaitingReload.delete(entity);
      restore.add(entity);
    }
    for (const [entity] of context.engine.getEntitiesWith(context.Name)) {
      if (isStaged(entity)) continue;
      if (!restore.has(entity) && !awaitingReload.has(entity)) instantiated.add(entity);
    }
    for (const entity of restore) reinstantiateRestored(entity);
    refillStage();
    // The engine's view stays empty until it is told of the entities that came back.
    redrawStage();
    reconcileEditorOverridesOnArm();
    for (const entity of gltfOverrides.keys()) forwardGltf(entity);
    const coveredUpTo = Math.max(-1, ...reloadDeleteSerials.values());
    for (const serial of awaitingReload.values()) {
      if (serial <= coveredUpTo) continue;
      options.requestReload?.('a restored entity still waits for a reload');
      break;
    }
  };

  const reinstantiateRestored = (entity: Entity) => {
    missingFromBundle.delete(entity);
    instantiated.delete(entity);
    if (context.Name.getOrNull(entity) == null) {
      deletedInEngine.set(entity, ++engineDeleteSerial);
      fire(`delete_entity ${entity}`, 'delete_entity', [String(entity)]);
      return;
    }
    forwardNewEntity(entity, result => {
      if (result !== 'collided') missingFromBundle.add(entity);
    });
  };

  return {
    showStage,
    takeStage,
    disconnect: () => {
      disposed = true;
      attachmentChanges.dispose();
      if (armTimer !== null) clearTimeout(armTimer);
      off();
      // Drop per-entity queues + the instantiated set: the guarded `send` already
      // stops in-flight tasks from posting, and clearing releases their closures.
      queues.clear();
      instantiated.clear();
      broughtInAt.clear();
      removedAt.clear();
    },
    setSceneFrozen,
    syncSceneClock,
    refreshCameraAttachments: () => {
      // Before arming, the arm reconcile applies it once the scene is loaded.
      if (shouldForward()) refreshCameraAttachments();
    },
    refreshEngineScene: () => {
      if (shouldForward()) void scanEngineScene();
    },
    noteReloadStarted: id => {
      reloadStartSerial = lightingEditSerial;
      reloadDeleteSerials.set(id, engineDeleteSerial);
    },
    noteReloadAborted: id => {
      if (id === undefined) takeOldestReload();
      else reloadDeleteSerials.delete(id);
    },
    reconcileAfterReload,
    reconcileAfterReplacement: () => {
      // The edits held since the loss can put parts of levels in the new instance.
      isSentDuringReload = hasStage;
      reconcile(0, 0);
    },
    releaseHeldEdits: () => releaseHeld(),
    setGltfOverride: (entity, src) => {
      if (src === null) {
        if (!gltfOverrides.delete(entity)) return;
      } else {
        if (gltfOverrides.get(entity) === src) return;
        gltfOverrides.set(entity, src);
      }
      forwardGltf(entity);
    },
    setToolHidden: (entities, hidden) => {
      for (const entity of entities) {
        if (toolHidden.has(entity) === hidden) continue;
        if (hidden) toolHidden.add(entity);
        else toolHidden.delete(entity);
        forwardEditorVisibility(entity);
      }
    },
    reloadModel: (entity, src) => {
      const setArgs = sentGltf.get(entity);
      if (setArgs && sentSrc(setArgs) === src) resetGltf(entity, setArgs);
    },
  };
}
