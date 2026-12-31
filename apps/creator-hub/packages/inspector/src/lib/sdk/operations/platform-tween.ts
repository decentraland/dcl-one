import type {
  Entity,
  IEngine,
  LastWriteWinElementSetComponentDefinition,
  PBTween,
  TransformType,
  Vector3Type,
} from '@dcl/ecs';

import type { EditorComponents } from '../components';
import { CoreComponents, EditorComponentNames } from '../components';

const DEFAULT_DISTANCE = 10;

type Move = { start?: Vector3Type; end?: Vector3Type };

const isSame = (a: Vector3Type | undefined, b: Vector3Type) =>
  a?.x === b.x && a.y === b.y && a.z === b.z;

/** How far a platform moves: along X for a horizontal one, and up for any other. */
export function getPlatformDistance({ start, end }: Move, isHorizontal: boolean): number {
  if (!start || !end) return DEFAULT_DISTANCE;
  return isHorizontal ? end.x - start.x : end.y - start.y;
}

/** The move of a platform that stands at `position`. */
export function toPlatformMove(
  { x, y, z }: Vector3Type,
  distance: number,
  isHorizontal: boolean,
): Required<Move> {
  return {
    start: { x, y, z },
    end: { x: isHorizontal ? x + distance : x, y: isHorizontal ? y : y + distance, z },
  };
}

type PlatformConfig = NonNullable<ReturnType<typeof getPlatformConfig>>;

/** The Tween of a platform once that stands at `position`. */
export function movePlatformTween<T extends Pick<PBTween, 'mode'>>(
  { componentName }: PlatformConfig,
  tween: T,
  position: Vector3Type,
): T {
  if (tween.mode?.$case !== 'move') return tween;
  const isHorizontal = componentName === 'Horizontal Platform';
  // The numbers of one place differ in their last digits from those of another.
  const distance = Number(getPlatformDistance(tween.mode.move, isHorizontal).toFixed(4));
  const move = toPlatformMove(position, distance, isHorizontal);
  return { ...tween, mode: { $case: 'move', move } };
}

/** The settings of a smart platform, or null for any other item. */
export function getPlatformConfig(engine: IEngine, entity: Entity) {
  const Config = engine.getComponentOrNull(EditorComponentNames.Config) as
    | EditorComponents['Config']
    | null;
  const config = Config?.getOrNull(entity);
  return config?.fields.some(field => field.type === CoreComponents.TWEEN) ? config : null;
}

/**
 * A smart platform, which is an item whose settings show its Tween, moves from where it stands,
 * and its Tween holds that place in absolute numbers. Call this with each edit of the position, so
 * the Tween follows in the same dispatch and the same undo step. The panel must not do it when
 * the platform is selected: a Tween edit restarts a running scene.
 */
export function syncPlatformTween(engine: IEngine, entity: Entity): void {
  const config = getPlatformConfig(engine, entity);
  if (!config) return;

  const Tween = engine.getComponent(
    CoreComponents.TWEEN,
  ) as LastWriteWinElementSetComponentDefinition<PBTween>;
  const Transform = engine.getComponent(
    CoreComponents.TRANSFORM,
  ) as LastWriteWinElementSetComponentDefinition<TransformType>;
  const tween = Tween.getOrNull(entity);
  const position = Transform.getOrNull(entity)?.position;
  if (tween?.mode?.$case !== 'move' || !position) return;

  const { start, end } = tween.mode.move;
  if (isSame(start, position) && end) return;
  Tween.getMutable(entity).mode = movePlatformTween(config, tween, position).mode;
}
