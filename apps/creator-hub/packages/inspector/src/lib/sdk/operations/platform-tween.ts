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

/**
 * A smart platform, which is an item whose settings show its Tween, moves from where it stands,
 * and its Tween holds that place in absolute numbers. Call this with each edit of the position, so
 * the Tween follows in the same dispatch and the same undo step. The panel must not do it when
 * the platform is selected: a Tween edit restarts a running scene.
 */
export function syncPlatformTween(engine: IEngine, entity: Entity): void {
  const Config = engine.getComponentOrNull(EditorComponentNames.Config) as
    | EditorComponents['Config']
    | null;
  const config = Config?.getOrNull(entity);
  if (!config?.fields.some(field => field.type === CoreComponents.TWEEN)) return;

  const Tween = engine.getComponent(
    CoreComponents.TWEEN,
  ) as LastWriteWinElementSetComponentDefinition<PBTween>;
  const Transform = engine.getComponent(
    CoreComponents.TRANSFORM,
  ) as LastWriteWinElementSetComponentDefinition<TransformType>;
  const mode = Tween.getOrNull(entity)?.mode;
  const position = Transform.getOrNull(entity)?.position;
  if (mode?.$case !== 'move' || !position) return;

  const isHorizontal = config.componentName === 'Horizontal Platform';
  const move = toPlatformMove(position, getPlatformDistance(mode.move, isHorizontal), isHorizontal);
  if (isSame(mode.move.start, move.start) && mode.move.end) return;
  Tween.getMutable(entity).mode = { $case: 'move', move };
}
