import type { IEngine } from '@dcl/ecs';
import { Tags as TagsEngine } from '@dcl/ecs';

import type { Level } from './level';

type Tagged = Iterable<Pick<Level, 'parts'>>;

const getTags = (engine: IEngine) =>
  engine.getComponent(TagsEngine.componentName) as typeof TagsEngine;

/** The tags of the parts that the scene doesn't offer yet. */
function findNewTags(engine: IEngine, levels: Tagged): Set<string> {
  const own = getTags(engine).getOrNull(engine.RootEntity)?.tags ?? [];
  const added = new Set<string>();
  for (const { parts } of levels) {
    for (const { values } of parts.values()) {
      const value = values.get(TagsEngine.componentName) as { tags?: string[] } | undefined;
      for (const tag of value?.tags ?? []) if (!own.includes(tag)) added.add(tag);
    }
  }
  return added;
}

export const hasNewTags = (engine: IEngine, levels: Tagged) => findNewTags(engine, levels).size > 0;

/** Adds the tags of what is in the levels to the ones that the scene offers for its entities. */
export function addSceneTags(engine: IEngine, levels: Tagged): void {
  const added = findNewTags(engine, levels);
  if (!added.size) return;
  const Tags = getTags(engine);
  const own = Tags.getOrNull(engine.RootEntity)?.tags ?? [];
  Tags.createOrReplace(engine.RootEntity, { tags: [...own, ...added] });
}
